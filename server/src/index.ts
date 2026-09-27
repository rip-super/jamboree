import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";
import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
const db = new Database("jamboree.db");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    avatar TEXT,
    github_id INTEGER UNIQUE,
    github_login TEXT,
    created_at INTEGER NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS docs (
    path TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS blobs (
    hash TEXT PRIMARY KEY,
    data BLOB NOT NULL,
    stored_bytes INTEGER NOT NULL,
    ref_count INTEGER NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS snapshot_pointers (
    path TEXT PRIMARY KEY,
    hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS edit_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id TEXT NOT NULL,
    user_id TEXT,
    kind TEXT NOT NULL,
    client_meta TEXT,
    payload BLOB,
    ts INTEGER NOT NULL
  )
`);

const COLORS = ["#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "356b6c2", "#d19a66"];

function randomToken(): string {
    return randomBytes(32).toString("hex");
}
function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

const insertUser = db.prepare("INSERT INTO users (id, name, color, created_at) VALUES (?, ?, ?, ?)");
const insertSession = db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)");
const getUserById = db.prepare("SELECT id, name, color FROM users WHERE id = ?");
const getSessionByHash = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?");
const touchSession = db.prepare("UPDATE sessions SET last_seen = ? WHERE token_hash = ?");

const insertLog = db.prepare(
    "INSERT INTO edit_log (doc_id, user_id, kind, client_meta, payload, ts) VALUES (?, ?, ?, ?, ?, ?)"
);

function logEvent(docId: string, kind: string, payload: Buffer | null, clientMeta?: unknown) {
    insertLog.run(docId, null, kind, clientMeta ? JSON.stringify(clientMeta) : null, payload, Date.now());
}

const upsertRow = db.prepare(
    "INSERT INTO docs (path, kind, state, updated_at) VALUEs (?, ?, ?, /) ON CONFLICT(path) DO UPDATE SET kind=excluded.kind, state=excluded.state, updated_at=excluded.updated_at"
);
const deleteRow = db.prepare("DELETE FROM docs WHERE path = ?");

const docs = new Map<string, Y.Doc>();

function getDoc(path: string): Y.Doc {
    let doc = docs.get(path);
    if (!doc) {
        doc = new Y.Doc();
        docs.set(path, doc);
    }
    return doc;
}

function persistLive(path: string, doc: Y.Doc) {
    upsertRow.run(path, "live", Buffer.from(Y.encodeStateAsUpdate(doc)), Date.now());
}

const insertOrBumpBlob = db.prepare(
    "INSERT INTO blobs (hash, data, stored_bytes, ref_count) VALUES (?, ?, ?, 1) ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1"
);
const decrementBlob = db.prepare("UPDATE blobs SET ref_count = ref_count - 1 WHERE hash = ?");
const deleteEmptyBlob = db.prepare("DELETE FROM blobs WHERE hash = ? AND ref_count <= 0");
const upsertPointer = db.prepare(
    "INSERT INTO snapshot_pointers (path, hash, updated_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET hash=excluded.hash, updated_at=excluded.updated_at"
);
const getPointer = db.prepare("SELECT hash FROM snapshot_pointers WHERE path = ?");
const deletePointer = db.prepare("DELETE FROM snapshot_pointers WHERE path = ?");

const snapshots = new Map<string, Buffer>();

function hashOf(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

function storeSnapshot(path: string, content: Buffer) {
    const hash = hashOf(content);
    const oldPointer = getPointer.get(path) as { hash: string } | undefined;
    if (oldPointer?.hash === hash) return;

    insertOrBumpBlob.run(hash, content, content.length);
    upsertPointer.run(path, hash, Date.now());

    if (oldPointer) {
        decrementBlob.run(oldPointer.hash);
        deleteEmptyBlob.run(oldPointer.hash);
    }
}

function removeSnapshot(path: string) {
    const pointer = getPointer.get(path) as { hash: string } | undefined;
    if (!pointer) return;
    deletePointer.run(path);
    decrementBlob.run(pointer.hash);
    deleteEmptyBlob.run(pointer.hash);
}

for (const row of db.prepare("SELECT path, state FROM docs WHERE kind = 'live'").all() as { path: string; state: Buffer }[]) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, row.state);
    docs.set(row.path, doc);
}
for (const row of db.prepare(
    "SELECT sp.path as path, b.data as data FROM snapshot_pointers sp JOIN blobs b ON b.hash = sp.hash"
).all() as { path: string; data: Buffer }[]) {
    snapshots.set(row.path, row.data);
}
console.log(`loaded ${docs.size} live file(s) and ${snapshots.size} snapshot(s) from disk`);

app.post("/auth/guest", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Guest";
    const id = randomBytes(8).toString("hex");
    const color = COLORS[Math.floor(Math.random() * COLORS.length)];
    const now = Date.now();
    insertUser.run(id, name, color, now);

    const token = randomToken();
    insertSession.run(hashToken(token), id, now, now);

    return c.json({ userId: id, token, name, color });
});

app.get("/me", (c) => {
    const auth = c.req.header("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    if (!token) return c.json({ error: "missing token" }, 401);

    const session = getSessionByHash.get(hashToken(token)) as { user_id: string } | undefined;
    if (!session) return c.json({ error: "invalid token" }, 401);
    touchSession.run(Date.now(), hashToken(token));

    const user = getUserById.get(session.user_id) as { id: string; name: string; color: string } | undefined;
    if (!user) return c.json({ error: "user not found" }, 404);
    return c.json(user);
});

app.get("/stats", (c) => {
    const live = (db.prepare("SELECT COALESCE(SUM(LENGTH(state)),0) as b FROM docs WHERE kind='live'").get() as { b: number }).b;
    const snap = (db.prepare("SELECT COALESCE(SUM(stored_bytes),0) as b FROM blobs").get() as { b: number }).b;
    const log = (db.prepare("SELECT COALESCE(SUM(LENGTH(payload)),0) as b FROM edit_log").get() as { b: number }).b;
    return c.json({
        liveFiles: docs.size,
        snapshotFiles: snapshots.size,
        liveBytes: live,
        snapshotBytes: snap,
        editLogBytes: log,
        totalBytes: live + snap + log,
    });
});

const peers = new Set<{ send(d: any): void }>();

app.get("/ws", upgradeWebSocket(() => ({
    onOpen: (_e, ws) => {
        peers.add(ws);
        for (const [path, doc] of docs) {
            const state = Y.encodeStateAsUpdate(doc);
            ws.send(JSON.stringify({ type: "update", path, update: Buffer.from(state).toString("base64") }));
        }
        for (const [path, content] of snapshots) {
            ws.send(JSON.stringify({ type: "snapshot", path, content: content.toString("base64") }));
        }
    },

    onMessage: (e, ws) => {
        const msg = JSON.parse(e.data.toString());

        if (msg.type === "request_state") {
            const doc = docs.get(msg.path);
            if (doc) {
                const state = Y.encodeStateAsUpdate(doc);
                if (state.length > 2) {
                    ws.send(JSON.stringify({
                        type: "update",
                        path: msg.path,
                        update: Buffer.from(state).toString("base64"),
                    }));
                }
            }
            return;
        }

        if (msg.type === "create") {
            const doc = getDoc(msg.path);
            persistLive(msg.path, doc);
            logEvent(msg.path, "create", null);
            console.log(`created ${msg.path}`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "update") {
            const update = new Uint8Array(Buffer.from(msg.update, "base64"));
            const doc = getDoc(msg.path);
            Y.applyUpdate(doc, update);
            persistLive(msg.path, doc);
            const { from, to } = Y.parseUpdateMeta(update);
            logEvent(msg.path, "update", Buffer.from(update), {
                from: Object.fromEntries(from),
                to: Object.fromEntries(to),
            });
            console.log(`update on ${msg.path} from clients:`, [...from.keys()]);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "delete") {
            docs.delete(msg.path);
            snapshots.delete(msg.path);
            deleteRow.run(msg.path);
            removeSnapshot(msg.path);
            logEvent(msg.path, "delete", null);
            console.log(`deleted ${msg.path}`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "snapshot") {
            const content = Buffer.from(msg.content, "base64");
            storeSnapshot(msg.path, content);
            snapshots.set(msg.path, content);
            logEvent(msg.path, "snapshot", content);
            console.log(`snapshot ${msg.path}, ${msg.content.length} b64 chars`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }
    },

    onClose: (_e, ws) => peers.delete(ws),
})));

const server = serve({ fetch: app.fetch, port: 6006 });
injectWebSocket(server);
console.log("Serving on http://localhost:6006");