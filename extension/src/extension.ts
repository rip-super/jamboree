import * as vscode from "vscode";
import * as Y from "yjs";
import WebSocket from "ws";
import { minimatch } from "minimatch";

// todo: make actually good
const IGNORE = ["node_modules", ".git", "dist", "out"];
const SNAPSHOT_SIZE_LIMIT = 2 * 1024 * 1024;
const LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "Gemfile.lock", "composer.lock"];

let jamConfig: { snapshot: string[]; local: string[] } = { snapshot: [], local: [] };

function isBinaryContent(bytes: Uint8Array): boolean {
    const sampleLen = Math.min(bytes.length, 512);
    for (let i = 0; i < sampleLen; i++) {
        if (bytes[i] === 0) return true;
    }
    return false;
}

function classify(path: string, bytes: Uint8Array): "live" | "snapshot" {
    const name = path.split("/").pop() ?? path;
    if (jamConfig.snapshot.some((pattern) => minimatch(path, pattern))) return "snapshot";
    if (LOCKFILES.includes(name)) return "snapshot";
    if (bytes.length > SNAPSHOT_SIZE_LIMIT) return "snapshot";
    if (isBinaryContent(bytes)) return "snapshot";
    return "live";
}

function isIgnored(path: string): boolean {
    if (path === "jam.json") return false;
    if (path.split("/").some((seg) => IGNORE.includes(seg) || seg.startsWith("."))) return true;
    return jamConfig.local.some((pattern) => minimatch(path, pattern));
}

export function activate(context: vscode.ExtensionContext) {
    async function loadJamConfig() {
        try {
            const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder!.uri, "jam.json"));
            const parsed = JSON.parse(decoder.decode(bytes));
            jamConfig = { snapshot: parsed.snapshot ?? [], local: parsed.local ?? [] };
        } catch {
            jamConfig = { snapshot: [], local: [] };
        }
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage("jamboree: open a folder first");
        return;
    }

    const docs = new Map<string, Y.Doc>();
    const classification = new Map<string, "live" | "snapshot">();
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

    async function writeBinaryToDisk(path: string, bytes: Uint8Array) {
        applyingDisk.add(path);
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder!.uri, path), bytes);
        setTimeout(() => applyingDisk.delete(path), 50);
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
        if (classification.has(path)) return;
        const bytes = encoder.encode(text);
        const cls = classify(path, bytes);
        classification.set(path, cls);

        if (cls === "snapshot") {
            if (text.length > 0) send({ type: "snapshot", path, content: Buffer.from(bytes).toString("base64") });
            return;
        }

        const { ydoc, ytext } = getDoc(path);
        if (ytext.length === 0 && text.length > 0) {
            ydoc.transact(() => ytext.insert(0, text), "local");
        } else if (text.length === 0) {
            send({ type: "create", path });
        }
    }

    async function loadFromDisk(uri: vscode.Uri) {
        const path = relPath(uri);
        if (!path || isIgnored(path) || classification.has(path)) return;
        try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const cls = classify(path, bytes);
            classification.set(path, cls);

            if (cls === "snapshot") {
                send({ type: "snapshot", path, content: Buffer.from(bytes).toString("base64") });
                return;
            }

            const content = decoder.decode(bytes);
            getDoc(path, content);
            if (!content) send({ type: "create", path });
        } catch { }
    }

    loadJamConfig().then(() => {
        vscode.workspace
            .findFiles(new vscode.RelativePattern(folder, "**/*"), `**/{${IGNORE.join(",")}}/**`)
            .then((uris) => uris.forEach(loadFromDisk));
    });

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));

    watcher.onDidCreate(loadFromDisk);

    watcher.onDidChange(async (uri) => {
        const path = relPath(uri);
        if (!path) return;

        if (path === "jam.json") await loadJamConfig();
        if (isIgnored(path) || applyingDisk.has(path)) return;

        const bytes = await vscode.workspace.fs.readFile(uri);
        const cls = classification.get(path) ?? classify(path, bytes);
        classification.set(path, cls);

        if (cls === "snapshot") {
            send({ type: "snapshot", path, content: Buffer.from(bytes).toString("base64") });
            return;
        }

        if (vscode.window.visibleTextEditors.some((e) => relPath(e.document.uri) === path)) return;
        const text = decoder.decode(bytes);
        const { ydoc, ytext } = getDoc(path);
        if (ytext.toString() !== text) {
            ydoc.transact(() => { ytext.delete(0, ytext.length); ytext.insert(0, text); }, "local");
        }
    });

    watcher.onDidDelete((uri) => {
        const path = relPath(uri);
        if (!path || !classification.has(path)) return;
        docs.delete(path);
        classification.delete(path);
        send({ type: "delete", path });
    });

    context.subscriptions.push(watcher);

    ws.addEventListener("message", (e) => {
        const msg = JSON.parse(e.data.toString());
        if (msg.type === "create" && !classification.has(msg.path)) {
            classification.set(msg.path, "live");
            getDoc(msg.path);
            writeToDisk(msg.path, "");
        }

        if (msg.type === "update") {
            if (!classification.has(msg.path)) classification.set(msg.path, "live");
            const { ydoc } = getDoc(msg.path);
            Y.applyUpdate(ydoc, new Uint8Array(Buffer.from(msg.update, "base64")), "remote");
        }

        if (msg.type === "delete") {
            docs.delete(msg.path);
            classification.delete(msg.path);
            applyingDisk.add(msg.path);
            vscode.workspace.fs.delete(vscode.Uri.joinPath(folder.uri, msg.path))
                .then(() => setTimeout(() => applyingDisk.delete(msg.path), 50));
        }

        if (msg.type === "snapshot") {
            classification.set(msg.path, "snapshot");
            const bytes = new Uint8Array(Buffer.from(msg.content, "base64"));
            writeBinaryToDisk(msg.path, bytes);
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
            if (classification.get(path) === "snapshot") return;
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