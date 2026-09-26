import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const db = new Database("jamboree.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS docs (
    path TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);
const upsertRow = db.prepare(
    "INSERT INTO docs (path, kind, state, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET kind=excluded.kind, state=excluded.state, updated_at=excluded.updated_at"
);
const deleteRow = db.prepare("DELETE FROM docs WHERE path = ?");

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

const insertLog = db.prepare(
    "INSERT INTO edit_log (doc_id, user_id, kind, client_meta, payload, ts) VALUES (?, ?, ?, ?, ?, ?)"
);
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

function logEvent(docId: string, kind: string, payload: Buffer | null, clientMeta?: unknown) {
    insertLog.run(docId, null, kind, clientMeta ? JSON.stringify(clientMeta) : null, payload, Date.now());
}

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

const docs = new Map<string, Y.Doc>();
const snapshots = new Map<string, Buffer>();
const peers = new Set<{ send(d: any): void }>();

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