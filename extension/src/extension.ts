// #region: consts/helpers

import * as vscode from "vscode";
import * as Y from "yjs";
import WebSocket from "ws";
import { createHash, randomBytes } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import * as os from "node:os";
import { minimatch } from "minimatch";
import ignoreLib, { type Ignore } from "ignore";
import emojiWords from "emojilib";
import { whatChanged, type LogRow, type PersonChanges } from "./history";

const DEFAULT_SERVER_URL = "https://jamboree-api.sahildash.dev";
const JOIN_PAGE_URL = "https://jamboree.sahildash.dev/join";
const COLORS = ["#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#d19a66"];
const EMOJIS = [
    "🦊", "🐸", "🐙", "🦉", "🐢", "🐝", "🦄", "🐧", "🐳", "🦖", "🐼", "🦁", "🐱", "🐶", "🐨", "🦋",
    "🐞", "🌵", "🍄", "🌻", "🍀", "🍉", "🍩", "🌮", "🍕", "🚀", "🛸", "🪐", "🌙", "⭐", "⚡", "🔥",
    "🌈", "❄️", "🎸", "🎧", "🎲", "🧩", "🔮", "🎨",
];

let activeServerUrl: string | undefined;
function serverUrl(): string {
    const configuration = vscode.workspace.getConfiguration("jamboree").get<string>("serverUrl")?.trim();
    return activeServerUrl ??= (configuration || DEFAULT_SERVER_URL).replace(/\/+$/, "");
}

function wsUrl(): string {
    return serverUrl().replace(/^http/, "ws") + "/ws";
}

const TOKEN_KEY = "jamboree.token";
const BINDINGS_KEY = "jamboree.bindings";
const CHAT_READ_KEY = "jamboree.chatRead";
const COMMENTS_SEEN_KEY = "jamboree.commentsSeen";
const LOG_SEEN_KEY = "jamboree.logSeen";
const MISSED_KEY = "jamboree.missed";
const OLD_SCHEME = "jamboree-old";

const SNAPSHOT_SIZE_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_SETTLE_MS = 1500;
const SHA256 = /^[0-9a-f]{64}$/;
const gzipAsync = promisify(gzip);
const HEARTBEAT_MS = 30_000;
const AWAY_MS = 10 * 60_000;

const PROTOCOL_VERSION = 6;
const ROLE_CHANGED = 4002;

const IGNORE = ["node_modules", ".git", ".vscode", ".jamboree"];
const EXCLUDE = `**/{${IGNORE.join(",")}}/**`;
const ALWAYS_LOCAL = new Set(["node_modules", ".git", ".vscode", ".jamboree"]);
let gitignores = new Map<string, Ignore | null>();

function isGitignored(path: string, rules = gitignores): boolean {
    const parts = path.split("/");
    for (let end = 1; end <= parts.length; end++) {
        let ignored = false;
        for (let start = 0; start < end; start++) {
            const target = parts.slice(start, end).join("/") + (end < parts.length ? "/" : "");
            const result = rules.get(parts.slice(0, start).join("/"))?.test(target);
            if (result?.ignored) ignored = true;
            else if (result?.unignored) ignored = false;
        }
        if (ignored) return true;
    }
    return false;
}

function isGitignoreFile(path: string): boolean {
    return path === ".gitignore" || path.endsWith("/.gitignore");
}

function parentDir(path: string): string {
    return path.split("/").slice(0, -1).join("/");
}

function comparableSegment(segment: string): string {
    return segment.normalize("NFC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[. ]+$/, "").toUpperCase().toLowerCase();
}

const WINDOWS_SHORT_NAME = /^(git|vscode|jambor|node_m|env[^.]*)~\d/;

function isAlwaysLocal(path: string): boolean {
    const segments = path.split("/").map(comparableSegment);
    if (segments.some((segment) => ALWAYS_LOCAL.has(segment) || WINDOWS_SHORT_NAME.test(segment))) return true;
    return segments[segments.length - 1].startsWith(".env");
}

function isSafePath(path: unknown): path is string {
    if (typeof path !== "string" || path.length === 0 || path.length > 1024) return false;
    if (path.startsWith("/") || /[\\:\u0000-\u001f\u007f]/.test(path)) return false;
    return path.split("/").every((segment) => segment.replace(/[. ]+$/, "") !== "");
}

const CONFLICTS_DIR = ".jamboree/conflicts";
const MISSING = "\u2205";
const SYNC_BASE_KEY = "jamboree.syncBase";
const PENDING_KEY = "jamboree.pendingAnnounce";

function hashBytes(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

type FileKind = "live" | "snapshot";
interface TreeEntry { id: string; kind: FileKind; from?: { id: string; hash: string } };
interface BaselineEntry { id: string | null; hash: string; unconfirmed?: boolean };

const FILE_ID = /^[0-9a-f]{16}$/;

function newFileId(): string {
    return randomBytes(8).toString("hex");
}

function isTreeEntry(value: unknown): value is TreeEntry {
    const entry = value as Partial<TreeEntry> | null;
    return !!entry && typeof entry === "object" && typeof entry.id === "string" && FILE_ID.test(entry.id) && (entry.kind === "live" || entry.kind === "snapshot");
}

const PASTE_CHARS = 25;
type EditSource = "typed" | "paste" | "tool";

function isEditSource(value: unknown): value is EditSource {
    return value === "typed" || value === "paste" || value === "tool";
}

function editSource(e: vscode.TextDocumentChangeEvent): EditSource {
    if (vscode.window.activeTextEditor?.document !== e.document) return "tool";
    const pasted = e.contentChanges.some((change) => change.text.length > PASTE_CHARS || change.text.split("\n").length > 2);
    return pasted ? "paste" : "typed";
}

function myClientIds(context: vscode.ExtensionContext, jamId: string): Set<number> {
    return new Set(context.globalState.get<Record<string, number[]>>("jamboree.myClients", {})[jamId] ?? []);
}

function remeberClientId(context: vscode.ExtensionContext, jamId: string, clientId: number) {
    const all = context.globalState.get<Record<string, number[]>>("jamboree.myClients", {});
    const ids = [...(all[jamId] ?? []).filter((id) => id !== clientId), clientId].slice(-100);
    return context.globalState.update("jamboree.myClients", { ...all, [jamId]: ids });
}

type DeleteRanges = Map<number, { clock: number; len: number }[]>;

function coveredBy(ranges: { clock: number; len: number }[] | undefined, clock: number, len: number): boolean {
    if (!ranges) return false;
    let at = clock;
    for (const r of [...ranges].sort((a, b) => a.clock - b.clock)) {
        if (r.clock > at) break;
        at = Math.max(at, r.clock + r.len);
        if (at >= clock + len) return true;
    }
    return false;
}

function missingFromServer(doc: Y.Doc, serverSv: Uint8Array, serverDs: DeleteRanges, mine: Set<number>): Uint8Array | null {
    const target = Y.decodeStateVector(serverSv);
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) {
        if (!mine.has(client)) target.set(client, clock);
    }
    const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(target));
    if (Y.parseUpdateMeta(update).from.size > 0) return update;
    for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
        for (const { clock, len } of ranges) {
            if (!coveredBy(serverDs.get(client), clock, len)) return update;
        }
    }
    return null;
}

function sharedEnds(current: string, text: string): { start: number; end: number } {
    const max = Math.min(current.length, text.length);
    let start = 0;
    while (start < max && current.charCodeAt(start) === text.charCodeAt(start)) start++;
    if (start > 0 && start < max && /[\uD800-\uDBFF]/.test(current[start - 1])) start--;
    let end = 0;
    while (end < max - start && current.charCodeAt(current.length - 1 - end) === text.charCodeAt(text.length - 1 - end)) end++;
    if (end > 0 && /[\uDC00-\uDFFF]/.test(text[text.length - end])) end--;
    return { start, end };
}

function replaceText(ytext: Y.Text, text: string) {
    const current = ytext.toString();
    if (current === text) return;
    const { start, end } = sharedEnds(current, text);
    if (current.length - start - end > 0) ytext.delete(start, current.length - start - end);
    if (text.length - start - end > 0) ytext.insert(start, text.slice(start, text.length - end));
}

function withEol(text: string, eol: string): string {
    return text.replace(/\r\n|\r|\n/g, eol);
}

function offsetAt(text: string, position: vscode.Position): number {
    return text.split(/(\r\n|\r|\n)/).slice(0, position.line * 2).join("").length + position.character;
}

function positionAt(text: string, offset: number): vscode.Position {
    const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
    return new vscode.Position(lines.length - 1, lines[lines.length - 1].length);
}

function findCode(lines: string[], code: string): number[] {
    const wanted = code.split(/\r\n|\r|\n/).map((line) => line.trim());
    if (!wanted.some(Boolean)) return [];
    return lines.map((_, i) => i).filter((i) => wanted.every((line, n) => lines[i + n]?.trim() === line));
}

function takeChanges(ytext: Y.Text, changes: readonly vscode.TextDocumentContentChangeEvent[], text: string) {
    const before = text.length - changes.reduce((n, change) => n + change.text.length - change.rangeLength, 0);
    if (before === ytext.length) {
        for (const change of changes) {
            if (change.rangeLength > 0) ytext.delete(change.rangeOffset, change.rangeLength);
            if (change.text) ytext.insert(change.rangeOffset, change.text);
        }
    }
    replaceText(ytext, text);
}

function getBaseline(context: vscode.ExtensionContext, jamId: string): Record<string, BaselineEntry> {
    const all = context.globalState.get<Record<string, Record<string, BaselineEntry | string>>>(SYNC_BASE_KEY, {});
    return Object.fromEntries(Object.entries(all[jamId] ?? {}).map(([path, entry]) => [path, typeof entry === "string" ? { id: null, hash: entry } : entry]));
}

function setBaseline(context: vscode.ExtensionContext, jamId: string, baseline: Record<string, BaselineEntry>) {
    const all = context.globalState.get<Record<string, unknown>>(SYNC_BASE_KEY, {});
    return context.globalState.update(SYNC_BASE_KEY, { ...all, [jamId]: baseline });
}

const LOCKFILES = [
    "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
    "Cargo.lock", "Gemfile.lock", "composer.lock", "Pipfile.lock", "poetry.lock", "pdm.lock", "uv.lock", "pixi.lock",
    "go.sum", "Gopkg.lock", "glide.lock", "Package.resolved", "pubspec.lock", "packages.lock.json", "mix.lock",
    "deno.lock", "flake.lock", "MODULE.bazel.lock", "esy.lock", "Manifest.toml",
];

const GENERATED_MARKER = /\b(DO NOT EDIT|@generated|Code generated by|This file (?:was|is) automatically generated)\b/i;

interface Identity {
    userId: string;
    token: string;
    name: string;
    color: string;
    avatar: string | null,
    picture: string | null;
    github: string | null;
}

interface JamBinding {
    jamId: string;
    name: string;
    inviteCode: string;
    locked?: boolean;
    defaultRole?: string;
}

interface OnlineUser {
    id: string;
    name: string;
    color: string;
    avatar: string | null;
    picture: string | null;
}

interface Member extends OnlineUser {
    role?: string;
}

interface ChatMessage {
    id: number;
    userId: string;
    body: string;
    system: number;
    at: number;
}

interface CommentThreadInfo { id: number; file: string; start: string; end: string; quote: string; unique: number; path: string | null; resolved: number }
interface CommentInfo { id: number; thread: number; userId: string; body: string; at: number; editedAt: number | null; reactions: [emoji: string, userId: string][] }
interface CommentsMessage { threads: CommentThreadInfo[]; comments: CommentInfo[]; people: OnlineUser[]; gone?: number; history?: boolean }
interface CommentAnchor { file: string; start: string; end: string }
interface CommentPlace { uri: vscode.Uri; range: vscode.Range; movedTo?: CommentAnchor; outdated?: boolean }

interface MyJam {
    jamId: string;
    name: string;
    inviteCode: string;
    role: string;
    lastActive: number;
    online: string[];
}

type Connection = "connecting" | "connected" | "disconnected";

function tokenKey(): string {
    return serverUrl() === DEFAULT_SERVER_URL ? TOKEN_KEY : `${TOKEN_KEY}@${serverUrl()}`;
}

async function ensureIdentity(context: vscode.ExtensionContext): Promise<Identity> {
    const existingToken = await context.secrets.get(tokenKey());
    if (existingToken) {
        const res = await fetch(`${serverUrl()}/me`, { headers: { authorization: `Bearer ${existingToken}` } });
        if (!res.ok && res.status !== 401) throw new Error(`server said ${res.status}`);
        if (res.ok) {
            const user = await res.json() as { id: string; name: string; color: string; avatar: string | null; picture: string | null; github: string | null };
            return { userId: user.id, token: existingToken, name: user.name, color: user.color, avatar: user.avatar ?? null, picture: user.picture ?? null, github: user.github ?? null };
        }
    }

    const res = await fetch(`${serverUrl()}/auth/guest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error(`server said ${res.status}`);
    const created = await res.json() as Identity;
    const identity = { ...created, avatar: created.avatar ?? null, picture: null, github: null };
    await context.secrets.store(tokenKey(), identity.token);
    return identity;
}

function looksGenerated(bytes: Uint8Array): boolean {
    const head = new TextDecoder().decode(bytes.slice(0, 500));
    return GENERATED_MARKER.test(head);
}

let jamConfig: { snapshot: string[]; local: Ignore } = { snapshot: [], local: ignoreLib() };

function isBinaryContent(bytes: Uint8Array): boolean {
    const sampleLen = Math.min(bytes.length, 512);
    for (let i = 0; i < sampleLen; i++) {
        if (bytes[i] === 0) return true;
    }
    return false;
}

function isUtf8(bytes: Uint8Array, stillWriting = false): boolean {
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: stillWriting });
        return true;
    } catch {
        return false;
    }
}

function classify(path: string, bytes: Uint8Array): FileKind {
    const name = path.split("/").pop() ?? path;
    if (jamConfig.snapshot.some((pattern) => minimatch(path, pattern))) return "snapshot";
    if (LOCKFILES.includes(name)) return "snapshot";
    if (bytes.length > SNAPSHOT_SIZE_LIMIT) return "snapshot";
    if (isBinaryContent(bytes) || !isUtf8(bytes)) return "snapshot";
    if (looksGenerated(bytes)) return "snapshot";
    return "live";
}

function isIgnored(path: string): boolean {
    if (path === "jam.json") return false;
    if (!isSafePath(path) || isAlwaysLocal(path)) return true;
    return ignoredBy({ gitignores, local: jamConfig.local }, path);
}

interface ShareRules { gitignores: Map<string, Ignore | null>; local: Ignore }
type RuleFiles = Record<string, string>;
interface TrustedRules { versions: RuleFiles[]; declined?: string }

const TRUSTED_RULES_KEY = "jamboree.trustedRules";
const MAX_RULE_VERSIONS = 50;
const RULES_SETTLE_MS = 2000;

function ignoredBy(rules: ShareRules, path: string): boolean {
    return isGitignored(path, rules.gitignores) || rules.local.ignores(path);
}

function configPatterns(value: unknown): string[] {
    return (Array.isArray(value) ? value : [value]).filter((pattern) => typeof pattern === "string");
}

function parseRules(files: RuleFiles): ShareRules {
    const rules: ShareRules = { gitignores: new Map(), local: ignoreLib() };
    for (const [path, text] of Object.entries(files)) {
        if (isGitignoreFile(path)) rules.gitignores.set(parentDir(path), ignoreLib().add(text));
        else try { rules.local.add(configPatterns(JSON.parse(text).local)); } catch { }
    }
    return rules;
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

function slugify(name: string): string {
    const slug = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 60).replace(/-+$/, "");
    return slug || "jam";
}

function pathKey(fsPath: string): string {
    return process.platform === "win32" ? fsPath.toLowerCase() : fsPath;
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(uri);
        return true;
    } catch {
        return false;
    }
}

async function defaultJamFolder(jamName: string): Promise<vscode.Uri> {
    const root = vscode.Uri.joinPath(vscode.Uri.file(os.homedir()), "jamboree");
    const slug = slugify(jamName);
    const reserved = process.platform === "win32" && WINDOWS_RESERVED_NAMES.test(slug);
    for (let i = reserved ? 2 : 1; ; i++) {
        const candidate = vscode.Uri.joinPath(root, i === 1 ? slug : `${slug}-${i}`);
        if (!await pathExists(candidate)) return candidate;
    }
}

function displayPath(uri: vscode.Uri): string {
    if (process.platform === "win32") return uri.fsPath;
    const home = os.homedir();
    return uri.fsPath.startsWith(home) ? "~" + uri.fsPath.slice(home.length) : uri.fsPath;
}

function folderLabel(uri: vscode.Uri): string {
    return uri.path.split("/").filter(Boolean).pop() ?? uri.fsPath;
}

const PAUSED_SAVE_ACTIONS_KEY = "jamboree.pausedSaveActions";
const SAVE_ACTIONS = ["formatOnSave", "codeActionsOnSave", "trimTrailingWhitespace", "insertFinalNewline", "trimFinalNewlines"] as const;

interface PausedSetting { key: string; language: string | null; had: boolean; value: unknown }
interface PausedSaveActions { createdFile: boolean; settings: PausedSetting[] }

function saveActionIsOn(key: string, value: unknown): boolean {
    if (key !== "codeActionsOnSave") return value === true;
    if (Array.isArray(value)) return value.length > 0;
    if (value && typeof value === "object") return Object.values(value).some((v) => v === true || v === "explicit" || v === "always");
    return false;
}

function quietSaveAction(key: string, value: unknown): unknown {
    if (key !== "codeActionsOnSave") return false;
    if (Array.isArray(value)) return [];
    return Object.fromEntries(Object.keys(value as object).map((action) => [action, "never"]));
}

function saveActionConfig(key: string, folder: vscode.WorkspaceFolder, language: string | null) {
    const section = key === "formatOnSave" || key === "codeActionsOnSave" ? "editor" : "files";
    return vscode.workspace.getConfiguration(section, language ? { uri: folder.uri, languageId: language } : folder.uri);
}

async function pauseSaveActions(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder): Promise<boolean> {
    const all = context.globalState.get<Record<string, PausedSaveActions>>(PAUSED_SAVE_ACTIONS_KEY, {});
    const id = pathKey(folder.uri.fsPath);
    if (all[id]) return false;

    const createdFile = !await pathExists(vscode.Uri.joinPath(folder.uri, ".vscode", "settings.json"));
    const settings: PausedSetting[] = [];
    const writes: { key: string; language: string | null; value: unknown }[] = [];

    for (const language of [null, ...await vscode.languages.getLanguages()]) {
        for (const key of SAVE_ACTIONS) {
            const config = saveActionConfig(key, folder, language);
            const info = config.inspect(key);
            if (!info) continue;
            const hasLanguageValue = [info.defaultLanguageValue, info.globalLanguageValue, info.workspaceLanguageValue, info.workspaceFolderLanguageValue]
                .some((v) => v !== undefined);
            if (language !== null && !hasLanguageValue) continue;
            const current = config.get(key);
            if (!saveActionIsOn(key, current)) continue;
            const original = language === null ? info.workspaceValue : info.workspaceLanguageValue;
            settings.push({ key, language, had: original !== undefined, value: original });
            writes.push({ key, language, value: quietSaveAction(key, current) });
        }
    }
    if (writes.length === 0) return false;

    await context.globalState.update(PAUSED_SAVE_ACTIONS_KEY, { ...all, [id]: { createdFile, settings } });
    for (const w of writes) {
        await saveActionConfig(w.key, folder, w.language).update(w.key, w.value, vscode.ConfigurationTarget.Workspace, w.language !== null);
    }
    return true;
}

async function resumeSaveActions(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder) {
    const all = { ...context.globalState.get<Record<string, PausedSaveActions>>(PAUSED_SAVE_ACTIONS_KEY, {}) };
    const id = pathKey(folder.uri.fsPath);
    const paused = all[id];
    if (!paused) return;

    for (const s of paused.settings) {
        try {
            await saveActionConfig(s.key, folder, s.language).update(s.key, s.had ? s.value : undefined, vscode.ConfigurationTarget.Workspace, s.language !== null);
        } catch { }
    }
    const languages = new Set(paused.settings.map((s) => s.language).filter((l): l is string => l !== null));
    const root = vscode.workspace.getConfiguration(undefined, folder.uri);
    for (const language of languages) {
        const block = root.inspect(`[${language}]`)?.workspaceValue;
        if (block && typeof block === "object" && Object.keys(block).length === 0) {
            try { await root.update(`[${language}]`, undefined, vscode.ConfigurationTarget.Workspace); } catch { }
        }
    }
    if (paused.createdFile) await removeEmptySettingsFile(folder);
    delete all[id];
    await context.globalState.update(PAUSED_SAVE_ACTIONS_KEY, all);
}

async function removeEmptySettingsFile(folder: vscode.WorkspaceFolder) {
    const dir = vscode.Uri.joinPath(folder.uri, ".vscode");
    const file = vscode.Uri.joinPath(dir, "settings.json");
    try {
        const parsed = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(file)));
        const empty = Object.entries(parsed).every(([key, value]) =>
            key.startsWith("[") && value !== null && typeof value === "object" && Object.keys(value).length === 0);
        if (!empty) return;
        await vscode.workspace.fs.delete(file);
        if ((await vscode.workspace.fs.readDirectory(dir)).length === 0) await vscode.workspace.fs.delete(dir);
    } catch { }
}

const READ_ONLY_KEY = "jamboree.readOnly";
interface ReadOnlyBackup { createdFile: boolean; include?: object; exclude?: object }

let readOnlyWork: Promise<void> = Promise.resolve();
function setReadOnly(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, on: boolean): Promise<void> {
    readOnlyWork = readOnlyWork.then(() => writeReadOnly(context, folder, on)).catch(() => { });
    return readOnlyWork;
}

async function writeFilesSetting(folder: vscode.WorkspaceFolder, key: string, value: object | undefined) {
    for (let tries = 0; tries < 5; tries++) {
        if (tries > 0) await sleep(200 * tries);
        try { await vscode.workspace.getConfiguration("files", folder.uri).update(key, value, vscode.ConfigurationTarget.Workspace); } catch { }
        const saved = vscode.workspace.getConfiguration("files", folder.uri).inspect(key)?.workspaceValue;
        if (JSON.stringify(saved) === JSON.stringify(value)) return;
    }
    throw new Error(`couldn't change files.${key}`);
}

async function writeReadOnly(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder, on: boolean) {
    const all = { ...context.globalState.get<Record<string, ReadOnlyBackup>>(READ_ONLY_KEY, {}) };
    const id = pathKey(folder.uri.fsPath);
    const backup = all[id];
    if (on === !!backup) return;

    if (on) {
        const config = vscode.workspace.getConfiguration("files", folder.uri);
        const include = config.inspect<object>("readonlyInclude")?.workspaceValue;
        const exclude = config.inspect<object>("readonlyExclude")?.workspaceValue;
        const createdFile = !await pathExists(vscode.Uri.joinPath(folder.uri, ".vscode", "settings.json"));
        all[id] = { createdFile, include, exclude };
        await context.globalState.update(READ_ONLY_KEY, all);
        await writeFilesSetting(folder, "readonlyExclude", { ...exclude, "**/.vscode/**": true, "**/.env*": true });
        await writeFilesSetting(folder, "readonlyInclude", { ...include, "**": true });
        return;
    }
    await writeFilesSetting(folder, "readonlyInclude", backup.include);
    await writeFilesSetting(folder, "readonlyExclude", backup.exclude);
    if (backup.createdFile) await removeEmptySettingsFile(folder);
    delete all[id];
    await context.globalState.update(READ_ONLY_KEY, all);
}

async function restoreSettings(context: vscode.ExtensionContext, folder: vscode.WorkspaceFolder) {
    await setReadOnly(context, folder, false);
    await resumeSaveActions(context, folder);
}

function withoutLinks(text: string): string {
    return text.replaceAll("](", "] (");
}

function showInfo(message: string, ...buttons: string[]) {
    return vscode.window.showInformationMessage(withoutLinks(message), ...buttons);
}

function showError(message: string, ...buttons: string[]) {
    return vscode.window.showErrorMessage(withoutLinks(message), ...buttons);
}

function showWarning(message: string, first?: vscode.MessageOptions | string, ...buttons: string[]) {
    if (typeof first === "string") return vscode.window.showWarningMessage(withoutLinks(message), first, ...buttons);
    return vscode.window.showWarningMessage(withoutLinks(message), first ?? {}, ...buttons);
}

interface FriendCursor { client: number; userId: string; file: string; anchor?: string; head?: string; following?: string; movedAt: number };
interface CursorMarks {
    look: string;
    caret: vscode.TextEditorDecorationType;
    selection: vscode.TextEditorDecorationType;
    label: vscode.TextEditorDecorationType;
    labelBelow: vscode.TextEditorDecorationType;
    movedAt: number;
    labelUntil: number;
    labelTimer?: NodeJS.Timeout;
}

const MAX_CHAT_MESSAGES = 1000;
const MAX_QUOTE_LENGTH = 2000;
const COMMENTS_DRAW_MS = 200;
const QUICK_REACTIONS = ["❤️", "👍", "👎", "😂", "‼️", "❓"];
const MORE_REACTIONS = "More...";
const CURSOR_SEND_MS = 100;
const CURSOR_DRAW_MS = 30;
const CURSOR_LABEL_MS = 2000;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;

function cursorMarks(name: string, color: string) {
    const overlay = (contentText: string, css: string) => vscode.window.createTextEditorDecorationType({
        before: { contentText, textDecoration: `none; position: absolute; pointer-events: none; ${css}` },
    });
    const text = name.replace(/\s+/g, " ");
    const label = `z-index: 10; padding: 0 4px; font-size: 11px; line-height: 16px; white-space: pre; color: #1e1e1e; background: ${color};`;
    return {
        caret: overlay("", `z-index: 5; width: 2px; height: 100%; margin-left: -1px; background: ${color};`),
        selection: vscode.window.createTextEditorDecorationType({ backgroundColor: `${color}40` }),
        label: overlay(text, `${label} transform: translateY(-100%); border-radius: 3px 3px 3px 0;`),
        labelBelow: overlay(text, `${label} top: 100%; border-radius: 0 3px 3px 3px;`),
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((done) => setTimeout(done, ms));
}

interface LogPosition { seq: number; at: number; lastChat?: number; lastComment?: number }
interface MissedLog { left: LogPosition; upTo: number; backAt: number; changes: PersonChanges[]; people: OnlineUser[] }
interface Missed extends MissedLog { messages: number; comments: number; mentions: number }

function plural(count: number, thing: string): string {
    return `${count} ${thing}${count === 1 ? "" : "s"}`;
}

function awayTime(ms: number): string {
    const hours = Math.floor(ms / 3_600_000);
    if (hours < 1) return plural(Math.floor(ms / 60_000), "minute");
    return hours < 24 ? plural(hours, "hour") : plural(Math.floor(hours / 24), "day");
}

interface SyncSession extends vscode.Disposable {
    undo(editor: vscode.TextEditor, redo: boolean): Promise<boolean>;
    follow(userId: string | null): void;
    chat(body: string): boolean;
    pathOf(uri: vscode.Uri): string | null;
    comment(change: object): boolean;
    canComment(uri: vscode.Uri): boolean;
    uriOf(file: string): vscode.Uri | null;
    anchorAt(uri: vscode.Uri, range: vscode.Range): CommentAnchor & { quote: string; unique: boolean } | null;
    placeOf(thread: CommentThreadInfo): CommentPlace | "syncing" | null;
}

interface SyncHooks {
    quiet: boolean;
    onUnauthorized(): void;
    onJamGone(reason: "deleted" | "not_member" | "banned", deletedBy?: string): void,
    onOutdated(): void;
    onRoleChanged(role: string): void;
    onConnection(state: Connection): void;
    onPresence(online: OnlineUser[], members: Member[], jam?: Omit<JamBinding, "jamId">): void;
    onFiles(files: Record<string, string>): void;
    onFollowing(userId: string | null): void;
    onChat(messages: ChatMessage[], people: OnlineUser[], isHistory: boolean): void;
    onChatRefused(body: string, reason: string): void;
    onComments(msg: CommentsMessage): void;
    onCommentRefused(reason: string, body?: string): void;
    onCodeMoved(files?: Set<string>): void;
    onTreeChanged(): void;
    onMissed(missed: MissedLog): void;
}

// #endregion

// #region: startSync

function startSync(folder: vscode.WorkspaceFolder, jam: JamBinding, context: vscode.ExtensionContext, token: string, hooks: SyncHooks): SyncSession {
    const tree = new Y.Doc();
    const paths = tree.getMap<TreeEntry>("paths");
    let pathOfId = new Map<string, string>();
    const docs = new Map<string, Y.Doc>();
    const syncing = new Set<string>();
    const landing = new Map<string, { text: string; state: Uint8Array }>();
    const mirrors = new Map<string, Y.Doc>();
    const undoManagers = new Map<string, Y.UndoManager>();
    const lastEdits = new Map<string, { at: number; offset: number; deleting: boolean; space: boolean }>();
    const writtenHash = new Map<string, string>();
    const applyingDisk = new Set<string>();
    const lastSnapshotHash = new Map<string, string>();
    const suppressDiskWrite = new Set<string>();
    const saveTimers = new Map<string, NodeJS.Timeout>();
    const renaming = new Map<string, NodeJS.Timeout>();
    const disposables: vscode.Disposable[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let stopped = false;
    let reconciled = false;
    let readOnly = false;
    let clientId: number | null = null;

    type Catchup = { hash: string, bytes?: Uint8Array; rawUpdate?: Uint8Array; serverSv?: Uint8Array }
    const catchup = new Map<string, Catchup>();

    const cacheDir = vscode.Uri.joinPath(context.globalStorageUri, "docs", jam.jamId);
    const cache = new Map<string, Uint8Array>();
    const cachedAtStart = new Set<string>();
    const cacheTimers = new Map<string, NodeJS.Timeout>();
    const cacheReady = loadCache();

    async function loadCache() {
        let entries: [string, vscode.FileType][] = [];
        try { entries = await vscode.workspace.fs.readDirectory(cacheDir); } catch { };
        for (const [name, type] of entries) {
            const id = name.replace(/\.yjs$/, "");
            if (type !== vscode.FileType.File || name !== `${id}.yjs` || !FILE_ID.test(id)) continue;
            try {
                const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(cacheDir, name));
                Y.encodeStateVectorFromUpdate(bytes);
                cache.set(id, bytes);
                cachedAtStart.add(id);
            } catch { }
        }
    }

    function writeCache(id: string) {
        clearTimeout(cacheTimers.get(id));
        cacheTimers.delete(id);
        const doc = docs.get(id);
        if (doc) void vscode.workspace.fs.writeFile(vscode.Uri.joinPath(cacheDir, `${id}.yjs`), Y.encodeStateAsUpdate(doc)).then(undefined, () => { });
    }

    function saveToCache(id: string) {
        if (!cacheTimers.has(id)) cacheTimers.set(id, setTimeout(() => writeCache(id), 1000));
    }

    function dropFromCache(id: string) {
        clearTimeout(cacheTimers.get(id));
        cacheTimers.delete(id);
        cache.delete(id);
        void vscode.workspace.fs.delete(vscode.Uri.joinPath(cacheDir, `${id}.yjs`)).then(undefined, () => { });
    }

    let diskWork: Promise<void> = Promise.resolve();
    function queueDiskWork(work: () => Promise<void>) {
        diskWork = diskWork.then(work).catch(() => { });
    }

    const liveBaseline: Record<string, BaselineEntry> = getBaseline(context, jam.jamId);
    let baselineFlushTimer: NodeJS.Timeout | undefined;
    function touchBaseline(path: string, entry: BaselineEntry | null) {
        const old = liveBaseline[path];
        if (entry === null) delete liveBaseline[path];
        else liveBaseline[path] = old?.unconfirmed && old.id === entry.id ? { ...entry, unconfirmed: true } : entry;
        clearTimeout(baselineFlushTimer);
        if (stopped) return;
        baselineFlushTimer = setTimeout(() => setBaseline(context, jam.jamId, liveBaseline), 500);
    }
    function flushBaselineNow() {
        clearTimeout(baselineFlushTimer);
        return setBaseline(context, jam.jamId, liveBaseline);
    }

    let awaitingPong: string[] = [];
    function confirmBaseline() {
        for (const path of awaitingPong) {
            const entry = liveBaseline[path];
            if (!entry?.unconfirmed) continue;
            delete entry.unconfirmed;
            touchBaseline(path, entry);
        }
        awaitingPong = [];
    }

    jamConfig = { snapshot: [], local: ignoreLib() };
    gitignores = new Map();

    const ws = new WebSocket(wsUrl());
    let opened = false;
    let answered = true;
    const heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!answered) {
            ws.terminate();
            return;
        }
        answered = false;
        awaitingPong = Object.keys(liveBaseline).filter((path) => liveBaseline[path].unconfirmed);
        send({ type: "ping" });
    }, HEARTBEAT_MS);

    let caughtUp = false;
    let lastChat = 0;
    let lastComment = 0;
    function markSeen(seq: number) {
        const all = context.globalState.get<Record<string, unknown>>(LOG_SEEN_KEY, {});
        void context.globalState.update(LOG_SEEN_KEY, { ...all, [jam.jamId]: { seq, at: Date.now(), lastChat, lastComment } });
    }

    async function catchUp(seq: number, before: Map<string, Uint8Array>) {
        const seen = context.globalState.get<Record<string, LogPosition>>(LOG_SEEN_KEY, {})[jam.jamId];
        if (seen && seq > seen.seq && Date.now() - seen.at >= AWAY_MS) {
            const rows: LogRow[] = [];
            const people = new Map<string, OnlineUser>();
            for (let after = seen.seq, more = true; more && after < seq; after = rows.at(-1)?.seq ?? seq) {
                const res = await fetch(`${serverUrl()}/jams/${jam.jamId}/log?after=${after}`, {
                    headers: { authorization: `Bearer ${token}` },
                    signal: AbortSignal.timeout(60_000),
                });
                if (!res.ok) throw new Error(`the server said ${res.status}`);
                const page = await res.json() as { rows: LogRow[]; people: OnlineUser[]; more: boolean };
                rows.push(...page.rows);
                for (const person of page.people) people.set(person.id, person);
                more = page.more;
            }
            if (stopped) return;
            const changes = whatChanged(rows.filter((row) => row.seq <= seq), before);
            hooks.onMissed({ left: seen, upTo: seq, backAt: Date.now(), changes, people: [...people.values()] });
        }
        caughtUp = true;
        markSeen(seq);
    }

    function entryAt(path: string): TreeEntry | undefined {
        const entry = paths.get(path);
        return isTreeEntry(entry) ? entry : undefined;
    }

    function treePathsUnder(path: string): string[] {
        return [...paths.keys()].filter((p) => p === path || p.startsWith(path + "/"));
    }

    tree.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin === "remote") return;
        send({ type: "tree", update: Buffer.from(update).toString("base64") });
    });

    paths.observe((event, txn) => {
        const before = pathOfId;
        pathOfId = new Map();
        for (const [path, entry] of paths.entries()) {
            if (isTreeEntry(entry) && !pathOfId.has(entry.id)) pathOfId.set(entry.id, path);
        }
        if (txn.origin === "remote" && reconciled) void applyRemoteTree(new Map(event.changes.keys), before);
        for (const id of new Set([...before.keys(), ...pathOfId.keys()])) if (before.get(id) !== pathOfId.get(id)) codeMoved(id);
        hooks.onTreeChanged();
        drawFriendsSoon();
    });

    async function readLocal(path: string): Promise<Uint8Array | null> {
        const uri = jamUri(path);
        if (!uri) return null;
        try { return await vscode.workspace.fs.readFile(uri); } catch { return null; }
    }

    async function loadJamConfig(fallback?: Uint8Array) {
        const bytes = await readLocal("jam.json") ?? fallback;
        if (!bytes) {
            jamConfig = { snapshot: [], local: ignoreLib() };
            return;
        }
        try {
            const parsed = JSON.parse(decoder.decode(bytes));
            jamConfig = { snapshot: configPatterns(parsed.snapshot), local: ignoreLib().add(configPatterns(parsed.local)) };
        } catch {
            showWarning("jamboree: jam.json isn't valid JSON, so new changes in it are being ignored. Files it should keep on your computer might get shared.");
        }
    }

    async function loadGitignore(dir: string, fallback?: Uint8Array) {
        const bytes = await readLocal(dir ? `${dir}/.gitignore` : ".gitignore") ?? fallback;
        gitignores.set(dir, bytes ? ignoreLib().add(decoder.decode(bytes)) : null);
    }

    async function loadGitignoresAbove(path: string) {
        for (let dir = parentDir(path); ; dir = parentDir(dir)) {
            if (!gitignores.has(dir)) await loadGitignore(dir);
            if (!dir) return;
        }
    }

    async function reloadRules(path: string) {
        if (path === "jam.json") await loadJamConfig();
        if (isGitignoreFile(path)) await loadGitignore(parentDir(path));
        if (path === "jam.json" || isGitignoreFile(path)) reviewRulesSoon();
    }

    let trusted: TrustedRules | undefined = context.globalState.get<Record<string, TrustedRules>>(TRUSTED_RULES_KEY, {})[jam.jamId];
    let trustedRules = trusted?.versions.map(parseRules) ?? [];
    let rulesTimer: NodeJS.Timeout | undefined;
    let askingToShare = false;

    function trust(rules: TrustedRules) {
        trusted = rules;
        trustedRules = rules.versions.map(parseRules);
        const all = context.globalState.get<Record<string, TrustedRules>>(TRUSTED_RULES_KEY, {});
        void context.globalState.update(TRUSTED_RULES_KEY, { ...all, [jam.jamId]: rules });
    }

    function heldBack(path: string): boolean {
        return path !== "jam.json" && trustedRules.some((rules) => ignoredBy(rules, path));
    }

    function staysPrivate(path: string): boolean {
        return isIgnored(path) || (!entryAt(path) && heldBack(path));
    }

    async function filesOnDisk(): Promise<string[]> {
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*"), EXCLUDE);
        return uris.map(relPath).filter((path): path is string => path !== null);
    }

    async function readRuleFiles(found: string[]): Promise<RuleFiles> {
        const files: RuleFiles = {};
        for (const path of found.filter((p) => p === "jam.json" || isGitignoreFile(p)).sort()) {
            const bytes = await readLocal(path);
            if (bytes) files[path] = decoder.decode(bytes);
        }
        return files;
    }

    function reviewRulesSoon() {
        clearTimeout(rulesTimer);
        if (!stopped) rulesTimer = setTimeout(() => void reviewRules(), RULES_SETTLE_MS);
    }

    async function reviewRules(approved = new Set<string>()) {
        if (stopped || readOnly || askingToShare || !trusted) return;
        const found = await filesOnDisk();
        const files = await readRuleFiles(found);
        if (stopped || askingToShare) return;
        const now = parseRules(files);
        const exposed = found.filter((path) => isSafePath(path) && !isAlwaysLocal(path)
            && !isOurs(path, entryAt(path)?.id ?? "") && heldBack(path) && !ignoredBy(now, path));

        if (exposed.every((path) => approved.has(path))) {
            trust({ versions: [files] });
            for (const path of exposed) await loadFromDisk(vscode.Uri.joinPath(folder.uri, path));
            return;
        }

        const version = JSON.stringify(files);
        if (version === trusted.declined) return;
        if (!trusted.versions.some((known) => JSON.stringify(known) === version)) {
            trust({ ...trusted, versions: [...trusted.versions, files].slice(0, MAX_RULE_VERSIONS) });
        }
        const more = exposed.length - 3;
        const names = exposed.slice(0, 3).join(", ") + (more > 0 ? ` and ${more} more` : "");
        askingToShare = true;
        const pick = await showWarning(
            `jamboree: the ignore rules changed, so ${names} would now be shared with everyone in "${jam.name}". Share ${exposed.length === 1 ? "it" : "them"}?`,
            "Share", "Keep Private",
        );
        askingToShare = false;
        if (stopped || !pick) return;
        if (pick === "Keep Private") trust({ ...trusted, declined: version });
        await reviewRules(new Set(pick === "Share" ? exposed : []));
    }

    function scheduleSave(path: string) {
        clearTimeout(saveTimers.get(path));
        saveTimers.set(path, setTimeout(() => {
            const doc = vscode.workspace.textDocuments.find((d) => relPath(d.uri) === path);
            doc?.save();
        }, 300));
    }

    function relPath(uri: vscode.Uri): string | null {
        if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) return null;
        const rel = vscode.workspace.asRelativePath(uri, false);
        return rel.startsWith("..") || rel === uri.fsPath ? null : rel;
    }

    function jamUri(path: string): vscode.Uri | null {
        if (!isSafePath(path) || isAlwaysLocal(path)) return null;
        return vscode.Uri.joinPath(folder.uri, path);
    }

    function send(msg: unknown) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    }

    let freeSlots = 6;
    const waitingForSlot: (() => void)[] = [];
    async function transfer<T>(work: () => Promise<T | null>): Promise<T | null> {
        if (freeSlots > 0) freeSlots--;
        else await new Promise<void>((go) => waitingForSlot.push(go));
        try {
            for (let tries = 0; tries < 4 && !stopped; tries++) {
                if (tries > 0) await sleep(250 * 2 ** tries);
                try {
                    const result = await work();
                    if (result !== null) return result;
                } catch { }
            }
            return null;
        } finally {
            const next = waitingForSlot.shift();
            if (next) next();
            else freeSlots++;
        }
    }

    const uploads = new Map<string, Promise<void>>();
    const settling = new Map<string, NodeJS.Timeout>();
    const announcedWhileBusy = new Map<string, { hash: string; replacedBy?: string }>();
    function uploadSnapshot(path: string, entry: TreeEntry, bytes: Uint8Array): Promise<void> {
        const missed = announcedWhileBusy.get(entry.id);
        announcedWhileBusy.delete(entry.id);
        const upload = (uploads.get(entry.id) ?? Promise.resolve()).then(() => putSnapshot(path, entry, bytes)).then((sent) => {
            if (!sent && missed && !announcedWhileBusy.has(entry.id)) announcedWhileBusy.set(entry.id, missed);
            if (uploads.get(entry.id) !== upload) return;
            uploads.delete(entry.id);
            receiveAnnounced(entry.id);
        });
        uploads.set(entry.id, upload);
        return upload;
    }

    function uploadWhenSettled(id: string) {
        clearTimeout(settling.get(id));
        const timer = setTimeout(async () => {
            const path = pathOfId.get(id);
            const entry = path ? entryAt(path) : undefined;
            const bytes = path ? await readLocal(path) : null;
            if (stopped || settling.get(id) !== timer) return;
            settling.delete(id);
            if (path && entry && bytes) void uploadSnapshot(path, entry, bytes);
            else receiveAnnounced(id);
        }, SNAPSHOT_SETTLE_MS);
        settling.set(id, timer);
    }

    function receiveAnnounced(id: string) {
        const announced = announcedWhileBusy.get(id);
        if (!announced || stopped || uploads.has(id) || settling.has(id)) return;
        announcedWhileBusy.delete(id);
        void receiveSnapshot(id, announced.hash, announced.replacedBy);
    }

    let warnedJamFull = false;
    function syncedHash(path: string, entry: TreeEntry): string | undefined {
        const neverUploaded = liveBaseline[path]?.hash === "";
        return lastSnapshotHash.get(entry.id) ?? (neverUploaded ? undefined : entry.from?.hash);
    }

    async function putSnapshot(path: string, entry: TreeEntry, bytes: Uint8Array): Promise<boolean> {
        const hash = hashBytes(bytes);
        const base = syncedHash(path, entry);
        if (base === hash) return false;
        const body = await gzipAsync(bytes);
        const status = await transfer(async () => {
            const res = await fetch(`${serverUrl()}/jams/${jam.jamId}/files/${entry.id}/snapshot`, {
                method: "PUT",
                headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-encoding": "gzip", "x-sha256": hash, "x-base-sha256": base ?? "none" },
                body,
                signal: AbortSignal.timeout(120_000),
            });
            return res.ok || res.status === 413 || res.status === 507 ? res.status : null;
        });
        if (status === 507) {
            if (!stopped && !warnedJamFull) {
                warnedJamFull = true;
                showWarning(`jamboree: couldn't upload ${path} because this jam is out of space. Code still syncs, but new images, lockfiles and other big files won't reach your friends until some are deleted from the jam.`);
            }
            return false;
        }
        if (status === null || status === 413) {
            if (!stopped && pathOfId.has(entry.id)) {
                showWarning(`jamboree: couldn't upload ${path}${status === 413 ? " because it's too big" : ""}. Your friends don't have this version.`);
            }
            return false;
        }
        warnedJamFull = false;
        lastSnapshotHash.set(entry.id, hash);
        if (entryAt(path)?.id === entry.id) touchBaseline(path, { id: entry.id, hash });
        return true;
    }

    function downloadSnapshot(hash: string): Promise<Uint8Array | null> {
        return transfer(async () => {
            const res = await fetch(`${serverUrl()}/jams/${jam.jamId}/blobs/${hash}`, {
                headers: { authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(120_000),
            });
            if (res.ok) {
                const bytes = new Uint8Array(await res.arrayBuffer());
                if (hashBytes(bytes) === hash) return bytes;
            }
            return null;
        });
    }

    async function receiveSnapshot(id: string, hash: string, replacedBy?: string) {
        if (uploads.has(id) || settling.has(id)) {
            announcedWhileBusy.set(id, { hash, replacedBy });
            return;
        }
        if (lastSnapshotHash.get(id) === hash) return;
        const path = pathOfId.get(id);
        if (!path || !jamUri(path)) return;

        let local = await readLocal(path);
        if (!local || hashBytes(local) !== hash) {
            const bytes = await downloadSnapshot(hash);
            if (!bytes || pathOfId.get(id) !== path) return;
            if (uploads.has(id) || settling.has(id)) {
                if (!announcedWhileBusy.has(id)) announcedWhileBusy.set(id, { hash, replacedBy });
                return;
            }
            local = await readLocal(path);
            if (!local || hashBytes(local) !== hash) {
                const entry = entryAt(path);
                if (local && entry && (replacedBy || hashBytes(local) !== syncedHash(path, entry))) await saveLostCopy(path, local, replacedBy);
                await writeBinaryToDisk(path, bytes);
            }
        }

        lastSnapshotHash.set(id, hash);
        touchBaseline(path, { id, hash });
    }

    async function writeBinaryToDisk(path: string, bytes: Uint8Array) {
        const uri = jamUri(path);
        if (!uri) return;
        applyingDisk.add(path);
        await vscode.workspace.fs.writeFile(uri, bytes);
        setTimeout(() => applyingDisk.delete(path), 50);
    }

    async function writeToDisk(path: string, content: string, id: string) {
        const uri = jamUri(path);
        if (!uri) return;
        const bytes = encoder.encode(content);
        const hash = hashBytes(bytes);
        applyingDisk.add(path);
        writtenHash.set(path, hash);
        try {
            await vscode.workspace.fs.writeFile(uri, bytes);
            claim(path, id, hash);
        } catch {
            touchBaseline(path, null);
            keptPrivate.add(path);
        }
        setTimeout(() => applyingDisk.delete(path), 50);
    }

    const keptPrivate = new Set<string>();

    function isOurs(path: string, id: string): boolean {
        return liveBaseline[path]?.id === id;
    }

    function claim(path: string, id: string, hash: string) {
        keptPrivate.delete(path);
        touchBaseline(path, { id, hash });
    }

    async function keepPrivateFile(path: string, entry: TreeEntry, incoming?: Uint8Array | null) {
        if (readOnly || liveBaseline[path] || keptPrivate.has(path)) return;
        const document = openDocument(path);
        const mine = document ? encoder.encode(document.getText()) : await readLocal(path);
        if (!mine || mine.length === 0 || (incoming && hashBytes(incoming) === hashBytes(mine))) return;
        keptPrivate.add(path);
        setTimeout(() => {
            if (currentHash(entry) !== hashBytes(mine)) void saveLostCopy(path, mine);
        }, 1500);
    }

    async function writesFinished(id: string) {
        while (syncing.has(id) && !stopped) await sleep(5);
    }

    async function deleteFromDisk(path: string) {
        const uri = jamUri(path);
        if (!uri) return;
        applyingDisk.add(path);
        try { await vscode.workspace.fs.delete(uri); } catch { }
        setTimeout(() => applyingDisk.delete(path), 50);
        await removeEmptyParents(path);
    }

    async function removeEmptyParents(path: string) {
        const parts = path.split("/").slice(0, -1);
        while (parts.length > 0) {
            const dirPath = parts.join("/");
            if (treePathsUnder(dirPath).length > 0) return;
            const dir = vscode.Uri.joinPath(folder.uri, ...parts);
            try {
                if ((await vscode.workspace.fs.readDirectory(dir)).length > 0) return;
                applyingDisk.add(dirPath);
                await vscode.workspace.fs.delete(dir);
                setTimeout(() => applyingDisk.delete(dirPath), 50);
            } catch {
                return;
            }
            parts.pop();
        }
    }

    async function reopenTabs(from: vscode.Uri, to: vscode.Uri) {
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                if (!(tab.input instanceof vscode.TabInputText) || tab.input.uri.toString() !== from.toString() || tab.isDirty) continue;
                await vscode.window.showTextDocument(to, { viewColumn: group.viewColumn, preview: false, preserveFocus: !tab.isActive });
                await vscode.window.tabGroups.close(tab);
            }
        }
    }

    async function moveOnDisk(from: string, to: string): Promise<boolean> {
        const a = jamUri(from);
        const b = jamUri(to);
        if (!a || !b) return false;
        applyingDisk.add(from);
        applyingDisk.add(to);
        try {
            const parent = to.split("/").slice(0, -1);
            if (parent.length > 0) await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, ...parent));
            await vscode.workspace.fs.rename(a, b, { overwrite: true });
        } catch {
            return false;
        } finally {
            setTimeout(() => { applyingDisk.delete(from); applyingDisk.delete(to); }, 50);
        }
        const base = liveBaseline[from];
        touchBaseline(from, null);
        if (base) touchBaseline(to, base);
        try { await reopenTabs(a, b); } catch { }
        await removeEmptyParents(from);
        return true;
    }

    async function keepOwnVersion(path: string, incomingHash?: string) {
        const local = readOnly ? await readLocal(path) : null;
        if (!local) return;
        const hash = hashBytes(local);
        if (hash !== liveBaseline[path]?.hash && hash !== incomingHash) await saveLostCopy(path, local);
    }

    function forget(id: string) {
        dropFromCache(id);
        dropUndo(id);
        docs.get(id)?.destroy();
        docs.delete(id);
        lastSnapshotHash.delete(id);
    }

    function openDocument(path: string): vscode.TextDocument | undefined {
        return vscode.workspace.textDocuments.find((d) => !d.isClosed && relPath(d.uri) === path);
    }

    function mergeInto(doc: Y.Doc, update: Uint8Array, origin?: unknown) {
        const id = doc.clientID;
        Y.applyUpdate(doc, update, origin);
        doc.clientID = id;
    }

    function keepMirror(id: string, ydoc: Y.Doc) {
        const path = pathOfId.get(id);
        if (!path || mirrors.has(id) || !openDocument(path)) return;
        const mirror = new Y.Doc();
        mirror.clientID = ydoc.clientID;
        mergeInto(mirror, Y.encodeStateAsUpdate(ydoc));
        mirrors.set(id, mirror);
    }

    function trackUndo(id: string, ytext: Y.Text, e: vscode.TextDocumentChangeEvent) {
        let manager = undoManagers.get(id);
        if (!manager) {
            manager = new Y.UndoManager(ytext, { trackedOrigins: new Set(["typed", "paste", "tool"]), captureTimeout: Infinity });
            undoManagers.set(id, manager);
        }
        const change = e.contentChanges[0];
        if (!change) {
            manager.stopCapturing();
            return;
        }
        const now = Date.now();
        const last = lastEdits.get(id);
        const deleting = change.text === "";
        const space = /^\s/.test(change.text);
        const oneCharacter = e.contentChanges.length === 1 && change.text.length + change.rangeLength === 1;
        const touching = change.rangeOffset === last?.offset || (deleting && change.rangeOffset + change.rangeLength === last?.offset);
        const sameWord = oneCharacter && touching && deleting === last?.deleting && (!space || last.space);
        const sameAction = !!last && now - last.at < 30;
        if (!sameWord && !sameAction) manager.stopCapturing();
        lastEdits.set(id, { at: now, offset: change.rangeOffset + change.text.length, deleting, space });
    }

    function dropUndo(id: string) {
        undoManagers.get(id)?.destroy();
        undoManagers.delete(id);
        lastEdits.delete(id);
    }

    async function undo(editor: vscode.TextEditor, redo: boolean): Promise<boolean> {
        const path = relPath(editor.document.uri);
        const entry = path ? entryAt(path) : undefined;
        if (stopped || !reconciled || entry?.kind !== "live") return false;
        const manager = undoManagers.get(entry.id);
        if (!manager || !(redo ? manager.canRedo() : manager.canUndo())) return true;

        const { ydoc, ytext } = getDoc(entry.id);
        const before = ytext.toString();
        keepMirror(entry.id, ydoc);
        if (redo) manager.redo();
        else manager.undo();
        manager.stopCapturing();
        lastEdits.delete(entry.id);
        const after = ytext.toString();
        await syncToEditor(entry.id);
        if (before === after) return true;

        const position = editor.document.positionAt(after.length - sharedEnds(before, after).end);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        return true;
    }

    function applyRemote(id: string, update: Uint8Array) {
        const { ydoc } = getDoc(id, undefined, true);
        keepMirror(id, ydoc);
        Y.applyUpdate(ydoc, update, "remote");
        if (mirrors.has(id)) void syncToEditor(id);
    }

    function takeLocalChange(id: string, e: vscode.TextDocumentChangeEvent): boolean {
        const text = e.document.getText();
        const { ydoc, ytext } = getDoc(id);
        const mirror = mirrors.get(id);
        const arriving = landing.get(id);
        if (arriving && withEol(arriving.text, "\n") === withEol(text, "\n")) {
            if (mirror) mergeInto(mirror, arriving.state);
            return false;
        }
        if (!mirror) {
            if (ytext.toString() === text) return false;
            trackUndo(id, ytext, e);
            ydoc.transact(() => takeChanges(ytext, e.contentChanges, text), editSource(e));
            return true;
        }
        trackUndo(id, ytext, e);
        mirror.transact(() => takeChanges(mirror.getText("content"), e.contentChanges, text));
        mergeInto(ydoc, Y.encodeStateAsUpdate(mirror, Y.encodeStateVector(ydoc)), editSource(e));
        return true;
    }

    function editDocument(document: vscode.TextDocument, text: string, eol: vscode.EndOfLine): Thenable<boolean> {
        const current = document.getText();
        const target = withEol(text, document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
        const { start, end } = sharedEnds(current, target);
        const range = new vscode.Range(document.positionAt(start), document.positionAt(current.length - end));
        const inserted = target.slice(start, target.length - end);

        const editor = vscode.window.visibleTextEditors.find((e) => e.document === document);
        if (editor) {
            return editor.edit((b) => {
                if (current !== target) b.replace(range, inserted);
                if (document.eol !== eol) b.setEndOfLine(eol);
            }, { undoStopBefore: false, undoStopAfter: false });
        }
        const edits = current !== target ? [vscode.TextEdit.replace(range, inserted)] : [];
        if (document.eol !== eol) edits.push(vscode.TextEdit.setEndOfLine(eol));
        const edit = new vscode.WorkspaceEdit();
        edit.set(document.uri, edits);
        return vscode.workspace.applyEdit(edit);
    }

    async function syncToEditor(id: string) {
        if (syncing.has(id)) return;
        syncing.add(id);
        try {
            for (let tries = 0; tries < 200 && !stopped; tries++) {
                const path = pathOfId.get(id);
                const ydoc = docs.get(id);
                if (!path || !ydoc) return;
                const entry = entryAt(path);
                if (entry) await keepPrivateFile(path, entry);
                const text = ydoc.getText("content").toString();
                const hash = hashBytes(encoder.encode(text));

                if (readOnly) {
                    await keepOwnVersion(path, hash);
                    await writeToDisk(path, text, id);
                    if (docs.get(id)?.getText("content").toString() === text) return;
                    continue;
                }

                const document = openDocument(path);
                if (!document) {
                    await writeToDisk(path, text, id);
                    if (openDocument(path)) await sleep(200);
                    else if (docs.get(id)?.getText("content").toString() === text) return;
                    continue;
                }

                const eol = text.includes("\r\n") ? vscode.EndOfLine.CRLF : text.includes("\n") ? vscode.EndOfLine.LF : document.eol;
                if (document.eol === eol && withEol(document.getText(), "\n") === withEol(text, "\n")) {
                    claim(path, id, hash);
                    scheduleSave(path);
                    return;
                }
                landing.set(id, { text, state: Y.encodeStateAsUpdate(ydoc) });
                let ok = false;
                try { ok = await editDocument(document, text, eol); } catch { }
                landing.delete(id);
                if (!ok) await sleep(5);
            }
        } finally {
            syncing.delete(id);
            mirrors.get(id)?.destroy();
            mirrors.delete(id);
            codeMoved(id);
            drawFriendsSoon();
        }
    }

    let friends: FriendCursor[] = [];
    let people = new Map<string, OnlineUser>();
    let filesShown = "[]";
    const marksOf = new Map<number, CursorMarks>();
    let drawTimer: NodeJS.Timeout | undefined;

    function dropMarks(client: number) {
        const marks = marksOf.get(client);
        if (!marks) return;
        clearTimeout(marks.labelTimer);
        for (const type of [marks.caret, marks.selection, marks.label, marks.labelBelow]) type.dispose();
        marksOf.delete(client);
    }

    function marksFor(friend: FriendCursor, person: OnlineUser): CursorMarks {
        const color = /^#[0-9a-f]{6}$/i.test(person.color) ? person.color : COLORS[0];
        const look = `${color} ${person.name}`;
        let marks = marksOf.get(friend.client);
        if (marks?.look !== look) {
            dropMarks(friend.client);
            marks = { look, ...cursorMarks(person.name, color), movedAt: 0, labelUntil: 0 };
            marksOf.set(friend.client, marks);
        }
        if (marks.movedAt !== friend.movedAt) {
            marks.movedAt = friend.movedAt;
            marks.labelUntil = Date.now() + CURSOR_LABEL_MS;
            clearTimeout(marks.labelTimer);
            marks.labelTimer = setTimeout(drawFriendsSoon, CURSOR_LABEL_MS);
        }
        return marks;
    }

    function offsetOf(file: string, position: string | undefined): number | null {
        const ydoc = docs.get(file);
        if (!ydoc || !position) return null;
        try {
            const relative = Y.decodeRelativePosition(new Uint8Array(Buffer.from(position, "base64")));
            const absolute = Y.createAbsolutePositionFromRelativePosition(relative, ydoc);
            return absolute?.type === ydoc.getText("content") ? absolute.index : null;
        } catch {
            return null;
        }
    }

    function locate(file: string, position: string | undefined): vscode.Position | null {
        const offset = offsetOf(file, position);
        return offset === null ? null : positionAt(docs.get(file)!.getText("content").toString(), offset);
    }

    function showFriendFiles() {
        const files: Record<string, string> = {};
        for (const friend of [...friends].sort((a, b) => a.movedAt - b.movedAt)) {
            const path = pathOfId.get(friend.file);
            if (path) files[friend.userId] = path;
        }
        const now = JSON.stringify(Object.entries(files).sort());
        if (now === filesShown) return;
        filesShown = now;
        hooks.onFiles(files);
    }

    function drawFriend(friend: FriendCursor, marks: CursorMarks) {
        const path = pathOfId.get(friend.file);
        const anchor = locate(friend.file, friend.anchor);
        const head = locate(friend.file, friend.head);
        for (const editor of vscode.window.visibleTextEditors) {
            const caret: vscode.Range[] = [];
            const selection: vscode.Range[] = [];
            if (path && anchor && head && relPath(editor.document.uri) === path) {
                caret.push(new vscode.Range(head, head));
                if (!anchor.isEqual(head)) selection.push(new vscode.Range(anchor, head));
            }
            const label = Date.now() < marks.labelUntil ? caret : [];
            const onFirstLine = caret[0]?.start.line === 0;
            editor.setDecorations(marks.caret, caret);
            editor.setDecorations(marks.selection, selection);
            editor.setDecorations(marks.label, onFirstLine ? [] : label);
            editor.setDecorations(marks.labelBelow, onFirstLine ? label : []);
        }
    }

    function drawFriendsSoon() {
        if (stopped) return;
        drawTimer ??= setTimeout(() => {
            drawTimer = undefined;
            if (stopped) return;
            showFriendFiles();
            const clients = new Set(friends.map((friend) => friend.client));
            for (const client of [...marksOf.keys()]) if (!clients.has(client)) dropMarks(client);
            for (const friend of friends) {
                const person = people.get(friend.userId);
                if (person && (readOnly || !syncing.has(friend.file))) drawFriend(friend, marksFor(friend, person));
            }
            void keepUp();
        }, CURSOR_DRAW_MS);
    }

    const movedFiles = new Set<string>();
    let movedTimer: NodeJS.Timeout | undefined;
    function codeMoved(id: string) {
        if (stopped || !reconciled) return;
        movedFiles.add(id);
        movedTimer ??= setTimeout(() => {
            movedTimer = undefined;
            queueDiskWork(async () => {
                const files = new Set(movedFiles);
                movedFiles.clear();
                if (!stopped) hooks.onCodeMoved(files);
            });
        }, COMMENTS_DRAW_MS);
    }

    function placeOf(thread: CommentThreadInfo): CommentPlace | "syncing" | null {
        const path = pathOfId.get(thread.file) ?? thread.path;
        const file = path ? entryAt(path)?.id : undefined;
        if (!path || !file) return null;
        if (syncing.has(file) || mirrors.has(file)) return "syncing";
        const uri = isOurs(path, file) ? jamUri(path) : null;
        const ytext = docs.get(file)?.getText("content");
        const recreated = file !== thread.file;
        const start = recreated ? 0 : offsetOf(file, thread.start);
        const end = recreated ? 0 : offsetOf(file, thread.end);
        if (!uri || !ytext || start === null || end === null) return null;

        const text = ytext.toString();
        const wholeLines = (from: number, to: number) => {
            const range = new vscode.Range(positionAt(text, from), positionAt(text, to));
            return range.with(range.start.with({ character: 0 }));
        };
        if (!recreated && (start < end || !thread.quote.trim())) return { uri, range: wholeLines(start, end) };

        const lines = text.split(/(\r\n|\r|\n)/);
        const height = thread.quote.split(/\r\n|\r|\n/).length;
        const matches = findCode(lines.filter((_, i) => i % 2 === 0), thread.quote).map((line) => codeBetween(lines, line, line + height - 1));
        const restored = recreated ? undefined : matches.find(({ from, to }) => from <= start && start <= to + 2);
        const found = restored ?? (thread.unique && matches.length === 1 ? matches[0] : undefined);
        if (!found) return { uri, range: wholeLines(start, start), outdated: true };
        return { uri, range: wholeLines(found.from, found.to), movedTo: { file, ...encodeCode(ytext, found) } };
    }

    function codeBetween(lines: string[], first: number, last: number): { from: number; to: number } {
        const from = lines.slice(0, first * 2).join("").length;
        return { from, to: from + lines.slice(first * 2, last * 2 + 1).join("").length };
    }

    function encodeCode(ytext: Y.Text, { from, to }: { from: number; to: number }) {
        return { start: encodePosition(ytext, from), end: encodePosition(ytext, to, -1) };
    }

    function anchorAt(uri: vscode.Uri, range: vscode.Range): CommentAnchor & { quote: string; unique: boolean } | null {
        const path = relPath(uri);
        const entry = path ? entryAt(path) : undefined;
        if (!path || entry?.kind !== "live" || !isOurs(path, entry.id)) return null;
        const ytext = (mirrors.get(entry.id) ?? docs.get(entry.id))?.getText("content");
        if (!ytext) return null;
        const { start, end } = range;
        const last = end.line > start.line && end.character === 0 ? end.line - 1 : end.line;
        const text = ytext.toString();
        const lines = text.split(/(\r\n|\r|\n)/);
        const code = codeBetween(lines, start.line, last);
        const quote = text.slice(code.from, code.to).slice(0, MAX_QUOTE_LENGTH);
        const unique = findCode(lines.filter((_, i) => i % 2 === 0), quote).length === 1;
        return { file: entry.id, ...encodeCode(ytext, code), quote, unique };
    }

    let followed: { userId: string; file: string | null; opened: boolean; inView: boolean; topLine: number } | null = null;

    function follow(userId: string | null) {
        followed = userId ? { userId, file: null, opened: false, inView: false, topLine: 0 } : null;
        hooks.onFollowing(userId);
        sendCursorSoon();
        drawFriendsSoon();
    }

    function latestCursor(userId: string): FriendCursor | undefined {
        return friends.filter((friend) => friend.userId === userId).sort((a, b) => b.movedAt - a.movedAt)[0];
    }

    function leader(): FriendCursor | undefined {
        const seen = new Set<string>();
        let friend = followed ? latestCursor(followed.userId) : undefined;
        while (friend?.following) {
            if (seen.has(friend.userId)) return undefined;
            seen.add(friend.userId);
            friend = latestCursor(friend.following);
        }
        return friend;
    }

    function activeFile(): string | undefined {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input as { uri?: vscode.Uri } | undefined;
        const path = input?.uri ? relPath(input.uri) : null;
        return path ? entryAt(path)?.id : undefined;
    }

    async function keepUp() {
        const friend = leader();
        const path = friend && pathOfId.get(friend.file);
        const uri = path ? jamUri(path) : null;
        if (!followed || !friend || !uri) return;

        if (followed.file !== friend.file) {
            const following = followed;
            if (!isOurs(path!, friend.file) || !await pathExists(uri)) {
                setTimeout(drawFriendsSoon, 500);
                return;
            }
            if (stopped || followed !== following || following.file === friend.file) return;
            Object.assign(following, { file: friend.file, opened: false, inView: false });
            if (activeFile() !== friend.file) {
                const options = { preserveFocus: true, preview: true };
                try {
                    if (IMAGE_FILE.test(path!)) await vscode.commands.executeCommand("vscode.open", uri, options);
                    else await vscode.commands.executeCommand("vscode.openWith", uri, "default", options);
                } catch { }
                drawFriendsSoon();
                return;
            }
        }

        if (activeFile() === friend.file) followed.opened = true;
        const editor = vscode.window.activeTextEditor;
        const head = locate(friend.file, friend.head);
        if (!editor || !head || relPath(editor.document.uri) !== path || (syncing.has(friend.file) && !readOnly)) return;
        if (noteView(editor, head)) return;
        followed.inView = false;
        editor.revealRange(new vscode.Range(head, head), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    function noteView(editor: vscode.TextEditor, head: vscode.Position): boolean {
        const visible = editor.visibleRanges.some((range) => range.start.line <= head.line && head.line <= range.end.line);
        if (followed && visible) {
            followed.inView = true;
            followed.topLine = editor.visibleRanges[0].start.line;
        }
        return visible;
    }

    function stopIfScrolledAway(editor: vscode.TextEditor) {
        const friend = leader();
        if (!followed || !friend || friend.file !== followed.file || editor !== vscode.window.activeTextEditor) return;
        const head = locate(friend.file, friend.head);
        if (!head || noteView(editor, head)) return;
        if (followed.inView && editor.visibleRanges[0]?.start.line !== followed.topLine) follow(null);
    }

    function stopIfSwitchedFile() {
        if (!followed?.file) return;
        if (activeFile() === followed.file) followed.opened = true;
        else if (followed.opened && pathOfId.has(followed.file)) follow(null);
    }

    function encodePosition(ytext: Y.Text, offset: number, assoc = 0): string {
        return Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, offset, assoc))).toString("base64");
    }

    function myCursor(): { file: string | null; anchor?: string; head?: string } {
        const editor = vscode.window.activeTextEditor;
        const path = editor ? relPath(editor.document.uri) : null;
        const file = path ? entryAt(path)?.id : undefined;
        if (!editor || !file) return { file: null };
        const ytext = (mirrors.get(file) ?? docs.get(file))?.getText("content");
        if (!ytext) return { file };
        const text = ytext.toString();
        const relative = (position: vscode.Position) => encodePosition(ytext, Math.min(offsetAt(text, position), text.length));
        return { file, anchor: relative(editor.selection.anchor), head: relative(editor.selection.active) };
    }

    let cursorTimer: NodeJS.Timeout | undefined;
    let lastCursor = "";
    let iMoved = false;
    function sendCursorSoon(moved = false) {
        if (stopped || !reconciled) return;
        iMoved ||= moved;
        cursorTimer ??= setTimeout(() => {
            cursorTimer = undefined;
            const cursor = { ...myCursor(), following: followed?.userId };
            const now = JSON.stringify(cursor);
            if (now === lastCursor && !iMoved) return;
            iMoved = false;
            lastCursor = now;
            send({ type: "cursor", ...cursor });
        }, CURSOR_SEND_MS);
    }

    disposables.push(
        vscode.window.onDidChangeTextEditorSelection((e) => {
            if (e.textEditor !== vscode.window.activeTextEditor) return;
            if (followed && e.kind !== undefined) follow(null);
            sendCursorSoon(e.kind !== undefined);
        }),
        vscode.window.onDidChangeTextEditorVisibleRanges((e) => stopIfScrolledAway(e.textEditor)),
        vscode.window.tabGroups.onDidChangeTabs(stopIfSwitchedFile),
        vscode.window.tabGroups.onDidChangeTabGroups(stopIfSwitchedFile),
        vscode.window.onDidChangeActiveTextEditor(() => sendCursorSoon()),
        vscode.window.onDidChangeVisibleTextEditors(drawFriendsSoon),
        vscode.workspace.onDidChangeTextDocument((e) => { if (relPath(e.document.uri)) drawFriendsSoon(); }),
        { dispose: () => { for (const client of [...marksOf.keys()]) dropMarks(client); } },
    );

    function getDoc(id: string, seedContent?: string, skipRequestState = false): { ydoc: Y.Doc; ytext: Y.Text } {
        let ydoc = docs.get(id);
        if (!ydoc) {
            ydoc = new Y.Doc();
            if (clientId !== null) ydoc.clientID = clientId;
            docs.set(id, ydoc);
            const ytext = ydoc.getText("content");
            const cached = cache.get(id);
            if (cached) {
                cache.delete(id);
                try { Y.applyUpdate(ydoc, cached, "cache"); } catch { }
            }

            ydoc.on("update", (update: Uint8Array, origin: unknown) => {
                saveToCache(id);
                codeMoved(id);
                if (origin === "remote") return;
                send({ type: "update", id, update: Buffer.from(update).toString("base64"), source: isEditSource(origin) ? origin : "tool" });
            });

            ytext.observe((_, txn) => {
                const path = pathOfId.get(id);
                if (!path) return;
                if (suppressDiskWrite.has(id)) return;
                if (!readOnly && isOurs(path, id)) touchBaseline(path, { id, hash: hashBytes(encoder.encode(ytext.toString())) });
                if (!txn.local) void syncToEditor(id);
            });

            if (seedContent) ydoc.transact(() => ytext.insert(0, seedContent), "tool");
            if (!skipRequestState) send({ type: "request_state", id });
        }
        return { ydoc, ytext: ydoc.getText("content") };
    }

    function applyKnownUpdate(id: string, rawUpdate: Uint8Array): { ydoc: Y.Doc; ytext: Y.Text } {
        const { ydoc, ytext } = getDoc(id, undefined, true);
        Y.applyUpdate(ydoc, rawUpdate, "remote");
        return { ydoc, ytext };
    }

    function addToTree(files: [path: string, bytes: Uint8Array][]) {
        const added = files.map(([path, bytes]) => {
            const replaced = entryAt(path);
            const entry: TreeEntry = { id: newFileId(), kind: classify(path, bytes) };
            if (replaced) entry.from = { id: replaced.id, hash: liveBaseline[path]?.hash ?? "" };
            return { path, bytes, replaced, entry };
        });
        tree.transact(() => { for (const { path, entry } of added) paths.set(path, entry); }, "local");
        for (const { path, bytes, replaced, entry } of added) {
            if (replaced) forget(replaced.id);
            if (replaced?.kind === "live" && entry.kind === "snapshot") announceNotLive(path);
            if (entry.kind === "live") getDoc(entry.id, decoder.decode(bytes), true);
            touchBaseline(path, { id: entry.id, hash: entry.kind === "live" ? hashBytes(bytes) : "", unconfirmed: true });
            if (entry.kind === "snapshot") uploadWhenSettled(entry.id);
        }
    }

    function announceNotLive(path: string) {
        showInfo(`jamboree: ${path} is too big to sync live now (or isn't text anymore), so it syncs whenever it's saved instead.`);
    }

    function removeFromTree(path: string) {
        const doomed = treePathsUnder(path);
        if (doomed.length === 0) return;
        tree.transact(() => {
            for (const p of doomed) {
                const entry = entryAt(p);
                paths.delete(p);
                if (entry) forget(entry.id);
                touchBaseline(p, null);
            }
        }, "local");
    }

    function renameInTree(from: string, to: string | null) {
        const moving = treePathsUnder(from);
        if (moving.length === 0) return;
        tree.transact(() => {
            for (const p of moving) {
                const entry = entryAt(p);
                const base = liveBaseline[p];
                paths.delete(p);
                touchBaseline(p, null);
                if (!entry) continue;
                const target = to === null ? null : to + p.slice(from.length);
                if (target === null || staysPrivate(target)) {
                    forget(entry.id);
                    continue;
                }
                const replaced = entryAt(target);
                if (replaced && replaced.id !== entry.id) forget(replaced.id);
                paths.set(target, entry);
                if (base) touchBaseline(target, { ...base, id: entry.id });
            }
        }, "local");
    }

    function isRenaming(path: string): boolean {
        for (const p of renaming.keys()) if (path === p || path.startsWith(p + "/")) return true;
        return false;
    }

    function markRenaming(path: string) {
        clearTimeout(renaming.get(path));
        renaming.set(path, setTimeout(() => renaming.delete(path), 5000));
    }

    function unmarkRenaming(path: string) {
        clearTimeout(renaming.get(path));
        renaming.delete(path);
    }

    async function saveLostCopy(path: string, bytes: Uint8Array, winner = "someone else") {
        if (!jamUri(path)) return;
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder.uri, CONFLICTS_DIR, stamp, path), bytes);
        showWarning(
            `jamboree: ${winner} changed ${path} at the same time, and their version won. Yours is saved under ${CONFLICTS_DIR}/${stamp}/.`,
        );
    }

    function currentHash(entry: TreeEntry): string | undefined {
        if (entry.kind === "snapshot") return lastSnapshotHash.get(entry.id);
        const doc = docs.get(entry.id);
        return doc ? hashBytes(encoder.encode(doc.getText("content").toString())) : undefined;
    }

    async function replaceLocal(path: string, old: TreeEntry, entry: TreeEntry) {
        if (entry.kind === "snapshot") {
            forget(old.id);
            if (entry.from?.id === old.id && old.kind === "live") announceNotLive(path);
            return;
        }
        let mine: Uint8Array | null = null;
        const oldDoc = docs.get(old.id);
        if (oldDoc) mine = encoder.encode(oldDoc.getText("content").toString());
        else {
            const uri = jamUri(path);
            if (uri) try { mine = await vscode.workspace.fs.readFile(uri); } catch { }
        }
        forget(old.id);
        await materialize(entry);
        if (readOnly || !mine || mine.length === 0) return;
        const lost = mine;
        setTimeout(() => {
            if (currentHash(entry) !== hashBytes(lost)) void saveLostCopy(path, lost);
        }, 1500);
    }

    async function materialize(entry: TreeEntry) {
        if (entry.kind === "snapshot") return;
        getDoc(entry.id);
        await syncToEditor(entry.id);
    }

    async function syncMovedFile(path: string, entry: TreeEntry, state?: Uint8Array) {
        if (entry.kind === "snapshot") {
            uploadWhenSettled(entry.id);
            return;
        }
        const bytes = await readLocal(path);
        const ydoc = docs.get(entry.id);
        if (!bytes || !ydoc || stopped || entryAt(path)?.id !== entry.id) return;
        if (state && classify(path, bytes) === "snapshot") {
            addToTree([[path, bytes]]);
            return;
        }
        const text = decoder.decode(bytes);
        if (state) {
            const mirror = new Y.Doc();
            mirror.clientID = ydoc.clientID;
            mergeInto(mirror, state);
            replaceText(mirror.getText("content"), text);
            mergeInto(ydoc, Y.encodeStateAsUpdate(mirror, Y.encodeStateVector(ydoc)), "tool");
            mirror.destroy();
        }
        if (ydoc.getText("content").toString() !== text) await syncToEditor(entry.id);
    }

    function applyRemoteTree(changes: Map<string, { action: "add" | "update" | "delete"; oldValue: unknown }>, before: Map<string, string>) {
        const moves: [from: string, to: string, entry: TreeEntry, state?: Uint8Array][] = [];
        const replaced: [string, TreeEntry, TreeEntry][] = [];
        const created: [string, TreeEntry][] = [];
        const gone: [string, TreeEntry][] = [];

        for (const [path, change] of changes) {
            const entry = entryAt(path);
            const old = isTreeEntry(change.oldValue) ? change.oldValue : undefined;
            if (entry) {
                const from = before.get(entry.id);
                if (from !== undefined && from !== path && entryAt(from)?.id !== entry.id) {
                    const doc = syncing.has(entry.id) ? undefined : docs.get(entry.id);
                    moves.push([from, path, entry, doc && Y.encodeStateAsUpdate(doc)]);
                    markRenaming(from);
                }
                else if (from === path) continue;
                else if (old && old.id !== entry.id && !pathOfId.has(old.id)) replaced.push([path, old, entry]);
                else created.push([path, entry]);
            } else if (old && !pathOfId.has(old.id)) {
                gone.push([path, old]);
            }
        }

        queueDiskWork(async () => {
            for (const [from, to, entry, state] of moves) {
                await keepOwnVersion(to);
                await writesFinished(entry.id);
                const ours = isOurs(from, entry.id);
                if (ours) await keepPrivateFile(to, entry, await readLocal(from));
                const document = openDocument(from);
                if (ours && !readOnly && document?.isDirty) await document.save();
                const moved = ours && await moveOnDisk(from, to);
                unmarkRenaming(from);
                if (!moved) await materialize(entry);
                else if (!readOnly) await syncMovedFile(to, entry, state);
            }
            for (const [path, old, entry] of replaced) await replaceLocal(path, old, entry);
            for (const [, entry] of created) await materialize(entry);
            for (const [path, old] of gone) {
                await writesFinished(old.id);
                await keepOwnVersion(path);
                forget(old.id);
                if (!liveBaseline[path]) continue;
                touchBaseline(path, null);
                await deleteFromDisk(path);
            }
        });
    }

    async function seedFromEditor(path: string, document: vscode.TextDocument) {
        if (entryAt(path)) return;
        await loadGitignoresAbove(path);
        if (stopped || staysPrivate(path) || entryAt(path) || isRenaming(path)) return;
        addToTree([[path, encoder.encode(document.getText())]]);
    }

    async function loadFromDisk(uri: vscode.Uri) {
        const path = relPath(uri);
        if (!path) return;
        await reloadRules(path);
        await loadGitignoresAbove(path);
        if (staysPrivate(path) || entryAt(path) || isRenaming(path)) return;

        try {
            if ((await vscode.workspace.fs.stat(uri)).type === vscode.FileType.Directory) {
                for (const child of await vscode.workspace.findFiles(new vscode.RelativePattern(uri, "**/*"), EXCLUDE)) {
                    await loadFromDisk(child);
                }
                return;
            }
            const bytes = await vscode.workspace.fs.readFile(uri);
            if (stopped || entryAt(path)) return;
            addToTree([[path, bytes]]);
        } catch { }
    }

    function cachedOnly(id: string): Catchup | undefined {
        const cached = cache.get(id);
        if (!cached) return undefined;
        const scratch = new Y.Doc();
        Y.applyUpdate(scratch, cached);
        const bytes = encoder.encode(scratch.getText("content").toString());
        return { hash: hashBytes(bytes), bytes, serverSv: Y.encodeStateVector(new Map()) };
    }

    function forgetUnsentEdits() {
        const mine = myClientIds(context, jam.jamId);
        mine.delete(tree.clientID);
        for (const [id, bytes] of [...cache]) {
            const got = catchup.get(id);
            const doc = new Y.Doc();
            Y.applyUpdate(doc, bytes);
            const serverDs: DeleteRanges = got?.rawUpdate ? Y.decodeUpdate(got.rawUpdate).ds.clients : new Map();
            const unsent = missingFromServer(doc, got?.serverSv ?? Y.encodeStateVector(new Map()), serverDs, mine);
            const path = pathOfId.get(id);
            if (unsent && path) delete liveBaseline[path];
            doc.destroy();
            dropFromCache(id);
        }
        cachedAtStart.clear();
    }

    async function reconcile() {
        if (readOnly) forgetUnsentEdits();
        const EMPTY_HASH = hashBytes(new Uint8Array());
        type Remote = Catchup & { entry: TreeEntry };
        const remotes = new Map<string, Remote>();
        const pending = new Set<string>();
        for (const [path, entry] of paths.entries()) {
            if (!isTreeEntry(entry)) continue;
            const got = catchup.get(entry.id) ?? (entry.kind === "live" ? cachedOnly(entry.id) : undefined);
            if (entry.kind === "snapshot" && !got) pending.add(path);
            else remotes.set(path, { hash: EMPTY_HASH, bytes: new Uint8Array(), ...got, entry });
        }

        await loadJamConfig(remotes.get("jam.json")?.bytes);
        for (const [path, remote] of remotes) if (isGitignoreFile(path)) await loadGitignore(parentDir(path), remote.bytes);

        for (const doc of vscode.workspace.textDocuments) {
            if (doc.isDirty && relPath(doc.uri)) await doc.save();
        }
        if (stopped) return;
        await setReadOnly(context, folder, readOnly);

        const localPaths = new Set(await filesOnDisk());
        if (!trusted) trust({ versions: [await readRuleFiles([...localPaths])] });
        const localBytes = new Map<string, Uint8Array>();
        const readErrors = new Set<string>();
        for (const path of new Set([...localPaths, ...Object.keys(liveBaseline), ...remotes.keys()])) {
            await loadGitignoresAbove(path);
            const uri = jamUri(path);
            if (!uri || staysPrivate(path)) continue;
            try {
                localBytes.set(path, await vscode.workspace.fs.readFile(uri));
            } catch (err) {
                if (!(err instanceof vscode.FileSystemError) || err.code !== "FileNotFound") readErrors.add(path);
            }
        }
        if (stopped) return;

        if (localBytes.size === 0) for (const path of Object.keys(liveBaseline)) delete liveBaseline[path];
        const transfers: Promise<void>[] = [];

        for (const [path, base] of Object.entries(liveBaseline)) {
            if (!base.id || remotes.get(path)?.entry.id === base.id) continue;
            const target = pathOfId.get(base.id);
            const bytes = localBytes.get(path);
            if (!target || !bytes || localBytes.has(target) || liveBaseline[target] || staysPrivate(target)) continue;
            if (!await moveOnDisk(path, target)) continue;
            localBytes.set(target, bytes);
            localBytes.delete(path);
        }

        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        let conflicts = 0;

        async function saveConflictCopy(path: string, bytes: Uint8Array) {
            conflicts++;
            liveBaseline[path] = { id: null, hash: hashBytes(bytes) };
            await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder.uri, CONFLICTS_DIR, stamp, path), bytes);
        }

        function acceptRemote(path: string, remote: Remote) {
            const { id, kind } = remote.entry;
            if (kind === "snapshot") {
                transfers.push(downloadSnapshot(remote.hash).then(async (bytes) => {
                    if (!bytes || stopped || pathOfId.get(id) !== path) return;
                    await writeBinaryToDisk(path, bytes);
                    lastSnapshotHash.set(id, remote.hash);
                    touchBaseline(path, { id, hash: remote.hash });
                }));
            } else {
                suppressDiskWrite.add(id);
                if (remote.rawUpdate) applyKnownUpdate(id, remote.rawUpdate);
                else getDoc(id, undefined, true);
                suppressDiskWrite.delete(id);
                transfers.push(syncToEditor(id));
            }
        }

        function adoptRemote(path: string, remote: Remote) {
            const { id, kind } = remote.entry;
            if (kind === "snapshot") {
                lastSnapshotHash.set(id, remote.hash);
            } else {
                suppressDiskWrite.add(id);
                if (remote.rawUpdate) applyKnownUpdate(id, remote.rawUpdate);
                else getDoc(id, undefined, true);
                suppressDiskWrite.delete(id);
            }
            liveBaseline[path] = { id, hash: remote.hash };
        }

        const adds: [path: string, bytes: Uint8Array][] = [];
        function keepLocalAndUpload(path: string, bytes: Uint8Array, remote?: Remote) {
            if (readOnly) {
                delete liveBaseline[path];
                return;
            }
            const kind = classify(path, bytes);
            if (!remote || remote.entry.kind !== kind) {
                adds.push([path, bytes]);
                return;
            }

            const { id } = remote.entry;
            if (kind === "snapshot") {
                lastSnapshotHash.set(id, remote.hash);
                transfers.push(uploadSnapshot(path, remote.entry, bytes));
            } else {
                const { ydoc, ytext } = getDoc(id, undefined, true);
                suppressDiskWrite.add(id);
                if (remote.rawUpdate) Y.applyUpdate(ydoc, remote.rawUpdate, "remote");
                suppressDiskWrite.delete(id);
                ydoc.transact(() => replaceText(ytext, decoder.decode(bytes)), "tool");
                liveBaseline[path] = { id, hash: hashBytes(bytes) };
            }
        }

        const allPaths = new Set([...localBytes.keys(), ...remotes.keys(), ...Object.keys(liveBaseline)]);
        for (const path of allPaths) {
            if (stopped) return;
            if (staysPrivate(path)) {
                const mine = liveBaseline[path] ? await readLocal(path) : null;
                if (mine && hashBytes(mine) !== liveBaseline[path].hash) delete liveBaseline[path];
                continue;
            }
            if (readErrors.has(path)) continue;
            const baselineHash = liveBaseline[path]?.hash;
            const local = localBytes.get(path);
            if (pending.has(path)) {
                if (local && baselineHash === "" && !readOnly) transfers.push(uploadSnapshot(path, entryAt(path)!, local));
                continue;
            }
            const remote = remotes.get(path);
            const hasBaseline = baselineHash !== undefined;
            const localHash = local ? hashBytes(local) : MISSING;
            const remoteHash = remote ? remote.hash : MISSING;

            if (!hasBaseline && !local && remote) { acceptRemote(path, remote); continue; }
            if (!hasBaseline && local && !remote) { keepLocalAndUpload(path, local); continue; }
            if (!hasBaseline && local && remote) {
                if (localHash === remoteHash) { adoptRemote(path, remote); continue; }
                await saveConflictCopy(path, local);
                acceptRemote(path, remote);
                continue;
            }
            if (hasBaseline && !local && !remote) { delete liveBaseline[path]; continue; }
            if (hasBaseline && !local && remote) {
                if (remoteHash === baselineHash && !readOnly) removeFromTree(path);
                else acceptRemote(path, remote);
                continue;
            }
            if (hasBaseline && local && !remote) {
                if (liveBaseline[path].unconfirmed) { keepLocalAndUpload(path, local); continue; }
                if (localHash !== baselineHash) await saveConflictCopy(path, local);
                delete liveBaseline[path];
                await deleteFromDisk(path);
                continue;
            }
            if (localHash === baselineHash && remoteHash === baselineHash) { adoptRemote(path, remote!); continue; }
            if (localHash === baselineHash) { acceptRemote(path, remote!); continue; }
            if (remoteHash === baselineHash && !readOnly) { keepLocalAndUpload(path, local!, remote); continue; }
            if (localHash === remoteHash) { adoptRemote(path, remote!); continue; }
            await saveConflictCopy(path, local!);
            acceptRemote(path, remote!);
        }

        if (stopped) return;
        if (adds.length > 0) addToTree(adds);

        const mine = myClientIds(context, jam.jamId);
        mine.delete(tree.clientID);
        for (const { entry, serverSv, rawUpdate } of remotes.values()) {
            if (entry.kind !== "live" || !serverSv || !cachedAtStart.has(entry.id)) continue;
            const cached = docs.has(entry.id) ? undefined : cache.get(entry.id);
            const doc = docs.get(entry.id) ?? (cached ? new Y.Doc() : undefined);
            if (!doc) continue;
            if (cached) Y.applyUpdate(doc, cached);
            const serverDs: DeleteRanges = rawUpdate ? Y.decodeUpdate(rawUpdate).ds.clients : new Map();
            const lost = missingFromServer(doc, serverSv, serverDs, mine);
            if (cached) doc.destroy();
            if (lost) send({ type: "update", id: entry.id, update: Buffer.from(lost).toString("base64"), source: "tool" });
        }

        for (const id of cachedAtStart) if (!pathOfId.has(id)) dropFromCache(id);
        cache.clear();

        catchup.clear();
        await Promise.all(transfers);
        if (stopped) return;
        await loadJamConfig();
        for (const path of paths.keys()) if (isGitignoreFile(path)) await loadGitignore(parentDir(path));
        reviewRulesSoon();
        await flushBaselineNow();
        if (conflicts > 0) {
            showWarning(
                `jamboree: ${conflicts} file(s) changed here and in the jam while you were apart. ` +
                `Your version${conflicts === 1 ? " is" : "s are"} saved under ${CONFLICTS_DIR}/${stamp}/, and the jam's version is now live.`,
            );
        }
    }

    async function startWatching() {
        if (stopped || readOnly) return;

        for (const editor of vscode.window.visibleTextEditors) {
            const path = relPath(editor.document.uri);
            if (path) void seedFromEditor(path, editor.document);
        }

        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));

        watcher.onDidCreate(loadFromDisk);

        const takeDiskChange = async (uri: vscode.Uri) => {
            const path = relPath(uri);
            if (!path) return;

            await reloadRules(path);
            await loadGitignoresAbove(path);
            if (applyingDisk.has(path) || isRenaming(path)) return;

            const entry = entryAt(path);
            if (staysPrivate(path)) {
                if (!entry || openDocument(path) || syncing.has(entry.id)) return;
                const local = await readLocal(path);
                if (local && ![writtenHash.get(path), liveBaseline[path]?.hash].includes(hashBytes(local))) touchBaseline(path, null);
                return;
            }
            if (!entry) {
                await loadFromDisk(uri);
                return;
            }
            if (!isOurs(path, entry.id)) {
                if (entry.kind === "live") void syncToEditor(entry.id);
                return;
            }

            if (entry.kind === "snapshot") {
                uploadWhenSettled(entry.id);
                return;
            }

            let bytes: Uint8Array;
            try {
                bytes = await vscode.workspace.fs.readFile(uri);
            } catch {
                return;
            }

            if (openDocument(path) || syncing.has(entry.id) || entryAt(path)?.id !== entry.id) return;
            if (hashBytes(bytes) === writtenHash.get(path)) return;
            writtenHash.delete(path);
            if (bytes.length > SNAPSHOT_SIZE_LIMIT || isBinaryContent(bytes) || !isUtf8(bytes, true)) {
                addToTree([[path, bytes]]);
                return;
            }
            const text = decoder.decode(bytes);
            const { ydoc, ytext } = getDoc(entry.id);
            if (ytext.toString() !== text) {
                ydoc.transact(() => replaceText(ytext, text), "tool");
            }
        };

        watcher.onDidChange(takeDiskChange);

        watcher.onDidDelete((uri) => {
            const path = relPath(uri);
            if (path) void reloadRules(path);
            if (!path || applyingDisk.has(path) || isRenaming(path)) return;
            removeFromTree(path);
        });

        disposables.push(
            watcher,
            vscode.workspace.onWillRenameFiles((e) => {
                for (const { oldUri, newUri } of e.files) {
                    const from = relPath(oldUri);
                    const to = relPath(newUri);
                    if (!from || treePathsUnder(from).length === 0) continue;
                    markRenaming(from);
                    if (to) markRenaming(to);
                }
            }),
            vscode.workspace.onDidRenameFiles(async (e) => {
                for (const { oldUri, newUri } of e.files) {
                    const from = relPath(oldUri);
                    const to = relPath(newUri);
                    if (from) renameInTree(from, to);
                    if (from) unmarkRenaming(from);
                    if (to) unmarkRenaming(to);
                }
                for (const { newUri } of e.files) {
                    const to = relPath(newUri);
                    for (const path of to ? treePathsUnder(to) : []) {
                        if (openDocument(path)?.isDirty) scheduleSave(path);
                        await takeDiskChange(vscode.Uri.joinPath(folder.uri, path));
                    }
                }
            }),
            vscode.workspace.onDidOpenTextDocument((doc) => {
                const path = relPath(doc.uri);
                if (path) void seedFromEditor(path, doc);
            }),
            vscode.workspace.onDidChangeTextDocument((e) => {
                const path = relPath(e.document.uri);
                if (!path || isRenaming(path)) return;
                const entry = entryAt(path);
                if (staysPrivate(path)) {
                    if (entry && e.contentChanges.length > 0 && !syncing.has(entry.id)) touchBaseline(path, null);
                    return;
                }
                if (!entry) {
                    void seedFromEditor(path, e.document);
                    return;
                }
                if (entry.kind === "snapshot") return;
                if (!isOurs(path, entry.id)) {
                    if (e.contentChanges.length > 0) void syncToEditor(entry.id);
                    return;
                }
                const text = e.document.getText();
                if (Buffer.byteLength(text) > SNAPSHOT_SIZE_LIMIT && !syncing.has(entry.id)) {
                    addToTree([[path, encoder.encode(text)]]);
                    void e.document.save();
                    return;
                }
                if (takeLocalChange(entry.id, e)) scheduleSave(path);
            }),
            vscode.workspace.onDidCloseTextDocument((doc) => {
                const path = relPath(doc.uri);
                const entry = path ? entryAt(path) : undefined;
                if (entry) dropUndo(entry.id);
            }),
        );

        for (const doc of vscode.workspace.textDocuments) {
            const path = relPath(doc.uri);
            const entry = path && doc.isDirty && !staysPrivate(path) ? entryAt(path) : undefined;
            if (!path || entry?.kind !== "live" || syncing.has(entry.id) || !isOurs(path, entry.id)) continue;
            const { ydoc, ytext } = getDoc(entry.id);
            ydoc.transact(() => replaceText(ytext, doc.getText()), "tool");
            scheduleSave(path);
        }
    }

    ws.addEventListener("message", (e) => {
        let msg;
        try {
            msg = JSON.parse(e.data.toString());
        } catch {
            return;
        }

        if (msg.type === "pong") {
            answered = true;
            confirmBaseline();
            if (caughtUp && typeof msg.seq === "number") markSeen(msg.seq);
            return;
        }

        if (msg.type === "synced") {
            hooks.onConnection("connected");
            if (!reconciled) {
                reconciled = true;
                if (typeof msg.seq === "number") catchUp(msg.seq, new Map(cache)).catch((err) => console.error("jamboree: couldn't work out what you missed", err));
                queueDiskWork(async () => {
                    try {
                        await reconcile();
                        await startWatching();
                        sendCursorSoon();
                        if (!stopped) hooks.onCodeMoved();
                    } catch (err) {
                        console.error("jamboree: couldn't finish syncing", err);
                        showError(`jamboree: something went wrong while syncing "${jam.name}", so changes aren't syncing. Reload the window to try again. (${err})`);
                    }
                });
            }
            return;
        }

        if (msg.type === "session") {
            readOnly = msg.role === "viewer";
            if (typeof msg.clientId === "number") {
                clientId = msg.clientId;
                tree.clientID = msg.clientId;
                void remeberClientId(context, jam.jamId, msg.clientId);
            }
            return;
        }

        if (msg.type === "presence") {
            const everyone: Member[] = msg.members ?? msg.online;
            people = new Map(everyone.map((person) => [person.id, person]));
            hooks.onPresence(msg.online, everyone, msg.jam);
            if (followed && !msg.online.some((person: OnlineUser) => person.id === followed?.userId)) follow(null);
            drawFriendsSoon();
            return;
        }

        if (msg.type === "cursors") {
            friends = msg.cursors.filter((friend: FriendCursor) => friend.client !== clientId);
            drawFriendsSoon();
            return;
        }

        if (msg.type === "chat") {
            lastChat = Math.max(lastChat, ...msg.messages.map((message: ChatMessage) => message.id));
            hooks.onChat(msg.messages, msg.people, !!msg.history);
            return;
        }

        if (msg.type === "comments") {
            lastComment = Math.max(lastComment, ...msg.comments.map((comment: CommentInfo) => comment.id));
            hooks.onComments(msg);
            return;
        }

        if (msg.type === "error") {
            if (msg.code === "chat_refused") hooks.onChatRefused(msg.body, msg.message);
            else if (msg.code === "comment_refused") hooks.onCommentRefused(msg.message, msg.body);
            else if (msg.code === "no_such_jam") hooks.onJamGone("deleted", msg.deletedBy);
            else if (msg.code === "not_a_member") hooks.onJamGone(msg.banned ? "banned" : "not_member");
            else if (msg.code === "unauthorized") {
                shutdown();
                ws.close();
                hooks.onUnauthorized();
            }
            else if (msg.code === "outdated") {
                shutdown();
                ws.close();
                hooks.onOutdated();
            }
            return;
        }

        if (msg.type === "tree") {
            if (typeof msg.update === "string") Y.applyUpdate(tree, new Uint8Array(Buffer.from(msg.update, "base64")), "remote");
            return;
        }

        if ((msg.type === "update" || msg.type === "snapshot") && (typeof msg.id !== "string" || !FILE_ID.test(msg.id))) return;
        if (msg.type === "snapshot" && (typeof msg.hash !== "string" || !SHA256.test(msg.hash))) return;

        if (!reconciled && msg.type === "update") {
            const rawUpdate = new Uint8Array(Buffer.from(msg.update, "base64"));
            const scratch = new Y.Doc();
            const cached = cache.get(msg.id);
            if (cached && !readOnly) Y.applyUpdate(scratch, cached);
            Y.applyUpdate(scratch, rawUpdate);
            const serverSv = typeof msg.sv === "string" ? new Uint8Array(Buffer.from(msg.sv, "base64")) : undefined;
            const bytes = encoder.encode(scratch.getText("content").toString());
            catchup.set(msg.id, { hash: hashBytes(bytes), bytes, rawUpdate, serverSv });
            return;
        }
        if (!reconciled && msg.type === "snapshot") {
            catchup.set(msg.id, { hash: msg.hash });
            return;
        }

        if (msg.type === "update") {
            applyRemote(msg.id, new Uint8Array(Buffer.from(msg.update, "base64")));
        }

        if (msg.type === "snapshot") {
            void receiveSnapshot(msg.id, msg.hash, typeof msg.replacedBy === "string" ? msg.replacedBy : undefined);
        }
    });

    ws.addEventListener("open", async () => {
        opened = true;
        await cacheReady;
        const have: Record<string, string> = {};
        for (const [id, bytes] of cache) have[id] = Buffer.from(Y.encodeStateVectorFromUpdate(bytes)).toString("base64");
        send({ type: "auth", token });
        send({ type: "join_jam", jamId: jam.jamId, protocol: PROTOCOL_VERSION, have });
    });

    ws.addEventListener("error", () => { });

    ws.addEventListener("close", (e) => {
        if (stopped) return;
        shutdown();
        if (e.code === ROLE_CHANGED) {
            hooks.onRoleChanged(e.reason);
            return;
        }
        hooks.onConnection("disconnected");
        if (hooks.quiet) return;
        const message = opened
            ? `jamboree: lost connection to "${jam.name}". Trying to reconnect. Edits you make now will sync once you're back.`
            : `jamboree: couldn't reach the server at ${serverUrl()}`;
        showWarning(message, "Reconnect Now").then((pick) => {
            if (pick) vscode.commands.executeCommand("jamboree.reconnect");
        });
    });

    function shutdown() {
        if (stopped) return;
        stopped = true;
        clearInterval(heartbeat);
        clearTimeout(drawTimer);
        clearTimeout(cursorTimer);
        clearTimeout(movedTimer);
        clearTimeout(rulesTimer);
        hooks.onFiles({});
        if (followed) follow(null);
        for (const timer of saveTimers.values()) clearTimeout(timer);
        for (const timer of renaming.values()) clearTimeout(timer);
        for (const timer of settling.values()) clearTimeout(timer);
        for (const id of [...cacheTimers.keys()]) writeCache(id);
        for (const d of disposables) d.dispose();
        disposables.length = 0;
        flushBaselineNow();
    }

    return {
        undo,
        follow,
        chat(body) {
            if (ws.readyState !== WebSocket.OPEN) return false;
            send({ type: "chat", body });
            return true;
        },
        pathOf(uri) {
            const path = relPath(uri);
            return path && entryAt(path) ? path : null;
        },
        comment(change) {
            if (ws.readyState !== WebSocket.OPEN) return false;
            send({ type: "comment", ...change });
            return true;
        },
        canComment(uri) {
            const path = relPath(uri);
            return !!path && entryAt(path)?.kind === "live";
        },
        uriOf(file) {
            const path = pathOfId.get(file);
            return path && isOurs(path, file) ? jamUri(path) : null;
        },
        anchorAt,
        placeOf,
        dispose() {
            shutdown();
            ws.close();
        },
    };
}

// #endregion

// #region: status bar

function formatDuration(ms: number): string {
    const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
    if (totalMinutes < 1) { return "<1m"; }
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

interface StatusView {
    text: string;
    tooltip: string;
    command: string;
    warning: boolean;
}

interface StatusInput {
    jamName: string | null;
    connection: Connection;
    connectedAt: number | null;
    online: OnlineUser[];
    myId: string | null;
    isViewer: boolean;
    following: string | undefined;
    serverReachable: boolean;
    now: number;
}

function statusView(s: StatusInput): StatusView {
    if (!s.jamName) {
        if (!s.serverReachable) {
            return {
                text: "$(debug-disconnect) Jamboree",
                tooltip: "Can't reach the Jamboree server. Click to try again.",
                command: "jamboree.reconnect",
                warning: true,
            };
        }

        return {
            text: "$(radio-tower) Join a jam",
            tooltip: "Create, join or open a jam",
            command: "jamboree.showMenu",
            warning: false,
        };
    }

    if (s.connection === "connecting") {
        return {
            text: `$(sync~spin) ${s.jamName}`,
            tooltip: `Connecting to "${s.jamName}"…`,
            command: "jamboree.sidebar.focus",
            warning: false,
        };
    }

    if (s.connection === "disconnected") {
        return {
            text: `$(debug-disconnect) ${s.jamName} · offline`,
            tooltip: `Lost connection to "${s.jamName}". Click to reconnect.`,
            command: "jamboree.reconnect",
            warning: true,
        };
    }

    const count = s.online.length;
    const time = s.connectedAt ? formatDuration(s.now - s.connectedAt) : "<1m";
    const names = s.online.map((u) => (u.id === s.myId ? `${u.name} (you)` : u.name));
    return {
        text: `$(radio-tower) ${s.jamName}${s.isViewer ? " (viewer)" : ""} · ${count} online · ${time}${s.following ? ` · following ${s.following}` : ""}`,
        tooltip: `${s.jamName}\nOnline: ${names.join(", ") || "just you"}\nYou've been in this jam for ${time}`,
        command: "jamboree.sidebar.focus",
        warning: false,
    };
}

class JamStatusBar implements vscode.Disposable {
    private item: vscode.StatusBarItem;
    private readonly ticker: NodeJS.Timeout;
    private readonly configListener: vscode.Disposable;

    constructor(private readonly read: () => Omit<StatusInput, "now">) {
        this.item = JamStatusBar.createItem();
        this.refresh();
        this.item.show();

        this.ticker = setInterval(() => this.refresh(), 15_000);
        this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration("jamboree.statusBar")) return;
            this.item.dispose();
            this.item = JamStatusBar.createItem();
            this.refresh();
            this.item.show();
        });
    }

    private static createItem(): vscode.StatusBarItem {
        const config = vscode.workspace.getConfiguration("jamboree.statusBar");
        const side = config.get<string>("alignment") === "right" ? vscode.StatusBarAlignment.Right : vscode.StatusBarAlignment.Left;
        const item = vscode.window.createStatusBarItem("jamboree.status", side, config.get<number>("priority", -100));
        item.name = "Jamboree";
        return item;
    }

    refresh() {
        const view = statusView({ ...this.read(), now: Date.now() });
        this.item.text = view.text;
        this.item.tooltip = view.tooltip;
        this.item.command = view.command;
        this.item.backgroundColor = view.warning ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    }

    dispose() {
        clearInterval(this.ticker);
        this.configListener.dispose();
        this.item.dispose();
    }
}

interface CommentsInput {
    session: SyncSession | null;
    myId?: string;
    isOwner: boolean;
    members: Member[];
    seen?: number;
}

async function pickEmoji(): Promise<string | undefined> {
    const items = Object.entries(emojiWords).map(([emoji, [name, ...words]]) => ({ label: `${emoji} ${name.replaceAll("_", " ")}`, description: words.join(", "), emoji }));
    const pick = await vscode.window.showQuickPick(items, { title: "React with any emoji", placeHolder: "Search, ex: party", matchOnDescription: true });
    return pick?.emoji;
}

function mentionedIn(body: string, members: Member[]): Set<string> {
    const found = new Set<string>();
    const text = body.toLowerCase();
    for (const { index } of text.matchAll(/(?<![\p{L}\p{N}_])@/gu)) {
        const rest = text.slice(index + 1);
        const here = members.filter(({ name }) => rest.startsWith(name.toLowerCase()) && !/^[\p{L}\p{N}_]/u.test(rest.slice(name.length)));
        const longest = Math.max(...here.map(({ name }) => name.length));
        for (const { id, name } of here) if (name.length === longest) found.add(id);
    }
    return found;
}

interface ShownComment extends vscode.Comment { id: number; picture?: string }

class JamComments implements vscode.Disposable {
    private controller: vscode.CommentController | undefined;
    private readyFor: SyncSession | null = null;
    private openNext = false;
    private showingResolved = false;
    private threads = new Map<number, CommentThreadInfo>();
    private comments = new Map<number, CommentInfo>();
    private people = new Map<string, OnlineUser>();
    private readonly shown = new Map<number, { thread: vscode.CommentThread; look: string }>();
    private readonly bubbles = new Map<number, ShownComment>();
    private readonly ranges: vscode.CommentingRangeProvider = {
        provideCommentingRanges: (document) => this.read().session?.canComment(document.uri) ? [new vscode.Range(0, 0, document.lineCount - 1, 0)] : [],
    };

    constructor(private readonly read: () => CommentsInput, private readonly pictureOf: (hash: string) => string | undefined, private readonly markSeen: (id: number) => void) { }

    start() {
        if (!this.controller) {
            this.controller = vscode.comments.createCommentController("jamboree", "Jamboree");
            this.controller.options = { prompt: "Reply...", placeHolder: "Write a comment, @ mentions someone" };
            this.controller.reactionHandler = async (comment, { label, authorHasReacted }) => {
                const emoji = label === MORE_REACTIONS ? await pickEmoji() : label;
                if (emoji) this.send({ action: "react", id: (comment as ShownComment).id, emoji, on: !authorHasReacted });
            };
        }
        this.controller.commentingRangeProvider = this.ranges;
    }

    clear() {
        this.controller?.dispose();
        this.controller = undefined;
        for (const map of [this.threads, this.comments, this.people, this.shown, this.bubbles]) map.clear();
    }

    receive(msg: CommentsMessage) {
        if (msg.history) {
            this.threads.clear();
            this.comments.clear();
        }
        for (const person of msg.people) this.people.set(person.id, person);
        const nowMentioned = msg.comments.filter((comment) => {
            const before = this.comments.get(comment.id);
            return before && !this.mentionsMe(before) && this.mentionsMe(comment);
        });
        for (const thread of msg.threads) this.threads.set(thread.id, thread);
        for (const comment of msg.comments) this.comments.set(comment.id, comment);
        const touched = new Set([...msg.threads.map((thread) => thread.id), ...msg.comments.map((comment) => comment.thread)]);
        const gone = msg.gone === undefined ? undefined : this.comments.get(msg.gone);
        if (gone) {
            touched.add(gone.thread);
            this.comments.delete(gone.id);
            this.bubbles.delete(gone.id);
        }
        this.draw(touched);
        for (const comment of nowMentioned) void this.notify([comment]);
    }

    private mentionsMe(comment: CommentInfo): boolean {
        const { myId, members } = this.read();
        return !!myId && comment.userId !== myId && mentionedIn(comment.body, members).has(myId);
    }

    since(id: number): { comments: number; mentions: number } {
        const fresh = [...this.comments.values()].filter((comment) => comment.id > id && comment.userId !== this.read().myId);
        return { comments: fresh.length, mentions: fresh.filter((comment) => this.mentionsMe(comment)).length };
    }

    async openMentionsSince(id: number) {
        const mentions = [...this.comments.values()].filter((comment) => comment.id > id && this.mentionsMe(comment));
        if (mentions.length > 0) await this.openMentions(mentions);
        else showInfo("jamboree: those comments were deleted");
    }

    private async openMentions(mentions: CommentInfo[]) {
        if (mentions.length === 1) await this.reveal(mentions[0]);
        else await vscode.commands.executeCommand("workbench.action.focusCommentsPanel");
    }

    private notifyNew() {
        const { myId, members, seen } = this.read();
        if (!members.some((member) => member.id === myId)) return;
        const unseen = [...this.comments.values()].filter((comment) => comment.id > (seen ?? 0));
        if (seen !== undefined && unseen.length === 0) return;
        this.markSeen(Math.max(0, ...unseen.map((comment) => comment.id)));
        if (seen !== undefined) void this.notify(unseen.filter((comment) => this.mentionsMe(comment)));
    }

    private async notify(mentions: CommentInfo[]) {
        if (mentions.length === 0) return;
        if (mentions.length > 1) {
            const pick = await showInfo(`jamboree: ${mentions.length} comments mention you`, "Show");
            if (pick) await this.openMentions(mentions);
            return;
        }
        const [comment] = mentions;
        const text = comment.body.replace(/\s+/g, " ");
        const pick = await showInfo(`jamboree: ${this.personOf(comment)?.name ?? "someone"} mentioned you: ${text.length > 120 ? `${text.slice(0, 120)}...` : text}`, "Show");
        if (pick) await this.openMentions(mentions);
    }

    private async reveal(comment: CommentInfo) {
        const find = () => {
            const info = this.threads.get(comment.thread);
            return info && this.comments.has(comment.id) ? this.read().session?.placeOf(info) : undefined;
        };
        let place = find();
        for (let tries = 0; tries < 20 && place === "syncing"; tries++) {
            await sleep(100);
            place = find();
        }
        try {
            if (!place || place === "syncing") throw new Error("no place to go");
            if (this.threads.get(comment.thread)?.resolved) this.showResolved(true);
            const { start } = place.range;
            await vscode.window.showTextDocument(place.uri, { selection: new vscode.Range(start, start) });
            const shown = this.shown.get(comment.thread);
            if (shown) shown.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        } catch {
            showInfo("jamboree: that comment can't be opened right now, it or its file might be gone");
        }
    }

    private personOf(comment: CommentInfo): OnlineUser | undefined {
        return this.read().members.find((member) => member.id === comment.userId) ?? this.people.get(comment.userId);
    }

    completeMention(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
        const typed = /(?<![\p{L}\p{N}_])@[^\s@]*$/u.exec(document.lineAt(position).text.slice(0, position.character));
        const isEditBox = !document.uri.authority && [...this.bubbles.values()].some((bubble) => bubble.mode === vscode.CommentMode.Editing);
        if (!typed || !this.controller || (document.uri.authority !== this.controller.id && !isEditBox)) return [];
        const { myId, members } = this.read();
        return members.filter((member) => member.id !== myId).map((member) => {
            const item = new vscode.CompletionItem({ label: `@${member.name}`, description: member.avatar ?? undefined }, vscode.CompletionItemKind.User);
            item.insertText = `@${member.name} `;
            item.range = new vscode.Range(position.with({ character: typed.index }), position);
            return item;
        });
    }

    codeMoved(files?: Set<string>) {
        if (!files) this.readyFor = this.read().session;
        this.draw(files && new Set([...this.threads.values()].filter((thread) => files.has(thread.file) || thread.path !== null).map((thread) => thread.id)));
    }

    draw(ids: Set<number> = new Set([...this.threads.keys(), ...this.shown.keys()])) {
        const { session } = this.read();
        if (!this.controller || !session || session !== this.readyFor) return;
        const byThread = new Map<number, CommentInfo[]>();
        for (const comment of this.comments.values()) {
            if (!ids.has(comment.thread)) continue;
            const together = byThread.get(comment.thread);
            if (together) together.push(comment);
            else byThread.set(comment.thread, [comment]);
        }
        for (const id of ids) {
            const info = this.threads.get(id);
            const comments = byThread.get(id);
            const place = info && comments && (this.showingResolved || !info.resolved) ? session.placeOf(info) : null;
            if (place === "syncing") continue;
            if (info && place?.movedTo) {
                session.comment({ action: "move", thread: id, was: info.start, ...place.movedTo });
                Object.assign(info, place.movedTo, { path: null });
            }
            if (info && comments && place) this.drawThread(this.controller, info, comments, place);
            else this.hide(id);
        }
        this.notifyNew();
    }

    showResolved(on: boolean) {
        this.showingResolved = on;
        void vscode.commands.executeCommand("setContext", "jamboree.showingResolved", on);
        this.draw();
    }

    private hide(id: number) {
        this.shown.get(id)?.thread.dispose();
        this.shown.delete(id);
    }

    private drawThread(controller: vscode.CommentController, info: CommentThreadInfo, comments: CommentInfo[], place: CommentPlace) {
        const bubbles = comments.map((comment, i) => this.bubble(comment, place.outdated && i === 0 ? info.quote : undefined));
        const look = JSON.stringify([info.resolved, place.outdated, bubbles], (key, value) => key === "iconPath" ? undefined : value);
        let shown = this.shown.get(info.id);
        let open = false;
        if (!shown && this.openNext && comments[0].userId === this.read().myId) {
            open = true;
            this.openNext = false;
        }
        if (shown && shown.thread.uri.toString() !== place.uri.toString()) {
            open = shown.thread.collapsibleState === vscode.CommentThreadCollapsibleState.Expanded;
            this.hide(info.id);
            shown = undefined;
        }
        if (!shown) {
            shown = { thread: controller.createCommentThread(place.uri, place.range, bubbles), look: "" };
            if (open) shown.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
            this.shown.set(info.id, shown);
        }
        const { thread } = shown;
        if (!thread.range?.isEqual(place.range)) thread.range = place.range;
        if (shown.look === look) return;
        shown.look = look;
        thread.comments = bubbles;
        thread.label = place.outdated ? "Outdated, this code is gone" : "";
        const state = info.resolved ? "resolved" : "open";
        if (thread.contextValue === state) return;
        if (info.resolved) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
        thread.contextValue = state;
        thread.state = info.resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    }

    private bubble(comment: CommentInfo, lostCode?: string): ShownComment {
        const { myId, isOwner } = this.read();
        const person = this.personOf(comment);
        const image = person?.picture ? this.pictureOf(person.picture) : undefined;
        const picture = image && person?.picture ? person.picture : undefined;
        const name = [!image && person?.avatar, person?.name ?? "someone"].filter(Boolean).join(" ");
        const mine = comment.userId === myId;
        const contextValue = [mine && "edit", (mine || isOwner) && "delete"].filter(Boolean).join(" ");
        const known = this.bubbles.get(comment.id);
        const bubble: ShownComment = known?.contextValue === contextValue ? known : { id: comment.id, body: comment.body, mode: vscode.CommentMode.Preview, author: { name: "" }, contextValue };
        this.bubbles.set(comment.id, bubble);
        if (bubble.author.name !== name || bubble.picture !== picture) bubble.author = { name, iconPath: image ? vscode.Uri.parse(image) : undefined };
        bubble.picture = picture;
        bubble.timestamp = new Date(comment.at);
        bubble.label = comment.editedAt ? "edited" : undefined;
        bubble.reactions = [...new Set([...QUICK_REACTIONS, ...comment.reactions.map(([emoji]) => emoji), MORE_REACTIONS])].map((label) => {
            const from = comment.reactions.filter(([emoji]) => emoji === label);
            return { label, iconPath: "", count: from.length, authorHasReacted: from.some(([, userId]) => userId === myId) };
        });
        if (bubble.mode === vscode.CommentMode.Preview) {
            bubble.body = lostCode ? new vscode.MarkdownString().appendText(comment.body).appendCodeblock(lostCode) : comment.body;
        }
        return bubble;
    }

    private threadId(thread: vscode.CommentThread): number | undefined {
        return [...this.shown].find(([, shown]) => shown.thread === thread)?.[0];
    }

    private send(change: object, body?: string): boolean {
        if (this.read().session?.comment(change)) return true;
        void this.refused("you're offline, so that didn't go through", body);
        return false;
    }

    async refused(reason: string, body?: string) {
        const pick = await showError(`jamboree: ${reason}`, ...(body ? ["Copy Comment"] : []));
        if (pick && body) await vscode.env.clipboard.writeText(body);
    }

    post({ thread, text }: vscode.CommentReply) {
        const id = this.threadId(thread);
        if (id !== undefined) {
            this.send({ action: "add", thread: id, body: text }, text);
            return;
        }
        const { session } = this.read();
        const anchor = thread.range && session?.anchorAt(thread.uri, thread.range);
        if (session && !anchor) {
            void this.refused("that file isn't syncing live, so it can't have comments", text);
            return;
        }
        if (!this.send({ action: "add", ...anchor, body: text }, text)) return;
        this.openNext = true;
        thread.dispose();
    }

    resolve(thread: vscode.CommentThread, resolved: boolean) {
        const id = this.threadId(thread);
        if (id !== undefined) this.send({ action: "resolve", thread: id, resolved });
    }

    setEditing(comment: ShownComment, editing: boolean) {
        const info = this.comments.get(comment.id);
        if (!info) return;
        comment.mode = editing ? vscode.CommentMode.Editing : vscode.CommentMode.Preview;
        comment.body = info.body;
        this.draw(new Set([info.thread]));
    }

    saveEdit(comment: ShownComment) {
        const body = String(comment.body);
        if (this.send({ action: "edit", id: comment.id, body }, body)) this.setEditing(comment, false);
    }

    async remove(comment: ShownComment) {
        const pick = await showWarning("Delete this comment?", { modal: true }, "Delete");
        if (pick) this.send({ action: "delete", id: comment.id });
    }

    dispose() {
        this.clear();
    }
}

interface ProfileInput {
    name: string;
    color: string;
    avatar: string | null;
    picture?: string | null;
}

interface SidebarState {
    me: { id: string; name: string; color: string; avatar: string | null; picture: string | null; github: string | null } | null;
    serverReachable: boolean;
    serverUrl: string;
    folderName: string | null;
    jam: JamBinding | null;
    myRole: string | undefined;
    connection: Connection;
    connectedAt: number | null;
    online: OnlineUser[];
    members: Member[];
    files: Record<string, string>;
    following: string | null;
    missed: (Missed & { away: string }) | null;
    myJams: MyJam[] | null;
    pictures: Record<string, string>;
    colors: string[];
    emojis: string[];
}

interface SidebarActions {
    createJam(where?: "here" | "other"): Promise<void>;
    joinJam(code: string): Promise<{ ok: boolean; error: string | null }>;
    leaveJam(): Promise<void>;
    follow(userId: string | null): void;
    sendChat(body: string): void;
    viewingChat(open: boolean): void;
    readChat(): void;
    openCodeRef(path: string, from: number, to: number): Promise<void>;
    hideMissed(): void;
    openMissed(file: string): Promise<void>;
    openMentions(): Promise<void>;
    manageMembers(userId?: string): Promise<void>;
    renameJam(): Promise<void>;
    deleteJam(): Promise<void>;
    toggleLock(): Promise<void>;
    chooseDefaultRole(): Promise<void>;
    newInviteCode(): Promise<void>;
    copyInviteCode(): Promise<void>;
    copyInviteLink(): Promise<void>;
    openJam(jamId: string): Promise<void>;
    saveProfile(profile: ProfileInput): Promise<string | null>;
    reconnect(): Promise<void>;
    refreshJams(): Promise<void>;
    openFolder(): Promise<void>;
    openSettings(): Promise<void>;
    signInWithGitHub(): Promise<void>;
    signOut(): Promise<void>;
}

type Incoming =
    | { type: "ready" }
    | { type: "createJam"; where?: "here" | "other" }
    | { type: "joinJam"; code: string }
    | { type: "leaveJam" }
    | { type: "follow"; userId: string | null }
    | { type: "sendChat"; body: string }
    | { type: "viewingChat"; open: boolean }
    | { type: "openCodeRef"; path: string; from: number; to: number }
    | { type: "hideMissed" }
    | { type: "openMissed"; file: string }
    | { type: "openMentions" }
    | { type: "manageMembers"; userId?: string }
    | { type: "renameJam" }
    | { type: "deleteJam" }
    | { type: "toggleLock" }
    | { type: "chooseDefaultRole" }
    | { type: "newInviteCode" }
    | { type: "copyInviteCode" }
    | { type: "copyInviteLink" }
    | { type: "openJam"; jamId: string }
    | ({ type: "saveProfile" } & ProfileInput)
    | { type: "reconnect" }
    | { type: "refreshJams" }
    | { type: "openFolder" }
    | { type: "openSettings" }
    | { type: "signInWithGitHub" }
    | { type: "signOut" };

class SidebarProvider implements vscode.WebviewViewProvider {
    static readonly viewId = "jamboree.sidebar";
    private view: vscode.WebviewView | undefined;
    private pendingEditProfile = false;
    private pendingText = "";
    private pendingJamTab = false;
    private ready = false;

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly getState: () => SidebarState,
        private readonly getChat: () => { messages: ChatMessage[]; people: Record<string, OnlineUser>; unread: number },
        private readonly actions: SidebarActions,
    ) { }

    resolveWebviewView(view: vscode.WebviewView) {
        this.view = view;
        this.ready = false;
        const media = vscode.Uri.joinPath(this.extensionUri, "media");
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        view.webview.html = this.html(view.webview, media);

        view.webview.onDidReceiveMessage((msg: Incoming) => this.handle(msg));
        view.onDidChangeVisibility(() => {
            if (!view.visible) {
                this.ready = false;
                return;
            }
            void this.actions.refreshJams();
            this.actions.readChat();
        });
        view.onDidDispose(() => { this.view = undefined; });
    }

    update() {
        void this.view?.webview.postMessage({ type: "state", state: this.getState() });
    }

    showFiles(files: Record<string, string>) {
        void this.view?.webview.postMessage({ type: "files", files });
    }

    showChat() {
        void this.view?.webview.postMessage({ type: "chat", chat: this.getChat() });
    }

    chatRefused(body: string, error: string) {
        void this.view?.webview.postMessage({ type: "chatRefused", body, error });
    }

    get visible(): boolean {
        return this.view?.visible ?? false;
    }

    async revealProfileEditor() {
        this.pendingEditProfile = true;
        await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
        this.flushEditProfile();
    }

    private flushEditProfile() {
        if (this.pendingEditProfile && this.view) {
            this.pendingEditProfile = false;
            void this.view.webview.postMessage({ type: "editProfile" });
        }
    }

    async revealJamTab() {
        this.pendingJamTab = true;
        await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
        this.flushJamTab();
    }

    private flushJamTab() {
        if (!this.pendingJamTab || !this.ready) return;
        this.pendingJamTab = false;
        void this.view?.webview.postMessage({ type: "showJamTab" });
    }

    async addToMessage(text: string) {
        this.pendingText = text;
        await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
        this.flushText();
    }

    private flushText() {
        if (!this.pendingText || !this.ready) return;
        void this.view?.webview.postMessage({ type: "addToMessage", text: this.pendingText });
        this.pendingText = "";
    }

    private async handle(msg: Incoming) {
        const post = (m: unknown) => this.view?.webview.postMessage(m);
        switch (msg.type) {
            case "ready":
                this.showChat();
                this.update();
                this.flushEditProfile();
                this.ready = true;
                this.flushText();
                this.flushJamTab();
                void this.actions.refreshJams();
                return;
            case "createJam": return this.actions.createJam(msg.where);
            case "joinJam": {
                const result = await this.actions.joinJam(msg.code).catch((err) => ({ ok: false, error: `Couldn't join (${err}).` }));
                post({ type: "joinResult", ...result });
                return;
            }
            case "leaveJam": return this.actions.leaveJam();
            case "follow": return this.actions.follow(msg.userId);
            case "sendChat": return this.actions.sendChat(msg.body);
            case "viewingChat": return this.actions.viewingChat(msg.open);
            case "openCodeRef": return this.actions.openCodeRef(msg.path, msg.from, msg.to);
            case "hideMissed": return this.actions.hideMissed();
            case "openMissed": return this.actions.openMissed(msg.file);
            case "openMentions": return this.actions.openMentions();
            case "manageMembers": return this.actions.manageMembers(msg.userId);
            case "renameJam": return this.actions.renameJam();
            case "deleteJam": return this.actions.deleteJam();
            case "toggleLock": return this.actions.toggleLock();
            case "chooseDefaultRole": return this.actions.chooseDefaultRole();
            case "newInviteCode": return this.actions.newInviteCode();
            case "copyInviteCode": return this.actions.copyInviteCode();
            case "copyInviteLink": return this.actions.copyInviteLink();
            case "openJam": return this.actions.openJam(msg.jamId);
            case "saveProfile": {
                const error = await this.actions.saveProfile({ name: msg.name, color: msg.color, avatar: msg.avatar, picture: msg.picture });
                post({ type: "profileResult", error });
                return;
            }
            case "reconnect": return this.actions.reconnect();
            case "refreshJams": return this.actions.refreshJams();
            case "openFolder": return this.actions.openFolder();
            case "openSettings": return this.actions.openSettings();
            case "signInWithGitHub": return this.actions.signInWithGitHub();
            case "signOut": return this.actions.signOut();
        }
    }

    private html(webview: vscode.Webview, media: vscode.Uri): string {
        const nonce = randomBytes(16).toString("base64");
        const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.css"));
        const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "sidebar.js"));
        return `
            <!DOCTYPE html>

            <html lang="en">
                <head>
                    <meta charset="UTF-8">
                    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data: https://github.com https://avatars.githubusercontent.com; script-src 'nonce-${nonce}';">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <link rel="stylesheet" href="${css}">
                    <title>Jamboree</title>
                </head>
                    <body>
                    <main id="app" aria-live="polite"></main>
                    <section id="chat">
                        <div id="chat-list" role="log" aria-label="Chat" tabindex="0"></div>
                        <p id="chat-error" class="error small" role="alert"></p>
                        <form id="chat-form" novalidate>
                            <textarea id="chat-input" class="input" rows="1" maxlength="2000" aria-label="Message"></textarea>
                            <button id="chat-send" class="btn" type="submit">Send</button>
                        </form>
                    </section>
                    <script nonce="${nonce}" src="${js}"></script>
                </body>
            </html>
        `;
    }
}

// #endregion

// #region: activate

export function activate(context: vscode.ExtensionContext) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    let session: SyncSession | null = null;
    let current: JamBinding | null = null;

    let identity: Identity | null = null;
    let serverReachable = true;
    let connection: Connection = "connecting";
    let connectedAt: number | null = null;
    let online: OnlineUser[] = [];
    let members: Member[] = [];
    let files: Record<string, string> = {};
    let following: string | null = null;
    let chat: ChatMessage[] = [];
    let chatPeople: Record<string, OnlineUser> = {};
    let chatOpen = false;
    let missedOpen = false;
    let badgeCount = 0;
    const badge = vscode.window.createTreeView("jamboree.badge", { treeDataProvider: { getChildren: () => [], getTreeItem: (item: vscode.TreeItem) => item } });
    const filesChanged = new vscode.EventEmitter<undefined>();
    let leaving = false;
    let myJams: MyJam[] | null = null;
    let pendingAnnounce: "joined" | "created" | null = null;

    const pictureCache = new Map<string, string>();
    const pictureFailedAt = new Map<string, number>();
    const pictureLoading = new Set<string>();

    function picturesFor(hashes: (string | null | undefined)[]): Record<string, string> {
        const out: Record<string, string> = {};
        for (const hash of hashes) {
            if (!hash) continue;
            const cached = pictureCache.get(hash);
            if (cached) out[hash] = cached;
            else void loadPicture(hash);
        }
        return out;
    }

    async function loadPicture(hash: string) {
        if (!/^[0-9a-f]{64}$/.test(hash) || pictureLoading.has(hash)) return;
        if (Date.now() - (pictureFailedAt.get(hash) ?? 0) < 60_000) return;
        pictureLoading.add(hash);
        try {
            const res = await fetch(`${serverUrl()}/pictures/${hash}`, { signal: AbortSignal.timeout(10_000) });
            const type = res.headers.get("content-type") ?? "";
            if (!res.ok || !/^image\/(png|jpeg|webp|gif)$/.test(type)) throw new Error(`server said ${res.status}`);
            const bytes = Buffer.from(await res.arrayBuffer());
            if (bytes.length > 512 * 1024) throw new Error("picture too big");
            if (pictureCache.size >= 200) pictureCache.delete(pictureCache.keys().next().value!);
            pictureCache.set(hash, `data:${type};base64,${bytes.toString("base64")}`);
            pictureFailedAt.delete(hash);
            changed();
        } catch {
            pictureFailedAt.set(hash, Date.now());
        } finally {
            pictureLoading.delete(hash);
        }
    }

    function myRole(): string | undefined {
        return current ? members.find((m) => m.id === identity?.userId)?.role : undefined;
    }

    function isOwner(): boolean {
        return myRole() === "owner";
    }

    function savedMissed(): Missed | undefined {
        return current ? context.globalState.get<Record<string, Missed>>(MISSED_KEY, {})[current.jamId] : undefined;
    }

    async function showMissed() {
        if (!savedMissed()) {
            showInfo("jamboree: nothing to show yet. When you're gone for 10 minutes or more and friends change files, you'll see it here.");
            return;
        }
        missedOpen = true;
        changed();
        await sidebar.revealJamTab();
    }

    async function readOldText(uri: vscode.Uri): Promise<string> {
        const query = new URLSearchParams(uri.query);
        const file = query.get("file") ?? "";
        const seq = Number(query.get("seq"));
        if (!FILE_ID.test(file) || !Number.isSafeInteger(seq)) throw new Error("that isn't an old version of a file");
        const res = await api("GET", `/jams/${encodeURIComponent(query.get("jam") ?? "")}/files/${file}/replay?seq=${seq}`);
        if (!res.ok) throw new Error(await refusal(res));
        return (await res.json() as { text: string }).text;
    }

    async function openMissed(file: string) {
        const missed = savedMissed();
        const changes = missed?.changes.flatMap((person) => person.files).filter((change) => change.file === file) ?? [];
        if (!current || !missed || changes.length === 0) return;
        const { path, was, replaced } = changes[0];
        if (!session) {
            showInfo("jamboree: you're offline, so you can't see what changed right now");
            return;
        }
        const now = session.uriOf(file);
        const isDeleted = changes[0].state === "deleted";
        if (!now && !isDeleted) {
            showInfo(`jamboree: ${path} isn't in this jam anymore`);
            return;
        }
        try {
            if (now && (changes.some((change) => change.state === "created") || !session.canComment(now))) {
                await vscode.commands.executeCommand("vscode.open", now);
                return;
            }
            const query = new URLSearchParams({ jam: current.jamId, file: replaced ?? file, seq: String(missed.left.seq) });
            const old = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: OLD_SCHEME, path: `/${was ?? path}`, query: query.toString() }));
            if (now) await vscode.commands.executeCommand("vscode.diff", old.uri, now, `${path.split("/").pop()} (before you left ↔ now)`);
            else if (old.getText()) await vscode.window.showTextDocument(old);
            else showInfo(`jamboree: there's no old text to show for ${path}`);
        } catch {
            showError(`jamboree: couldn't open ${path}`);
        }
    }

    function sidebarState(): SidebarState {
        const missed = missedOpen ? savedMissed() : undefined;
        return {
            me: identity ? { id: identity.userId, name: identity.name, color: identity.color, avatar: identity.avatar, picture: identity.picture, github: identity.github } : null,
            serverReachable,
            serverUrl: serverUrl(),
            folderName: folder?.name ?? null,
            jam: current,
            myRole: myRole(),
            connection,
            connectedAt,
            online,
            members,
            files,
            following,
            missed: missed ? { ...missed, away: awayTime(missed.backAt - missed.left.at) } : null,
            myJams,
            pictures: picturesFor([identity?.picture, ...[...members, ...Object.values(chatPeople), ...missed?.people ?? []].map((u) => u.picture)]),
            colors: COLORS,
            emojis: EMOJIS,
        }
    }

    const sidebar = new SidebarProvider(context.extensionUri, sidebarState, () => ({ messages: chat, people: chatPeople, unread: unreadCount() }), {
        createJam: (where) => createJam(where),
        joinJam: (code) => joinByCode(code),
        leaveJam: () => leaveJam(),
        follow: (userId) => session?.follow(userId),
        sendChat: (body) => {
            if (!session?.chat(body)) sidebar.chatRefused(body, "you're offline, so that didn't send");
        },
        viewingChat: (open) => {
            chatOpen = open;
            readChat();
        },
        readChat: () => readChat(),
        openCodeRef: (path, from, to) => openCodeRef(path, from, to),
        hideMissed: () => {
            missedOpen = false;
            changed();
        },
        openMissed: (file) => openMissed(file),
        openMentions: async () => {
            const missed = savedMissed();
            if (missed) await comments.openMentionsSince(missed.left.lastComment ?? Infinity);
        },
        manageMembers: (userId) => manageMembers(userId),
        renameJam: () => renameJam(),
        deleteJam: () => deleteJam(),
        toggleLock: () => toggleLock(),
        chooseDefaultRole: () => chooseDefaultRole(),
        newInviteCode: () => newInviteCode(),
        copyInviteCode: () => copyInviteCode(),
        copyInviteLink: () => copyInviteLink(),
        openJam: (jamId) => openJam(jamId),
        saveProfile: (profile) => saveProfile(profile),
        reconnect: () => reconnect(),
        refreshJams: () => refreshJams(),
        openFolder: async () => { await vscode.commands.executeCommand("vscode.openFolder"); },
        openSettings: async () => { await vscode.commands.executeCommand("workbench.action.openSettings", "jamboree"); },
        signInWithGitHub: () => signInWithGitHub(),
        signOut: () => signOut(),
    });

    const statusBar = new JamStatusBar(() => ({
        jamName: current?.name ?? null,
        connection,
        connectedAt,
        online,
        myId: identity?.userId ?? null,
        isViewer: myRole() === "viewer",
        following: members.find((m) => m.id === following)?.name,
        serverReachable,
    }));

    const comments = new JamComments(
        () => ({ session, myId: identity?.userId, isOwner: isOwner(), members, seen: current ? commentsSeen()[current.jamId] : undefined }),
        (hash) => picturesFor([hash])[hash],
        (id) => { if (current) void context.globalState.update(COMMENTS_SEEN_KEY, { ...commentsSeen(), [current.jamId]: id }); },
    );

    function commentsSeen(): Record<string, number> {
        return context.globalState.get<Record<string, number>>(COMMENTS_SEEN_KEY, {});
    }

    function readUpTo(): number | undefined {
        return current ? context.globalState.get<Record<string, number>>(CHAT_READ_KEY, {})[current.jamId] : undefined;
    }

    function unreadCount(): number {
        const read = readUpTo();
        if (read === undefined) return 0;
        return chat.filter((message) => !message.system && message.id > read && message.userId !== identity?.userId).length;
    }

    function markRead(id: number) {
        if (!current) return;
        const all = context.globalState.get<Record<string, number>>(CHAT_READ_KEY, {});
        void context.globalState.update(CHAT_READ_KEY, { ...all, [current.jamId]: id });
    }

    function readChat() {
        const newest = chat.at(-1)?.id ?? 0;
        if (chatOpen && sidebar.visible && vscode.window.state.focused && newest > (readUpTo() ?? 0)) markRead(newest);
        sidebar.showChat();
        showBadge();
    }

    function showBadge() {
        const count = unreadCount();
        if (count === badgeCount) return;
        badgeCount = count;
        badge.badge = count ? { value: count, tooltip: `${count} unread message${count === 1 ? "" : "s"}` } : undefined;
    }

    async function openCodeRef(path: string, from: number, to: number) {
        if (!folder) return;
        if (!session) {
            showInfo("jamboree: you're offline, so that link can't open right now");
            return;
        }
        const uri = isSafePath(path) && !isAlwaysLocal(path) ? vscode.Uri.joinPath(folder.uri, path) : null;
        if (!uri || !session.pathOf(uri) || !await pathExists(uri)) {
            showInfo(`jamboree: ${path} isn't in this jam anymore`);
            return;
        }
        try {
            const document = await vscode.workspace.openTextDocument(uri);
            const selection = document.validateRange(new vscode.Range(Math.max(0, from - 1), 0, Math.max(0, to - 1), Number.MAX_SAFE_INTEGER));
            await vscode.window.showTextDocument(document, { selection });
        } catch {
            showError(`jamboree: couldn't open ${path}`);
        }
    }

    async function sendToChat() {
        const editor = vscode.window.activeTextEditor;
        if (!session) {
            showInfo("jamboree: you're offline, so you can't chat right now");
            return;
        }
        const path = editor ? session.pathOf(editor.document.uri) : null;
        if (!editor || !path) {
            showInfo("jamboree: that file isn't in this jam, so your friends couldn't open it");
            return;
        }
        const { start, end } = editor.selection;
        const first = start.line + 1;
        const last = end.line > start.line && end.character === 0 ? end.line : end.line + 1;
        await sidebar.addToMessage(`\`${path}:${first}${last > first ? `-${last}` : ""}\``);
    }

    async function addComment() {
        const editor = vscode.window.activeTextEditor;
        if (!session) {
            showInfo("jamboree: you're offline, so you can't comment right now");
            return;
        }
        if (!editor || !session.canComment(editor.document.uri)) {
            showInfo("jamboree: you can only comment on files that sync live in this jam");
            return;
        }
        await vscode.commands.executeCommand("workbench.action.addComment");
    }

    function whoIsIn(uri: vscode.Uri): vscode.FileDecoration | undefined {
        if (!folder) return;
        const here = members.filter((m) => files[m.id] && vscode.Uri.joinPath(folder.uri, files[m.id]).toString() === uri.toString());
        if (here.length === 0) return;
        const color = COLORS.indexOf(here[0].color.toLowerCase());
        return {
            badge: here.length === 1 ? "●" : "●●",
            color: here.length === 1 && color !== -1 ? new vscode.ThemeColor(`jamboree.person${color + 1}`) : undefined,
            tooltip: `${here.map((m) => m.name).join(", ")} ${here.length === 1 ? "is" : "are"} here`,
        };
    }

    function changed() {
        sidebar.update();
        statusBar.refresh();
        showBadge();
        if (current) comments.draw();
        else comments.clear();
        void vscode.commands.executeCommand("setContext", "jamboree.inJam", current !== null);
        void vscode.commands.executeCommand("setContext", "jamboree.isOwner", isOwner());
        void vscode.commands.executeCommand("setContext", "jamboree.locked", !!current?.locked);
        void vscode.commands.executeCommand("setContext", "jamboree.githubLinked", !!identity?.github);
    }

    let identityPromise: Promise<Identity> | null = null;
    function getIdentity(): Promise<Identity> {
        if (!identityPromise) {
            identityPromise = ensureIdentity(context).then(
                (me) => {
                    identity = me;
                    serverReachable = true;
                    changed();
                    void refreshJams();
                    return me;
                },
                (err) => {
                    identityPromise = null;
                    serverReachable = false;
                    changed();
                    throw err;
                }
            );
        }

        return identityPromise;
    }

    async function api(method: string, path: string, body?: unknown): Promise<Response> {
        const me = await getIdentity();
        return fetch(`${serverUrl()}${path}`, {
            method,
            headers: { authorization: `Bearer ${me.token}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    }

    async function refusal(res: Response): Promise<string> {
        const body = await res.json().catch(() => ({})) as { error?: string };
        return body.error ? body.error.charAt(0).toUpperCase() + body.error.slice(1) + "." : `The server refused (${res.status}).`;
    }

    function getBindings(): Record<string, JamBinding> {
        return context.globalState.get<Record<string, JamBinding>>(BINDINGS_KEY, {});
    }

    async function setBinding(folderPath: string, binding: JamBinding | null) {
        const all = { ...getBindings() };
        if (binding && all[pathKey(folderPath)]?.jamId !== binding.jamId) await setBaseline(context, binding.jamId, {});
        if (binding) all[pathKey(folderPath)] = binding;
        else delete all[pathKey(folderPath)];
        return context.globalState.update(BINDINGS_KEY, all);
    }

    function boundFolderFor(jamId: string): string | null {
        return Object.entries(getBindings()).find(([, b]) => b.jamId === jamId)?.[0] ?? null;
    }

    async function folderExists(path: string): Promise<boolean> {
        try {
            return (await vscode.workspace.fs.stat(vscode.Uri.file(path))).type === vscode.FileType.Directory;
        } catch {
            return false;
        }
    }

    async function confirmFolderShare(uri: vscode.Uri, label: string, jamName: string): Promise<boolean> {
        const entries = await vscode.workspace.fs.readDirectory(uri);
        if (!entries.some(([name]) => !name.startsWith("."))) return true;
        const ok = await showWarning(
            `"${label}" already has files in it. They'll be shared with everyone in "${jamName}". Join anyway?`,
            { modal: true },
            "Join Anyway",
        );
        return ok === "Join Anyway";
    }

    let retryTimer: NodeJS.Timeout | undefined;
    let retries = 0;
    function retrySoon(binding: JamBinding) {
        clearTimeout(retryTimer);
        const delay = Math.min(30_000, 1000 * 2 ** retries++);
        retryTimer = setTimeout(() => {
            if (current === binding && connection === "disconnected") void reconnect(true);
        }, delay);
    }

    async function begin(f: vscode.WorkspaceFolder, binding: JamBinding, quiet = false) {
        session?.dispose();
        session = null;
        clearTimeout(retryTimer);
        if (current?.jamId !== binding.jamId) {
            chat = [];
            chatPeople = {};
            missedOpen = false;
            sidebar.showChat();
            comments.clear();
        }
        current = binding;
        connection = "connecting";
        connectedAt = null;
        online = [];
        members = [];
        await setBinding(f.uri.fsPath, binding);
        changed();

        try {
            if (await pauseSaveActions(context, f)) {
                showInfo("jamboree: format on save is off while you're in this jam, so it can't rewrite what friends are typing. It comes back when you leave.");
            }
        } catch { }

        let me: Identity;

        try {
            me = await getIdentity();
        } catch {
            if (current !== binding) return;
            connection = "disconnected";
            changed();
            retrySoon(binding);
            return;
        }
        if (current !== binding) return;

        session = startSync(f, binding, context, me.token, {
            quiet,
            onUnauthorized: () => {
                if (current !== binding) return;
                identityPromise = null;
                session = null;
                connection = "disconnected";
                online = [];
                changed();
                retrySoon(binding);
            },
            onJamGone: (reason, deletedBy) => {
                session?.dispose();
                session = null;
                if (leaving) {
                    connection = "disconnected";
                    return;
                }
                current = null;
                online = [];
                void setBinding(f.uri.fsPath, null);
                void restoreSettings(context, f);
                changed();
                void refreshJams();
                showError(reason === "deleted"
                    ? `jamboree: ${deletedBy ? `${deletedBy} deleted "${binding.name}"` : `"${binding.name}" no longer exists on the server`}, so it isn't syncing anymore. Your copy is still at ${displayPath(f.uri)}.`
                    : reason === "banned"
                    ? `jamboree: you've been banned from "${binding.name}", so you've been disconnected. Your files are untouched.`
                    : `jamboree: you're not a member of "${binding.name}" anymore, so you've been disconnected. Your files are untouched. Ask for a new invite to rejoin.`);
            },
            onOutdated: () => {
                if (current !== binding) return;
                session = null;
                connection = "disconnected";
                online = [];
                changed();
                showError("jamboree: the server needs a newer version of Jamboree. Update the extension, then reconnect.");
            },
            onRoleChanged: (role) => {
                if (current !== binding) return;
                session = null;
                showInfo(role === "viewer"
                    ? `jamboree: you're a viewer in "${binding.name}" now, so files here are read-only.`
                    : `jamboree: you ${role === "owner" ? "own" : "can edit files in"} "${binding.name}" now. Your own files in this folder get shared too.`);
                void begin(f, binding, true);
            },
            onConnection: (state) => {
                if (current !== binding) return;
                connection = state;
                if (state === "connected") retries = 0;
                if (state === "connected" && connectedAt === null) connectedAt = Date.now();
                if (state === "connected" && pendingAnnounce) {
                    const action = pendingAnnounce;
                    pendingAnnounce = null;
                    void vscode.commands.executeCommand("workbench.view.explorer");
                    announce(binding, action);
                }
                if (state === "disconnected") {
                    online = [];
                    session = null;
                    retrySoon(binding);
                }
                changed();
                comments.start();
            },
            onPresence: (users, everyone, jam) => {
                if (current !== binding) return;
                if (jam && (Object.keys(jam) as (keyof typeof jam)[]).some((key) => jam[key] !== binding[key])) {
                    Object.assign(binding, jam);
                    void setBinding(f.uri.fsPath, binding);
                }
                const oldRole = myRole();
                online = users;
                members = everyone;
                chatPeople = { ...chatPeople, ...Object.fromEntries(everyone.map((person) => [person.id, person])) };
                sidebar.showChat();
                filesChanged.fire(undefined);
                if (oldRole && oldRole !== "owner" && isOwner()) showInfo(`jamboree: you own "${binding.name}" now`);
                changed();
            },
            onFiles: (now) => {
                if (current !== binding) return;
                files = now;
                sidebar.showFiles(files);
                filesChanged.fire(undefined);
            },
            onFollowing: (userId) => {
                if (current !== binding) return;
                following = userId;
                changed();
            },
            onChat: (messages, people, isHistory) => {
                if (current !== binding) return;
                chat = (isHistory ? messages : [...chat, ...messages]).slice(-MAX_CHAT_MESSAGES);
                chatPeople = { ...(isHistory ? {} : chatPeople), ...Object.fromEntries(people.map((person) => [person.id, person])) };
                picturesFor(people.map((person) => person.picture));
                if (isHistory && readUpTo() === undefined) markRead(chat.at(-1)?.id ?? 0);
                readChat();
            },
            onChatRefused: (body, reason) => sidebar.chatRefused(body, reason),
            onComments: (msg) => { if (current === binding) comments.receive(msg); },
            onCommentRefused: (reason, body) => void comments.refused(reason, body),
            onCodeMoved: (files) => { if (current === binding) comments.codeMoved(files); },
            onTreeChanged: () => { if (current === binding && connection === "connected") comments.start(); },
            onMissed: (missed) => {
                if (current !== binding) return;
                const changes = missed.changes.filter((person) => person.id !== me.userId);
                if (changes.length === 0) return;
                const all = context.globalState.get<Record<string, Missed>>(MISSED_KEY, {});
                const { lastChat, lastComment } = missed.left;
                const messages = chat.filter((message) => !message.system && message.userId !== me.userId && message.id > (lastChat ?? Infinity)).length;
                void context.globalState.update(MISSED_KEY, { ...all, [binding.jamId]: { ...missed, changes, messages, ...comments.since(lastComment ?? Infinity) } });
                missedOpen = true;
                changed();
                if (sidebar.visible && !chatOpen) return;
                const names = changes.map(({ id }) => missed.people.find((person) => person.id === id)?.name ?? "someone");
                const who = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
                const count = new Set(changes.flatMap((person) => person.files.map((file) => file.file))).size;
                void showInfo(`jamboree: while you were gone (${awayTime(missed.backAt - missed.left.at)}), ${new Intl.ListFormat("en").format(who)} changed ${plural(count, "file")}`, "Show").then((pick) => {
                    if (pick) void showMissed();
                });
            },
        });
    }

    async function reconnect(quiet = false) {
        if (!identity) {
            try {
                await getIdentity();
            } catch {
                if (!quiet) showError(`jamboree: still can't reach the server at ${serverUrl()}`);
                if (current) retrySoon(current);
                return;
            }
        }
        if (current && folder && connection === "disconnected") {
            session?.dispose();
            session = null;
            await begin(folder, current, quiet);
        }
        void refreshJams();
    }

    async function refreshJams() {
        if (!identity) return;
        try {
            const res = await api("GET", "/jams");
            if (!res.ok) return;
            myJams = await res.json() as MyJam[];
            changed();
        } catch { }
    }

    type FolderChoice = { uri: vscode.Uri; isNew: boolean };

    async function chooseJamFolder(jamName: string, mode: "create" | "join", offerHere = true): Promise<FolderChoice | undefined> {
        type Item = vscode.QuickPickItem & { choose: () => Promise<FolderChoice | undefined> };
        const fresh = await defaultJamFolder(jamName);
        const newItem: Item = {
            label: `$(new-folder) ${displayPath(fresh)}`,
            description: mode === "join" ? "new folder" : "new empty folder",
            choose: async () => ({ uri: fresh, isNew: true }),
        };
        const here = folder && !current && offerHere ? folder : null;
        const hereItem: Item | null = here ? {
            label: "$(folder) This folder",
            description: displayPath(here.uri),
            choose: async () => ({ uri: here.uri, isNew: false }),
        } : null;
        const otherItem: Item = {
            label: "$(folder-opened) Choose a different folder…",
            choose: async () => {
                const picked = await vscode.window.showOpenDialog({
                    canSelectFiles: false,
                    canSelectFolders: true,
                    canSelectMany: false,
                    openLabel: mode === "join" ? "Sync jam here" : "Share this folder",
                    title: mode === "join" ? `Choose a folder for "${jamName}"` : `Choose a folder to share as "${jamName}"`,
                });
                return picked?.[0] ? { uri: picked[0], isNew: false } : undefined;
            },
        };
        const items = (mode === "join" ? [newItem, hereItem, otherItem] : [hereItem, otherItem, newItem])
            .filter((i): i is Item => i !== null);
        const pick = await vscode.window.showQuickPick(items, {
            title: mode === "join" ? `Where should "${jamName}" go?` : `Which folder should "${jamName}" share?`,
        });
        return pick?.choose();
    }

    function announce(binding: JamBinding, action: "joined" | "created") {
        if (action === "created") {
            showInfo(`jamboree: created "${binding.name}". Invite code: ${binding.inviteCode}`, "Copy Link", "Copy Code")
                .then((pick) => {
                    if (pick === "Copy Link") vscode.env.clipboard.writeText(inviteLink(binding.inviteCode));
                    if (pick === "Copy Code") vscode.env.clipboard.writeText(binding.inviteCode);
                });
        } else {
            showInfo(`jamboree: joined "${binding.name}"`);
        }
    }

    async function switchToJam(target: FolderChoice, binding: JamBinding, action: "joined" | "created") {
        if (folder && pathKey(target.uri.fsPath) === pathKey(folder.uri.fsPath)) {
            await begin(folder, binding);
            announce(binding, action);
            return;
        }
        if (target.isNew) await vscode.workspace.fs.createDirectory(target.uri);
        await setBinding(target.uri.fsPath, binding);
        await context.globalState.update(PENDING_KEY, { folder: pathKey(target.uri.fsPath), action, at: Date.now() });
        await vscode.commands.executeCommand("vscode.openFolder", target.uri, { forceNewWindow: false });
    }

    async function createJam(where?: "here" | "other") {
        if (current) {
            showError(`jamboree: you're already in "${current.name}". Leave it first.`);
            return;
        }
        const name = (await vscode.window.showInputBox({ prompt: "Name your jam", value: folder?.name ?? "", placeHolder: "my-jam" }))?.trim();
        if (!name) return;

        const target = where === "here" && folder
            ? { uri: folder.uri, isNew: false }
            : await chooseJamFolder(name, "create", where !== "other");
        if (!target) return;

        if (!target.isNew) {
            const ok = await showWarning(
                `Everything in "${folderLabel(target.uri)}" (except node_modules, .git, .vscode, .env files and anything in .gitignore) will be shared with anyone who joins this jam.`,
                { modal: true },
                "Create Jam",
            );
            if (ok !== "Create Jam") return;
        }

        try {
            const res = await api("POST", "/jams", { name });
            if (!res.ok) {
                const body = await res.json().catch(() => ({})) as { error?: string };
                showError(`jamboree: couldn't create the jam (${body.error ?? `server said ${res.status}`})`);
                return;
            }
            const jam = await res.json() as { jamId: string; name: string; inviteCode: string };
            void refreshJams();
            await switchToJam(target, { jamId: jam.jamId, name: jam.name, inviteCode: jam.inviteCode }, "created");
        } catch (err) {
            showError(`jamboree: couldn't create the jam (${err})`);
        }
    }

    async function joinByCode(rawCode: string, switching = false): Promise<{ ok: boolean; error: string | null }> {
        const parts = /([a-z0-9]{4})-?([a-z0-9]{4})[/?#]*$/.exec(rawCode.trim().toLowerCase());
        const code = parts ? `${parts[1]}-${parts[2]}` : rawCode.trim();
        if (current && !switching) return { ok: false, error: `You're already in "${current.name}". Leave it first.` };

        let res: Response;
        try {
            res = await api("POST", "/jams/join", { code });
        } catch {
            return { ok: false, error: `Couldn't reach the server at ${serverUrl()}.` };
        }
        if (res.status === 404) return { ok: false, error: "No jam has that invite code. Check it and try again." };
        if (res.status === 429) return { ok: false, error: "Too many join attempts. Wait a few minutes and try again." };
        if (!res.ok) return { ok: false, error: await refusal(res) };
        const jam = await res.json() as { jamId: string; name: string; inviteCode?: string };
        const binding: JamBinding = { jamId: jam.jamId, name: jam.name, inviteCode: jam.inviteCode ?? code };
        void refreshJams();

        const bound = boundFolderFor(jam.jamId);
        if (bound && await folderExists(bound)) {
            await switchToJam({ uri: vscode.Uri.file(bound), isNew: false }, binding, "joined");
            return { ok: true, error: null };
        }
        if (bound) await setBinding(bound, null);

        const target = await chooseJamFolder(jam.name, "join");
        if (!target) return { ok: false, error: null };
        if (current && folder && pathKey(target.uri.fsPath) === pathKey(folder.uri.fsPath)) {
            return { ok: false, error: `That folder is already syncing "${current.name}". Pick a different one.` };
        }
        if (!target.isNew && !await confirmFolderShare(target.uri, folderLabel(target.uri), jam.name)) return { ok: false, error: null };
        await switchToJam(target, binding, "joined");
        return { ok: true, error: null };
    }

    async function disconnectFolder(f: vscode.WorkspaceFolder) {
        session?.dispose();
        session = null;
        current = null;
        online = [];
        connectedAt = null;
        await setBinding(f.uri.fsPath, null);
        await restoreSettings(context, f);
        changed();
    }

    async function leaveJam() {
        if (!current || !folder) {
            showInfo("jamboree: you're not in a jam");
            return;
        }
        const jam = current;
        const pick = isOwner()
            ? await showWarning(
                `You own "${jam.name}", so you can't leave it. Disconnect this folder instead?`,
                { modal: true, detail: "Your files stay here, they just stop syncing. You can open the jam again from Your jams. To leave for good, make someone else the owner first, or delete the jam." },
                "Just Disconnect",
            )
            : await showWarning(
                `Leave "${jam.name}"?`,
                { modal: true, detail: "Leaving removes you from the jam, so you'd need an invite to come back. If you just disconnect, you can open it again from Your jams. Your files stay here either way." },
                "Leave Jam",
                "Just Disconnect",
            );
        if (!pick || current !== jam) return;

        if (pick === "Leave Jam") {
            leaving = true;
            try {
                const res = await api("DELETE", `/jams/${jam.jamId}/members/me`);
                if (!res.ok && res.status !== 404) {
                    const body = await res.json().catch(() => ({})) as { error?: string };
                    showError(`jamboree: couldn't leave "${jam.name}" (${body.error ?? `server said ${res.status}`})`);
                    return;
                }
            } catch {
                showError(`jamboree: couldn't reach the server at ${serverUrl()}, so you're still in "${jam.name}"`);
                return;
            } finally {
                leaving = false;
                changed();
            }
        }

        await disconnectFolder(folder);
        setTimeout(() => void refreshJams(), 400);
        showInfo(pick === "Leave Jam"
            ? `jamboree: left "${jam.name}". Your files are still here, they just aren't syncing anymore.`
            : `jamboree: disconnected from "${jam.name}". Your files are still here, and you can open it again from Your jams.`);
    }

    async function ownerRequest(method: string, path: string, body?: unknown): Promise<Response | null> {
        if (!current || !isOwner()) {
            showError("jamboree: only the jam's owner can do that");
            return null;
        }
        try {
            const res = await api(method, `/jams/${current.jamId}${path}`, body);
            if (res.ok) return res;
            showError(`jamboree: that didn't work. ${await refusal(res)}`);
        } catch {
            showError(`jamboree: couldn't reach the server at ${serverUrl()}`);
        }
        return null;
    }

    async function followMember() {
        const others = online.filter((u) => u.id !== identity?.userId && u.id !== following);
        const leading = online.find((u) => u.id === following);
        if (others.length === 0 && !leading) {
            showInfo("jamboree: nobody else is online to follow");
            return;
        }
        const pick = await vscode.window.showQuickPick([
            ...(leading ? [{ label: `$(circle-slash) Stop following ${leading.name}`, description: "", userId: null }] : []),
            ...others.map((u) => ({ label: u.name, description: files[u.id], userId: u.id })),
        ], { title: "Follow a member" });
        if (pick) session?.follow(pick.userId);
    }

    async function manageMembers(userId?: string) {
        const others = members.filter((m) => m.id !== identity?.userId);
        let member = others.find((m) => m.id === userId);
        if (!member) {
            const pick = await vscode.window.showQuickPick(
                [...others.map((m) => ({ label: m.name, description: m.role, member: m })), { label: "$(circle-slash) Banned people…", member: undefined }],
                { title: "Manage members" },
            );
            if (!pick) return;
            if (!pick.member) return manageBans();
            member = pick.member;
        }

        const { id, name } = member;
        const otherRole = member.role === "viewer" ? "editor" : "viewer";
        const action = (await vscode.window.showQuickPick([
            otherRole === "viewer"
                ? { label: "$(eye) Make viewer", detail: "They can see everything, but not change files.", does: "role" }
                : { label: "$(edit) Make editor", detail: "They can change files.", does: "role" },
            { label: "$(key) Make owner", detail: "Gives them the jam. You become an editor.", does: "transfer" },
            { label: "$(sign-out) Kick", detail: "Removes them. They can come back with an invite code.", does: "kick" },
            { label: "$(circle-slash) Ban", detail: "Removes them, and invite codes won't work for them anymore.", does: "ban" },
        ], { title: name }))?.does;
        if (!action) return;
        if (action === "transfer") return transferJam(id, name);
        if (action === "role") {
            if (await ownerRequest("PATCH", `/members/${id}`, { role: otherRole })) {
                showInfo(`jamboree: ${name} is ${otherRole === "editor" ? "an editor" : "a viewer"} now`);
            }
            return;
        }
        if (!await ownerRequest("DELETE", `/members/${id}${action === "ban" ? "?ban=1" : ""}`)) return;

        const pick = await showInfo(action === "ban"
            ? `jamboree: banned ${name}. They could still come back as a new guest, so you might want a new invite code too.`
            : `jamboree: kicked ${name}. The old invite code still works for them unless you make a new one.`, "New Invite Code");
        if (pick) await newInviteCode();
    }

    async function transferJam(userId: string, name: string) {
        const ok = await showWarning(
            `Make ${name} the owner of "${current?.name}"?`,
            { modal: true, detail: "You become an editor, and only they can give it back." },
            "Make Owner",
        );
        if (ok === "Make Owner" && await ownerRequest("POST", "/owner", { userId })) {
            showInfo(`jamboree: ${name} owns the jam now, and you're an editor`);
        }
    }

    async function renameJam() {
        const name = (await vscode.window.showInputBox({ prompt: "Rename the jam for everyone", value: current?.name }))?.trim();
        if (!name || name === current?.name) return;
        if (await ownerRequest("PATCH", "", { name })) showInfo(`jamboree: renamed the jam to "${name}"`);
    }

    async function deleteJam() {
        if (!current || !folder) return;
        const { name } = current;
        const typed = await vscode.window.showInputBox({
            title: `Delete "${name}" for everyone?`,
            prompt: "This removes the jam and its history from the server for good. Everyone keeps the files on their own computer. Type the jam's name to confirm.",
            placeHolder: name,
            validateInput: (value) => value.trim() === name ? null : withoutLinks(`This deletes the jam and its history for everyone, for good. Type "${name}" to confirm.`),
        });
        if (typed?.trim() !== name) return;

        leaving = true;
        try {
            if (!await ownerRequest("DELETE", "")) return;
        } finally {
            leaving = false;
            changed();
        }
        await disconnectFolder(folder);
        void refreshJams();
        showInfo(`jamboree: deleted "${name}". Your files are still here.`);
    }

    async function manageBans() {
        const res = await ownerRequest("GET", "/bans");
        if (!res) return;
        const banned = await res.json() as { id: string; name: string }[];
        if (!banned.length) {
            showInfo("jamboree: nobody is banned from this jam");
            return;
        }
        const pick = await vscode.window.showQuickPick(banned.map((b) => ({ label: b.name, id: b.id })), { title: "Pick someone to unban" });
        if (pick && await ownerRequest("DELETE", `/bans/${pick.id}`)) {
            showInfo(`jamboree: unbanned ${pick.label}. They can join again with an invite code.`);
        }
    }

    async function toggleLock() {
        const locked = !current?.locked;
        if (!await ownerRequest("PATCH", "", { locked })) return;
        showInfo(locked
            ? "jamboree: locked the jam. Nobody new can join until you unlock it."
            : "jamboree: unlocked the jam. Invites work again.");
    }

    async function chooseDefaultRole() {
        const pick = await vscode.window.showQuickPick([
            { label: "$(edit) Editors", description: "can change files", role: "editor" },
            { label: "$(eye) Viewers", description: "can only look, until you make them an editor", role: "viewer" },
        ], { title: "New people join as…" });
        if (pick && await ownerRequest("PATCH", "", { defaultRole: pick.role })) {
            showInfo(`jamboree: new people join as ${pick.role}s now`);
        }
    }

    async function newInviteCode() {
        const ok = await showWarning(
            "Make a new invite code?",
            { modal: true, detail: "The old code and link stop working. Everyone already in the jam stays in." },
            "New Code",
        );
        if (ok !== "New Code") return;
        const res = await ownerRequest("POST", "/invite");
        if (!res) return;
        const { inviteCode } = await res.json() as { inviteCode: string };
        const pick = await showInfo(`jamboree: the new invite code is ${inviteCode}`, "Copy Link", "Copy Code");
        if (pick) await vscode.env.clipboard.writeText(pick === "Copy Link" ? inviteLink(inviteCode) : inviteCode);
    }

    async function copyInviteCode() {
        if (!current) {
            showError("jamboree: you're not in a jam");
            return;
        }
        await vscode.env.clipboard.writeText(current.inviteCode);
        showInfo(`jamboree: copied invite code ${current.inviteCode}`);
    }

    function inviteLink(code: string): string {
        return `${JOIN_PAGE_URL}/${encodeURIComponent(code)}`;
    }

    async function copyInviteLink() {
        if (!current) {
            showError("jamboree: you're not in a jam");
            return;
        }
        await vscode.env.clipboard.writeText(inviteLink(current.inviteCode));
        showInfo(`jamboree: copied the invite link for "${current.name}"`);
    }

    async function joinFromLink(code: string) {
        let res: Response;
        try {
            res = await api("GET", `/invites/${encodeURIComponent(code)}`);
        } catch {
            showError(`jamboree: couldn't reach the server at ${serverUrl()} to open that invite`);
            return;
        }
        if (res.status === 404) {
            showError(`jamboree: that invite link doesn't work. No jam has the code "${code}".`);
            return;
        }
        if (res.status === 429) {
            showError("jamboree: too many join attempts. Wait a few minutes and try again.");
            return;
        }
        if (!res.ok) {
            showError(`jamboree: couldn't open that invite (server said ${res.status})`);
            return;
        }
        const jam = await res.json() as { jamId: string; name: string; inviteCode: string };

        if (current?.jamId === jam.jamId) {
            await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
            showInfo(`jamboree: you're already in "${jam.name}"`);
            return;
        }
        if (current) {
            const ok = await showWarning(
                `You're in "${current.name}". Switch to "${jam.name}"?`,
                { modal: true, detail: `"${current.name}" keeps its folder, and you can get back to it from Your jams.` },
                "Switch",
            );
            if (ok !== "Switch") return;
        }

        const result = await joinByCode(jam.inviteCode, true);
        if (result.error) showError(`jamboree: ${result.error}`);
    }

    async function openJam(jamId: string) {
        if (current?.jamId === jamId) {
            await vscode.commands.executeCommand(`${SidebarProvider.viewId}.focus`);
            return;
        }
        if (myJams === null) await refreshJams();
        const jam = myJams?.find((j) => j.jamId === jamId);
        if (!jam) {
            showError("jamboree: that jam isn't in your list anymore");
            return;
        }
        const binding: JamBinding = { jamId: jam.jamId, name: jam.name, inviteCode: jam.inviteCode };

        const bound = boundFolderFor(jamId);
        if (bound && await folderExists(bound)) {
            await switchToJam({ uri: vscode.Uri.file(bound), isNew: false }, binding, "joined");
            return;
        }
        if (bound) await setBinding(bound, null);

        const target = await chooseJamFolder(jam.name, "join");
        if (!target) return;
        if (current && folder && pathKey(target.uri.fsPath) === pathKey(folder.uri.fsPath)) {
            showError(`jamboree: that folder is already syncing "${current.name}". Pick a different one.`);
            return;
        }
        if (!target.isNew && !await confirmFolderShare(target.uri, folderLabel(target.uri), jam.name)) return;
        await switchToJam(target, binding, "joined");
    }

    async function saveProfile(profile: ProfileInput): Promise<string | null> {
        let res: Response;
        try {
            res = await api("PATCH", "/me", profile);
        } catch {
            return `Couldn't reach the server at ${serverUrl()}.`;
        }
        if (!res.ok) return refusal(res);
        const user = await res.json() as { name: string; color: string; avatar: string | null; picture: string | null };
        if (identity) identity = { ...identity, name: user.name, color: user.color, avatar: user.avatar, picture: user.picture ?? null };
        changed();
        return null;
    }

    let signingIn = false;
    async function signInWithGitHub() {
        if (signingIn) return;
        if (identity?.github) {
            showInfo(`jamboree: you're already signed in as @${identity.github}`);
            return;
        }

        let github: vscode.AuthenticationSession;
        try {
            github = await vscode.authentication.getSession("github", ["read:user"], { createIfNone: true });
        } catch {
            return;
        }

        signingIn = true;
        try {
            const res = await api("POST", "/auth/github", { accessToken: github.accessToken });
            const body = await res.json().catch(() => ({})) as {
                user?: { id: string; name: string; color: string; avatar: string | null; picture: string | null; github: string | null };
                merged?: boolean;
                error?: string;
            };
            if (!res.ok || !body.user) {
                showError(`jamboree: couldn't sign in with GitHub (${body.error ?? `server said ${res.status}`})`);
                return;
            }
            const me = await getIdentity();
            identity = { ...me, userId: body.user.id, name: body.user.name, color: body.user.color, avatar: body.user.avatar, picture: body.user.picture ?? null, github: body.user.github };
            changed();
            void refreshJams();
            showInfo(body.merged
                ? `jamboree: signed in as @${body.user.github}. Your jams from your other computer are here now.`
                : `jamboree: signed in as @${body.user.github}. Your profile and jams now follow you to any computer.`);
        } catch {
            showError(`jamboree: couldn't reach the server at ${serverUrl()}`);
        } finally {
            signingIn = false;
        }
    }

    async function signOut() {
        if (!identity?.github) return;
        const ok = await showWarning(
            `Sign out of @${identity.github}?`,
            { modal: true, detail: "This computer becomes a new guest and leaves the current jam. Your jams stay on your GitHub account; sign in again to get them back." },
            "Sign Out",
        );
        if (ok !== "Sign Out") return;

        if (current && folder) await disconnectFolder(folder);
        try { await api("POST", "/auth/logout"); } catch { }
        await context.secrets.delete(tokenKey());
        identity = null;
        identityPromise = null;
        myJams = null;
        changed();

        try {
            await getIdentity();
            showInfo("jamboree: signed out. You're a new guest on this computer.");
        } catch {
            showError(`jamboree: signed out, but couldn't reach the server at ${serverUrl()} to make a new guest`);
        }
    }

    async function showMenu() {
        type Item = vscode.QuickPickItem & { run: () => unknown };
        const items: Item[] = [];
        if (current) {
            items.push(
                { label: "$(link) Copy invite link", run: copyInviteLink },
                { label: "$(copy) Copy invite code", description: current.inviteCode, run: copyInviteCode },
                { label: "$(sign-out) Leave jam", run: leaveJam },
            );
        } else {
            items.push(
                { label: "$(add) Create jam", description: folder ? `from "${folder.name}"` : undefined, run: createJam },
                { label: "$(sign-in) Join jam", description: "with an invite code", run: () => vscode.commands.executeCommand("jamboree.joinJam") },
                { label: "$(folder-library) Open one of your jams", run: () => vscode.commands.executeCommand("jamboree.openJam") },
            );
        }
        items.push({ label: "$(account) Edit profile", run: () => sidebar.revealProfileEditor() });
        items.push(identity?.github
            ? { label: "$(sign-out) Sign out", description: `@${identity.github}`, run: signOut }
            : { label: "$(github) Sign in with GitHub", description: "keep your profile and jams on every computer", run: signInWithGitHub });
        const pick = await vscode.window.showQuickPick(items, { title: "Jamboree" });
        await pick?.run();
    }

    async function undoOrRedo(redo: boolean) {
        const editor = vscode.window.activeTextEditor;
        if (editor && await session?.undo(editor, redo)) return;
        await vscode.commands.executeCommand(redo ? "redo" : "undo");
    }

    const pollJams = setInterval(() => {
        if (sidebar.visible && !current) void refreshJams();
    }, 30_000);

    context.subscriptions.push(
        statusBar,
        filesChanged,
        badge,
        comments,
        vscode.window.onDidChangeWindowState(readChat),
        vscode.languages.registerCompletionItemProvider({ scheme: "comment" }, {
            provideCompletionItems: (document, position) => comments.completeMention(document, position),
        }, "@"),
        vscode.workspace.registerTextDocumentContentProvider(OLD_SCHEME, { provideTextDocumentContent: readOldText }),
        vscode.window.registerFileDecorationProvider({ onDidChangeFileDecorations: filesChanged.event, provideFileDecoration: whoIsIn }),
        { dispose: () => clearInterval(pollJams) },
        vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebar),

        vscode.commands.registerCommand("jamboree.createJam", () => createJam()),

        vscode.commands.registerCommand("jamboree.joinJam", async () => {
            if (current) {
                showError(`jamboree: you're already in "${current.name}". Leave it first.`);
                return;
            }
            const code = await vscode.window.showInputBox({ prompt: "Paste the invite code", placeHolder: "k7q2-x9mf" });
            if (!code) return;
            const result = await joinByCode(code);
            if (result.error) showError(`jamboree: ${result.error}`);
        }),

        vscode.commands.registerCommand("jamboree.openJam", async () => {
            await refreshJams();
            if (!myJams?.length) {
                showInfo("jamboree: you haven't created or joined any jams yet");
                return;
            }
            const pick = await vscode.window.showQuickPick(
                myJams.map((j) => ({
                    label: j.name,
                    description: j.jamId === current?.jamId ? "open here" : j.online.length ? `${j.online.length} online` : undefined,
                    detail: j.role === "owner" ? "Yours" : "Joined",
                    jamId: j.jamId,
                })),
                { title: "Open a jam" },
            );
            if (pick) await openJam(pick.jamId);
        }),

        vscode.commands.registerCommand("jamboree.leaveJam", leaveJam),
        vscode.commands.registerCommand("jamboree.followMember", followMember),
        vscode.commands.registerCommand("jamboree.sendToChat", sendToChat),
        vscode.commands.registerCommand("jamboree.showMissed", showMissed),
        vscode.commands.registerCommand("jamboree.addComment", addComment),
        vscode.commands.registerCommand("jamboree.postComment", (reply: vscode.CommentReply) => comments.post(reply)),
        vscode.commands.registerCommand("jamboree.replyToComment", (reply: vscode.CommentReply) => comments.post(reply)),
        vscode.commands.registerCommand("jamboree.resolveComment", (thread: vscode.CommentThread) => comments.resolve(thread, true)),
        vscode.commands.registerCommand("jamboree.reopenComment", (thread: vscode.CommentThread) => comments.resolve(thread, false)),
        vscode.commands.registerCommand("jamboree.showResolvedComments", () => comments.showResolved(true)),
        vscode.commands.registerCommand("jamboree.hideResolvedComments", () => comments.showResolved(false)),
        vscode.commands.registerCommand("jamboree.editComment", (comment: ShownComment) => comments.setEditing(comment, true)),
        vscode.commands.registerCommand("jamboree.cancelCommentEdit", (comment: ShownComment) => comments.setEditing(comment, false)),
        vscode.commands.registerCommand("jamboree.saveComment", (comment: ShownComment) => comments.saveEdit(comment)),
        vscode.commands.registerCommand("jamboree.deleteComment", (comment: ShownComment) => comments.remove(comment)),
        vscode.commands.registerCommand("jamboree.manageMembers", () => manageMembers()),
        vscode.commands.registerCommand("jamboree.renameJam", renameJam),
        vscode.commands.registerCommand("jamboree.deleteJam", deleteJam),
        vscode.commands.registerCommand("jamboree.lockJam", toggleLock),
        vscode.commands.registerCommand("jamboree.unlockJam", toggleLock),
        vscode.commands.registerCommand("jamboree.newInviteCode", newInviteCode),
        vscode.commands.registerCommand("jamboree.chooseDefaultRole", chooseDefaultRole),
        vscode.commands.registerCommand("jamboree.copyInviteCode", copyInviteCode),
        vscode.commands.registerCommand("jamboree.copyInviteLink", copyInviteLink),

        vscode.window.registerUriHandler({
            handleUri(uri: vscode.Uri) {
                if (uri.path.replace(/\/+$/, "") !== "/join") {
                    showError("jamboree: that link isn't a Jamboree invite");
                    return;
                }
                const code = new URLSearchParams(uri.query).get("code")?.trim();
                if (!code) {
                    showError("jamboree: that invite link is missing its code");
                    return;
                }
                void joinFromLink(code);
            },
        }),

        vscode.commands.registerCommand("jamboree.editProfile", () => sidebar.revealProfileEditor()),
        vscode.commands.registerCommand("jamboree.showMenu", showMenu),
        vscode.commands.registerCommand("jamboree.reconnect", () => reconnect()),
        vscode.commands.registerCommand("jamboree.signInWithGitHub", signInWithGitHub),
        vscode.commands.registerCommand("jamboree.signOut", signOut),
        vscode.commands.registerCommand("jamboree.undo", () => undoOrRedo(false)),
        vscode.commands.registerCommand("jamboree.redo", () => undoOrRedo(true)),

        vscode.workspace.onDidChangeConfiguration((e) => {
            if (!e.affectsConfiguration("jamboree.serverUrl")) return;
            showInfo("jamboree: reload the window to use the new server.", "Reload")
                .then((pick) => { if (pick) vscode.commands.executeCommand("workbench.action.reloadWindow"); });
        }),

        context.secrets.onDidChange(async (e) => {
            if (e.key === tokenKey() && await context.secrets.get(tokenKey()) !== identity?.token) identityPromise = null;
        }),

        { dispose: () => { clearTimeout(retryTimer); session?.dispose(); } },
    );

    changed();

    getIdentity().catch(() => {
        showError(`jamboree: couldn't reach the server at ${serverUrl()}`, "Try Again")
            .then((pick) => { if (pick) void reconnect(); });
    });

    const pending = context.globalState.get<{ folder: string; action: "joined" | "created"; at: number }>(PENDING_KEY);
    if (pending) {
        const forThisWindow = !!folder && pending.folder === pathKey(folder.uri.fsPath);
        const recent = Date.now() - pending.at <= 120_000;
        if (forThisWindow && recent) pendingAnnounce = pending.action;
        if (forThisWindow || !recent) void context.globalState.update(PENDING_KEY, undefined);
    }

    if (folder) {
        const saved = getBindings()[pathKey(folder.uri.fsPath)];
        if (saved) void begin(folder, saved);
        else void restoreSettings(context, folder);
    }
}

export function deactivate() { }

// #endregion
