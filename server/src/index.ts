import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const docs = new Map<string, Y.Doc>();
const snapshots = new Map<string, string>();
const peers = new Set<{ send(d: any): void }>();

function getDoc(path: string): Y.Doc {
    let doc = docs.get(path);
    if (!doc) {
        doc = new Y.Doc();
        docs.set(path, doc);
    }

    return doc;
}

app.get("/ws", upgradeWebSocket(() => ({
    onOpen: (_e, ws) => {
        peers.add(ws);
        for (const [path, doc] of docs) {
            const state = Y.encodeStateAsUpdate(doc);
            ws.send(JSON.stringify({ type: "update", path, update: Buffer.from(state).toString("base64") }));
        }
        for (const [path, content] of snapshots) {
            ws.send(JSON.stringify({ type: "snapshot", path, content }));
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
            getDoc(msg.path);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "update") {
            const update = new Uint8Array(Buffer.from(msg.update, "base64"));
            const doc = getDoc(msg.path);
            Y.applyUpdate(doc, update);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "delete") {
            docs.delete(msg.path);
            snapshots.delete(msg.path);
            console.log(`deleted ${msg.path}`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }

        if (msg.type === "snapshot") {
            snapshots.set(msg.path, msg.content);
            console.log(`snapshot ${msg.path}, ${msg.content.length} b64 chars`);
            for (const p of peers) if (p !== ws) p.send(e.data);
        }
    },
    onClose: (_e, ws) => peers.delete(ws),
})));

const server = serve({ fetch: app.fetch, port: 6006 });
injectWebSocket(server);
console.log("Serving on http://localhost:6006");