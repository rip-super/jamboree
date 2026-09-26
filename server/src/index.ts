import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";
import Database from "better-sqlite3";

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

const docs = new Map<string, Y.Doc>();
const snapshots = new Map<string, Buffer>();
const peers = new Set<{ send(d: any): void }>();

for (const row of db.prepare("SELECT path, kind, state FROM docs").all() as { path: string; kind: string; state: Buffer }[]) {
    if (row.kind === "live") {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, row.state);
        docs.set(row.path, doc);
    } else {
        snapshots.set(row.path, row.state);
    }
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
            console.log(`created ${msg.path}`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "update") {
            const update = new Uint8Array(Buffer.from(msg.update, "base64"));
            const doc = getDoc(msg.path);
            Y.applyUpdate(doc, update);
            persistLive(msg.path, doc);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "delete") {
            docs.delete(msg.path);
            snapshots.delete(msg.path);
            deleteRow.run(msg.path);
            console.log(`deleted ${msg.path}`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "snapshot") {
            const content = Buffer.from(msg.content, "base64");
            snapshots.set(msg.path, content);
            upsertRow.run(msg.path, "snapshot", content, Date.now());
            console.log(`snapshot ${msg.path}, ${msg.content.length} b64 chars`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }
    },

    onClose: (_e, ws) => peers.delete(ws),
})));

const server = serve({ fetch: app.fetch, port: 6006 });
injectWebSocket(server);
console.log("Serving on http://localhost:6006");