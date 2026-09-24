import * as vscode from "vscode";
import * as Y from "yjs";
import WebSocket from "ws";

// todo: make actually good
const IGNORE = ["node_modules", ".git", "dist", "out"];

function isIgnored(path: string): boolean {
    return path.split("/").some((seg) => IGNORE.includes(seg) || seg.startsWith("."));
}

export function activate(context: vscode.ExtensionContext) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage("jamboree: open a folder first");
        return;
    }

    const docs = new Map<string, Y.Doc>();
    const applying = new Map<string, boolean>();
    const applyingDisk = new Set<string>();
    const ws = new WebSocket("ws://localhost:6006/ws");
    const saveTimers = new Map<string, NodeJS.Timeout>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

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

    async function writeToDisk(path: string, content: string) {
        applyingDisk.add(path);
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder!.uri, path), encoder.encode(content));
        setTimeout(() => applyingDisk.delete(path), 50);
    }

    function applyToEditor(path: string, text: string) {
        const editor = vscode.window.visibleTextEditors.find((e) => relPath(e.document.uri) === path);
        if (!editor) {
            writeToDisk(path, text);
            return;
        }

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

    function getDoc(path: string, seedContent?: string): { ydoc: Y.Doc; ytext: Y.Text } {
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

            if (seedContent) ydoc.transact(() => ytext.insert(0, seedContent), "local");
            send({ type: "request_state", path });
        }
        return { ydoc, ytext: ydoc.getText("content") };
    }

    function seedFromEditor(path: string, text: string) {
        const isNew = !docs.has(path);
        const { ydoc, ytext } = getDoc(path);
        if (ytext.length === 0 && text.length > 0) {
            ydoc.transact(() => ytext.insert(0, text), "local");
        } else if (isNew && text.length === 0) {
            send({ type: "create", path });
        }
    }

    async function loadFromDisk(uri: vscode.Uri) {
        const path = relPath(uri);
        if (!path || isIgnored(path) || docs.has(path)) return;
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const content = decoder.decode(bytes);
            getDoc(path, content);
            if (!content) send({ type: "create", path });
        } catch { }
    }

    vscode.workspace
        .findFiles(new vscode.RelativePattern(folder, "**/*"), `**/{${IGNORE.join(",")}}/**`)
        .then((uris) => uris.forEach(loadFromDisk));

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));

    watcher.onDidCreate(loadFromDisk);

    watcher.onDidChange(async (uri) => {
        const path = relPath(uri);
        if (!path || isIgnored(path) || applyingDisk.has(path)) return;
        if (vscode.window.visibleTextEditors.some((e) => relPath(e.document.uri) === path)) return;
        const bytes = await vscode.workspace.fs.readFile(uri);
        const text = decoder.decode(bytes);
        const { ydoc, ytext } = getDoc(path);
        if (ytext.toString() !== text) {
            ydoc.transact(() => { ytext.delete(0, ytext.length); ytext.insert(0, text); }, "local");
        }
    });

    watcher.onDidDelete((uri) => {
        const path = relPath(uri);
        if (!path || !docs.has(path)) return;
        docs.delete(path);
        send({ type: "delete", path });
    });

    context.subscriptions.push(watcher);

    ws.addEventListener("message", (e) => {
        const msg = JSON.parse(e.data.toString());
        if (msg.type === "create" && !docs.has(msg.path)) {
            getDoc(msg.path);
            writeToDisk(msg.path, "");
        }

        if (msg.type === "update") {
            const { ydoc } = getDoc(msg.path);
            Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(msg.update, "base64")), "remote");
        }

        if (msg.type === "delete" && docs.has(msg.path)) {
            docs.delete(msg.path);
            applyingDisk.add(msg.path);
            vscode.workspace.fs.delete(vscode.Uri.joinPath(folder.uri, msg.path))
                .then(() => setTimeout(() => applyingDisk.delete(msg.path), 50));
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
            if (!path || isIgnored(path) || applying.get(path)) return;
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