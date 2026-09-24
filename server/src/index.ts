import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const doc = new Y.Doc();
const peers = new Set<{ send(d: any): void }>();

app.get("/ws", upgradeWebSocket(() => ({
    onOpen: (_e, ws) => {
        peers.add(ws);
        const state = Y.encodeStateAsUpdate(doc);
        if (state.length > 2) ws.send(new Uint8Array(state));
    },
    onMessage: (e, ws) => {
        const update = new Uint8Array(e.data as ArrayBuffer);
        Y.applyUpdate(doc, update);
        const { from } = Y.parseUpdateMeta(update);
        console.log("update from clients:", [...from.keys()]);
        for (const p of peers) if (p !== ws) p.send(e.data);
    },
    onClose: (_e, ws) => peers.delete(ws),
})));

const server = serve({ fetch: app.fetch, port: 6006 });
injectWebSocket(server);
console.log("Serving on http://localhost:6006");