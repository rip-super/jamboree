import * as vscode from "vscode";
import * as Y from "yjs";
import WebSocket from "ws";

export function activate(context: vscode.ExtensionContext) {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText("file");
    let applyingRemote = false;

    const ws = new WebSocket("ws://localhost:6006/ws");
    ws.binaryType = "arraybuffer";

    ws.addEventListener("message", (e) => {
        Y.applyUpdate(ydoc, new Uint8Array(e.data as ArrayBuffer), "remote");
    });

    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === "remote") return;
        if (ws.readyState === WebSocket.OPEN) ws.send(update);
    });

    ytext.observe((_, txn) => {
        if (txn.local) return;
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        applyingRemote = true;
        const full = new vscode.Range(
            editor.document.positionAt(0),
            editor.document.positionAt(editor.document.getText().length),
        );
        editor.edit((b) => b.replace(full, ytext.toString()), {
            undoStopBefore: false,
            undoStopAfter: false,
        }).then(() => { applyingRemote = false; });
    });

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
            if (applyingRemote) return;
            ydoc.transact(() => {
                for (const change of e.contentChanges) {
                    if (change.rangeLength > 0) ytext.delete(change.rangeOffset, change.rangeLength);
                    if (change.text) ytext.insert(change.rangeOffset, change.text);
                }
            }, "local");
        }),
    );

    ws.addEventListener("open", () =>
        vscode.window.showInformationMessage("jamboree connected yippee"),
    );
    context.subscriptions.push({ dispose: () => ws.close() });
}

export function deactivate() { }