import * as vscode from "vscode";
import * as Y from "yjs";
import WebSocket from "ws";

export function activate(context: vscode.ExtensionContext) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage("jamboree: open a folder first");
        return;
    }

    const docs = new Map<string, Y.Doc>();
    const applying = new Map<string, boolean>();
    const saveTimers = new Map<string, NodeJS.Timeout>();
    const ws = new WebSocket("ws://localhost:6006/ws");

    function scheduleSave(path: string) {
        clearTimeout(saveTimers.get(path));
        saveTimers.set(path, setTimeout(() => {
            const doc = vscode.workspace.textDocuments.find((d) => relPath(d.uri) === path);
            doc?.save();
        }, 300));
    }

    function relPath(uri: vscode.Uri): string | null {
        const rel = vscode.workspace.asRelativePath(uri, false);
        return rel.startsWith("..") || rel === uri.fsPath ? null : rel;
    }

    function send(msg: unknown) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    }

    function applyToEditor(path: string, text: string) {
        const editor = vscode.window.visibleTextEditors.find((e) => relPath(e.document.uri) === path);
        if (!editor) return;
        applying.set(path, true);
        const full = new vscode.Range(
            editor.document.positionAt(0),
            editor.document.positionAt(editor.document.getText().length),
        );
        editor.edit((b) => b.replace(full, text), { undoStopBefore: false, undoStopAfter: false })
            .then(() => {
                applying.set(path, false);
                scheduleSave(path);
            });
    }

    function getDoc(path: string): { ydoc: Y.Doc; ytext: Y.Text } {
        let ydoc = docs.get(path);
        if (!ydoc) {
            ydoc = new Y.Doc();
            docs.set(path, ydoc);
            const ytext = ydoc.getText("content");

            ydoc.on("update", (update: Uint8Array, origin: unknown) => {
                if (origin === "remote") return;
                send({ type: "update", path, update: Buffer.from(update).toString("base64") });
            });

            ytext.observe((_, txn) => {
                if (!txn.local) applyToEditor(path, ytext.toString());
            });

            send({ type: "request_state", path });
        }
        return { ydoc, ytext: ydoc.getText("content") };
    }

    function seedFromEditor(path: string, text: string) {
        const { ydoc, ytext } = getDoc(path);
        if (ytext.length === 0 && text.length > 0) {
            ydoc.transact(() => ytext.insert(0, text), "local");
        }
    }

    ws.addEventListener("message", (e) => {
        const msg = JSON.parse(e.data.toString());
        if (msg.type === "update") {
            const { ydoc } = getDoc(msg.path);
            Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(msg.update, "base64")), "remote");
        }
    });

    ws.addEventListener("open", () => {
        vscode.window.showInformationMessage("jamboree activated!");
        for (const editor of vscode.window.visibleTextEditors) {
            const path = relPath(editor.document.uri);
            if (path) seedFromEditor(path, editor.document.getText());
        }
    });

    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument((doc) => {
            const path = relPath(doc.uri);
            if (path) seedFromEditor(path, doc.getText());
        }),
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
            const path = relPath(e.document.uri);
            if (!path || applying.get(path)) return;
            const { ydoc, ytext } = getDoc(path);
            ydoc.transact(() => {
                for (const change of e.contentChanges) {
                    if (change.rangeLength > 0) ytext.delete(change.rangeOffset, change.rangeLength);
                    if (change.text) ytext.insert(change.rangeOffset, change.text);
                }
            }, "local");
            scheduleSave(path);
        }),
    );

    context.subscriptions.push({ dispose: () => ws.close() });
}

export function deactivate() { }