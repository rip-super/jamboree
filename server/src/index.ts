import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { WSContext } from "hono/ws";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { createNodeWebSocket } from "@hono/node-ws";
import * as Y from "yjs";
import Database from "better-sqlite3";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { existsSync, renameSync, rmSync, statfsSync } from "node:fs";

const app = new Hono();
const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
wss.options.maxPayload = 32 * 1024 * 1024;
const db = new Database("jamboree.db");
db.pragma("journal_mode = WAL");

const DB_VERSION = 3;
backUpBeforeUpgrade();

function backUpBeforeUpgrade() {
    const version = db.pragma("user_version", { simple: true }) as number;
    const hasData = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
    const backup = `jamboree.db.backup-v${version}`;
    if (!hasData || version >= DB_VERSION || existsSync(backup)) return;

    const unfinished = `${backup}.tmp`;
    try {
        rmSync(unfinished, { force: true });
        db.prepare("VACUUM INTO ?").run(unfinished);
        renameSync(unfinished, backup);
        console.log(`upgrading the database, the old one is saved as ${backup}`);
    } catch (err) {
        rmSync(unfinished, { force: true });
        console.error("couldn't back up the database before upgrading it:", err);
    }
}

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

if (!(db.prepare("PRAGMA table_info(users)").all() as { name: string }[]).some((col) => col.name === "picture")) {
    db.exec("ALTER TABLE users ADD COLUMN picture TEXT");
}

db.exec(`
    CREATE TABLE IF NOT EXISTS pictures (
        hash TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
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
    CREATE TABLE IF NOT EXISTS jams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL REFERENCES users(id),
        invite_code TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL
    )
`);

if (!(db.prepare("PRAGMA table_info(jams)").all() as { name: string }[]).some((col) => col.name === "locked")) {
    db.exec("ALTER TABLE jams ADD COLUMN locked INTEGER NOT NULL DEFAULT 0");
}
if (!(db.prepare("PRAGMA table_info(jams)").all() as { name: string }[]).some((col) => col.name === "default_role")) {
    db.exec("ALTER TABLE jams ADD COLUMN default_role TEXT NOT NULL DEFAULT 'editor'");
}

db.exec(`
    CREATE TABLE IF NOT EXISTS members (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        role TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, user_id)
    )
`);

db.exec(`
    CREATE TABLE IF NOT EXISTS bans (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, user_id)
    )
`);

db.exec(`INSERT OR IGNORE INTO members (jam_id, user_id, role, joined_at) SELECT id, owner_id, 'owner', created_at FROM jams`);

db.exec(`
    CREATE TABLE IF NOT EXISTS trees (
        jam_id TEXT PRIMARY KEY REFERENCES jams(id),
        state BLOB NOT NULL,
        updated_at INTEGER NOT NULL
    )
`);

db.exec(`
    CREATE TABLE IF NOT EXISTS live_docs (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        file_id TEXT NOT NULL,
        state BLOB NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, file_id)
    )
`);

db.exec(`
    CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        data BLOB NOT NULL,
        stored_bytes INTEGER NOT NULL,
        ref_count INTEGER NOT NULL,
        gzip INTEGER NOT NULL DEFAULT 0,
        size INTEGER
    )
`);

{
    const columns = new Set((db.prepare("PRAGMA table_info(blobs)").all() as { name: string }[]).map((col) => col.name));
    if (!columns.has("gzip")) db.exec("ALTER TABLE blobs ADD COLUMN gzip INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("size")) {
        db.exec("ALTER TABLE blobs ADD COLUMN size INTEGER");
        db.exec("UPDATE blobs SET size = LENGTH(data)");
    }
}

db.exec(`
    CREATE TABLE IF NOT EXISTS snapshots (
        jam_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, file_id)
    )
`);

db.exec(`
    CREATE TABLE IF NOT EXISTS snapshot_versions (
        jam_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, file_id, version)
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS snapshot_versions_by_hash ON snapshot_versions (jam_id, hash)");

db.exec(`INSERT INTO snapshot_versions (jam_id, file_id, version, hash, created_at) SELECT jam_id, file_id, 1, hash, updated_at FROM snapshots s WHERE NOT EXISTS (SELECT 1 FROM snapshot_versions v WHERE v.jam_id = s.jam_id AND v.file_id = s.file_id)`);

db.exec(`
    CREATE TABLE IF NOT EXISTS edit_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        jam_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        user_id TEXT,
        kind TEXT NOT NULL,
        client_meta TEXT,
        payload BLOB,
        ts INTEGER NOT NULL
    )
`);

const columns = new Set((db.prepare("PRAGMA table_info(edit_log)").all() as { name: string }[]).map((col) => col.name));
if (!columns.has("client_id")) db.exec("ALTER TABLE edit_log ADD COLUMN client_id INTEGER");
if (!columns.has("source")) db.exec("ALTER TABLE edit_log ADD COLUMN source TEXT");
if (!columns.has("path")) db.exec("ALTER TABLE edit_log ADD COLUMN path TEXT");

db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        client_id INTEGER NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, client_id)
    )
`);


const addedLiveSeq = !(db.prepare("PRAGMA table_info(live_docs)").all() as { name: string }[]).some((col) => col.name === "seq");
if (addedLiveSeq) db.exec("ALTER TABLE live_docs ADD COLUMN seq INTEGER NOT NULL DEFAULT 0");

const syncLiveSeq = db.prepare(
    "UPDATE live_docs SET seq = COALESCE((SELECT MAX(seq) FROM edit_log e WHERE e.jam_id = live_docs.jam_id AND e.doc_id = live_docs.file_id), 0) WHERE jam_id = ?"
);
if (addedLiveSeq) {
    for (const { jam_id } of db.prepare("SELECT DISTINCT jam_id FROM live_docs").all() as { jam_id: string }[]) syncLiveSeq.run(jam_id);
}

db.exec(`
    CREATE TABLE IF NOT EXISTS  checkpoints (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        file_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        state BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (jam_id, file_id, seq)
    )    
`);

db.exec("CREATE INDEX IF NOT EXISTS edit_log_by_doc ON edit_log (jam_id, doc_id, seq)");
db.exec("CREATE INDEX IF NOT EXISTS edit_log_by_time ON edit_log (jam_id, ts)");
db.exec("CREATE INDEX IF NOT EXISTS edit_log_by_jam ON edit_log (jam_id, seq)");

db.exec(`
    CREATE TABLE IF NOT EXISTS chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jam_id TEXT NOT NULL REFERENCES jams(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        body TEXT NOT NULL,
        system INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS chat_by_jam ON chat (jam_id, id)");

db.exec(`
    CREATE TABLE IF NOT EXISTS comment_threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jam_id TEXT NOT NULL REFERENCES jams(id),
        file_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        quote TEXT NOT NULL,
        unique_code INTEGER NOT NULL DEFAULT 0,
        path TEXT,
        resolved INTEGER NOT NULL DEFAULT 0
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS comment_threads_by_jam ON comment_threads (jam_id)");

db.exec(`
    CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jam_id TEXT NOT NULL REFERENCES jams(id),
        thread_id INTEGER NOT NULL REFERENCES comment_threads(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        edited_at INTEGER
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS comments_by_jam ON comments (jam_id)");
db.exec("CREATE INDEX IF NOT EXISTS comments_by_thread ON comments (thread_id)");

db.exec(`
    CREATE TABLE IF NOT EXISTS comment_reactions (
        jam_id TEXT NOT NULL REFERENCES jams(id),
        comment_id INTEGER NOT NULL REFERENCES comments(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        emoji TEXT NOT NULL,
        PRIMARY KEY (comment_id, user_id, emoji)
    )
`);
db.exec("CREATE INDEX IF NOT EXISTS comment_reactions_by_jam ON comment_reactions (jam_id)");

db.pragma(`user_version = ${DB_VERSION}`);

const COLORS = ["#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#d19a66"];
const EMOJIS = [
    "🦊", "🐸", "🐙", "🦉", "🐢", "🐝", "🦄", "🐧", "🐳", "🦖", "🐼", "🦁", "🐱", "🐶", "🐨", "🦋",
    "🐞", "🌵", "🍄", "🌻", "🍀", "🍉", "🍩", "🌮", "🍕", "🚀", "🛸", "🪐", "🌙", "⭐", "⚡", "🔥",
    "🌈", "❄️", "🎸", "🎧", "🎲", "🧩", "🔮", "🎨",
];

function randomFrom<T>(list: T[]): T {
    return list[Math.floor(Math.random() * list.length)];
}
function randomToken(): string {
    return randomBytes(32).toString("hex");
}
function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

const insertUser = db.prepare("INSERT INTO users (id, name, color, avatar, created_at) VALUES (?, ?, ?, ?, ?)");
{
    const setAvatar = db.prepare("UPDATE users SET avatar = ? WHERE id = ?");
    for (const { id } of db.prepare("SELECT id FROM users WHERE avatar IS NULL").all() as { id: string }[]) {
        setAvatar.run(randomFrom(EMOJIS), id);
    }
}
const insertSession = db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)");
const getUserById = db.prepare("SELECT id, name, color, avatar, picture, github_login AS github FROM users WHERE id = ?");
const updateUser = db.prepare("UPDATE users SET name = ?, color = ?, avatar = ? WHERE id = ?");

interface User { id: string; name: string; color: string; avatar: string | null; picture: string | null; github: string | null };
const getSessionByHash = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?");
const touchSession = db.prepare("UPDATE sessions SET last_seen = ? WHERE token_hash = ?");

function userFromToken(token: string | null | undefined): User | null {
    if (!token) return null;
    const session = getSessionByHash.get(hashToken(token)) as { user_id: string } | undefined;
    if (!session) return null;
    touchSession.run(Date.now(), hashToken(token));
    return (getUserById.get(session.user_id) as User | undefined) ?? null;
}

function userFromRequest(c: { req: { header(name: string): string | undefined } }): User | null {
    const auth = c.req.header("authorization");
    return userFromToken(auth?.startsWith("Bearer ") ? auth.slice(7) : null);
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const PICTOGRAPHIC = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u{20E3}/u;

function isSingleEmoji(s: string): boolean {
    return s.length <= 16 && [...segmenter.segment(s)].length === 1 && PICTOGRAPHIC.test(s);
}

const getGithubIdOf = db.prepare("SELECT github_id FROM users WHERE id = ?");
const getUserByGithubId = db.prepare("SELECT id FROM users WHERE github_id = ?");
const linkGithub = db.prepare("UPDATE users SET github_id = ?, github_login = ?, name = ? WHERE id = ?");
const setGithubLogin = db.prepare("UPDATE users SET github_login = ? WHERE id = ?");
const deleteSession = db.prepare("DELETE FROM sessions WHERE token_hash = ?");

type GithubUser = { id: number; login: string; name: string | null };

async function fetchGithubUser(accessToken: string): Promise<GithubUser | "rejected" | "unreachable"> {
    let res: Response;
    try {
        res = await fetch("https://api.github.com/user", {
            headers: { authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json", "user-agent": "jamboree-server" },
            signal: AbortSignal.timeout(10_000),
        });
    } catch {
        return "unreachable"
    }

    if (res.status === 401 || res.status === 403) return "rejected";
    if (!res.ok) return "unreachable";
    const body = await res.json().catch(() => ({})) as { id?: unknown; login?: unknown; name?: unknown };
    if (typeof body.id !== "number" || typeof body.login !== "string") return "unreachable";
    return { id: body.id, login: body.login, name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : null };
}

const PICTURE_MAX_BYTES = 256 * 1024;
const PICTURE_MAX_SIDE = 512;
const PICTURE_MAX_DATA_URL = Math.ceil(PICTURE_MAX_BYTES / 3) * 4 + 64;
const PICTURE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/]+={0,2})$/i;

type Picture = { data: Buffer; mime: string };

const insertPicture = db.prepare("INSERT OR IGNORE INTO pictures (hash, mime, data, created_at) VALUES (?, ?, ?, ?)");
const getPictureByHash = db.prepare("SELECT mime, data FROM pictures WHERE hash = ?");
const getPictureOf = db.prepare("SELECT picture FROM users WHERE id = ?");
const setPictureOf = db.prepare("UPDATE users SET picture = ? WHERE id = ?");
const deletePictureIfUnused = db.prepare("DELETE FROM pictures WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM users WHERE picture = ?)");

function getImageType(data: Buffer): string | null {
    if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
    if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
    if (data.length >= 6 && /^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) return "image/gif";

    return null;
}

function imageSize(data: Buffer, mime: string): { width: number, height: number } | null {
    try {
        if (mime === "image/png") {
            return data.toString("latin1", 12, 16) === "IHDR" ? { width: data.readUInt32BE(16), height: data.readUInt32BE(20) } : null;
        }
        if (mime === "image/gif") return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
        if (mime === "image/webp") {
            const chunk = data.toString("latin1", 12, 16);
            if (chunk === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
            if (chunk === "VP8L") {
                const bits = data.readUInt32LE(21);
                return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
            }
            if (chunk === "VP8X") return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
            return null;
        }
        if (mime === "image/jpeg") {
            let i = 2;
            while (i + 9 < data.length) {
                if (data[i] !== 0xff) return null;
                const marker = data[i + 1];
                if (marker === 0xff) { i++; continue; }
                if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
                if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                    return { width: data.readUInt16BE(i + 7), height: data.readUInt16BE(i + 5) };
                }
                i += 2 + data.readUInt16BE(i + 2);
            }
        }
    } catch { }

    return null;
}

function checkPicture(data: Buffer): Picture | string {
    if (data.length === 0) return "that picture is empty";
    if (data.length > PICTURE_MAX_BYTES) return `picture must be under ${PICTURE_MAX_BYTES / 1024} KB`
    const mime = getImageType(data);
    if (!mime) return "picture must be a PNG, JPEG, WEBP, or GIF";
    const size = imageSize(data, mime);
    if (!size || size.width < 1 || size.height < 1) return "that picture looks broken";
    if (size.width > PICTURE_MAX_SIDE || size.height > PICTURE_MAX_SIDE) return `picture can be at most ${PICTURE_MAX_SIDE}x${PICTURE_MAX_SIDE} pixels`;

    return { data, mime };
}

function pictureFromDataUrl(value: unknown): Picture | string {
    if (typeof value !== "string") return "picture must be an image";
    if (value.length > PICTURE_MAX_DATA_URL) return `picture must be under ${PICTURE_MAX_BYTES / 1024} KB`;
    const match = PICTURE_DATA_URL.exec(value);
    if (!match) return "picture must be an image";

    return checkPicture(Buffer.from(match[1], "base64"));
}

async function fetchGithubPicture(githubId: number): Promise<Picture | null> {
    try {
        const res = await fetch(`https://avatars.githubusercontent.com/u/${githubId}?s=128&v=4`, {
            headers: { "user-agent": "jamboree-server" },
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok || Number(res.headers.get("content-length") ?? 0) > PICTURE_MAX_BYTES) return null;
        const picture = checkPicture(Buffer.from(await res.arrayBuffer()));
        return typeof picture === "string" ? null : picture;
    } catch {
        return null;
    }
}

function pictureOf(userId: string): string | null {
    return (getPictureOf.get(userId) as { picture: string | null } | undefined)?.picture ?? null;
}

function dropPictureIfUnused(hash: string | null) {
    if (hash) deletePictureIfUnused.run(hash, hash);
}

const setUserPicture = db.transaction((userId: string, picture: Picture | null) => {
    const old = pictureOf(userId);
    let hash: string | null = null;
    if (picture) {
        hash = hashOf(picture.data);
        insertPicture.run(hash, picture.mime, picture.data, Date.now());
    }
    setPictureOf.run(hash, userId);
    if (old !== hash) dropPictureIfUnused(old);
});

const GIVEN_ROLES = new Set<unknown>(["editor", "viewer"]);
const membershipsOf = db.prepare("SELECT jam_id, role, joined_at FROM members WHERE user_id = ?");
const memberCount = db.prepare("SELECT COUNT(*) as n FROM members WHERE jam_id = ?");
const ownedJamCount = db.prepare("SELECT COUNT(*) as n FROM jams WHERE owner_id = ?");
const membershipOf = db.prepare("SELECT role FROM members WHERE jam_id = ? AND user_id = ?");
const setRole = db.prepare("UPDATE members SET role = ? WHERE jam_id = ? AND user_id = ?");
const removeMember = db.prepare("DELETE FROM members WHERE jam_id = ? AND user_id = ?");
const membersOf = db.prepare(`
    SELECT u.id, u.name, u.color, u.avatar, u.picture, m.role
    FROM members m JOIN users u ON u.id = m.user_id
    WHERE m.jam_id = ?
    ORDER BY m.role = 'owner' DESC, m.joined_at
`);
const isBanned = db.prepare("SELECT 1 FROM bans WHERE jam_id = ? AND user_id = ?");
const insertBan = db.prepare("INSERT OR IGNORE INTO bans (jam_id, user_id, created_at) VALUES (?, ?, ?)");
const removeBan = db.prepare("DELETE FROM bans WHERE jam_id = ? AND user_id = ?");
const bansOfUser = db.prepare("SELECT jam_id FROM bans WHERE user_id = ?");
const bansOfJam = db.prepare("SELECT u.id, u.name FROM bans b JOIN users u ON u.id = b.user_id WHERE b.jam_id = ? ORDER BY b.created_at DESC");

const kickMember = db.transaction((jamId: string, userId: string, ban: boolean) => {
    removeMember.run(jamId, userId);
    if (ban) insertBan.run(jamId, userId, Date.now());
});

const mergeUsers = db.transaction((fromId: string, intoId: string) => {
    for (const m of membershipsOf.all(fromId) as { jam_id: string; role: string; joined_at: number }[]) {
        const existing = membershipOf.get(m.jam_id, intoId) as { role: string } | undefined;
        if (!existing) insertMember.run(m.jam_id, intoId, m.role, m.joined_at);
        else if (m.role === "owner") setRole.run(m.role, m.jam_id, intoId);
    }
    db.prepare("DELETE FROM members WHERE user_id = ?").run(fromId);
    db.prepare("UPDATE jams SET owner_id = ? WHERE owner_id = ?").run(intoId, fromId);
    db.prepare("INSERT OR IGNORE INTO bans (jam_id, user_id, created_at) SELECT jam_id, ?, created_at FROM bans WHERE user_id = ?").run(intoId, fromId);
    db.prepare("DELETE FROM bans WHERE user_id = ?").run(fromId);
    db.prepare("DELETE FROM bans WHERE user_id = ? AND jam_id IN (SELECT id FROM jams WHERE owner_id = ?)").run(intoId, intoId);
    db.prepare("DELETE FROM members WHERE user_id = ? AND jam_id IN (SELECT jam_id FROM bans WHERE user_id = ?)").run(intoId, intoId);
    db.prepare("UPDATE edit_log SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("UPDATE chat SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("UPDATE comment_threads SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("UPDATE comments SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("UPDATE OR IGNORE comment_reactions SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("DELETE FROM comment_reactions WHERE user_id = ?").run(fromId);
    db.prepare("UPDATE sessions SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    db.prepare("UPDATE clients SET user_id = ? WHERE user_id = ?").run(intoId, fromId);
    for (const room of rooms.values()) {
        for (const [clientId, userId] of room.clients) if (userId === fromId) room.clients.set(clientId, intoId);
    }
    const fromPicture = pictureOf(fromId);
    db.prepare("DELETE FROM users WHERE id = ?").run(fromId);
    dropPictureIfUnused(fromPicture);
});

const INVITE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

function randomInviteCode(): string {
    const part = () => Array.from({ length: 4 }, () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]).join("");
    return `${part()}-${part()}`;
}

function unusedInviteCode(): string {
    let code = randomInviteCode();
    while (getJamByCode.get(code)) code = randomInviteCode();
    return code;
}

interface Jam { id: string; name: string; invite_code: string; locked: number; default_role: string };

const insertJam = db.prepare("INSERT INTO jams (id, name, owner_id, invite_code, created_at) VALUES (?, ?, ?, ?, ?)");
const getJamById = db.prepare("SELECT id, name, invite_code, locked, default_role FROM jams WHERE id = ?");
const getJamByCode = db.prepare("SELECT id, name, invite_code, locked, default_role FROM jams WHERE invite_code = ?");
const updateJam = db.prepare("UPDATE jams SET name = ?, locked = ?, default_role = ? WHERE id = ?");
const setOwner = db.prepare("UPDATE jams SET owner_id = ? WHERE id = ?");
const demoteOwner = db.prepare("UPDATE members SET role = 'editor' WHERE jam_id = ? AND role = 'owner'");

const transferJam = db.transaction((jamId: string, userId: string) => {
    demoteOwner.run(jamId);
    setRole.run("owner", jamId, userId);
    setOwner.run(userId, jamId);
});
const setInviteCode = db.prepare("UPDATE jams SET invite_code = ? WHERE id = ?");
const insertMember = db.prepare("INSERT OR IGNORE INTO members (jam_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)");
const listMyJams = db.prepare(`
    SELECT j.id, j.name, j.invite_code, m.role, j.created_at,
        COALESCE((SELECT MAX(ts) FROM edit_log e WHERE e.jam_id = j.id), j.created_at) AS last_active
    FROM members m JOIN jams j ON j.id = m.jam_id
    WHERE m.user_id = ?
    ORDER BY last_active DESC
`);

type EditSource = "typed" | "paste" | "tool";
const EDIT_SOURCES = new Set<string>(["typed", "paste", "tool"]);
interface LogExtra { meta?: unknown; clientId?: number | null, source?: EditSource | null; path?: string | null; onSeq?: (seq: number) => void };
const insertLog = db.prepare(
    "INSERT INTO edit_log (jam_id, doc_id, user_id, kind, client_meta, payload, ts, client_id, source, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
);
type LogValues = [string, string, string | null, string, string | null, Buffer | null, number, number | null, string | null, string | null];
const logQueue: { values: LogValues; onSeq?: (seq: number) => void }[] = [];
const writeLog = db.transaction((rows: typeof logQueue) => {
    for (const row of rows) {
        const seq = Number(insertLog.run(...row.values).lastInsertRowid);
        row.onSeq?.(seq);
    }
});

function logEvent(jamId: string, docId: string, userId: string | null, kind: string, payload: Buffer | null, extra: LogExtra = {}) {
    logQueue.push({
        values: [jamId, docId, userId, kind, extra.meta ? JSON.stringify(extra.meta) : null, payload, Date.now(),
            extra.clientId ?? null, extra.source ?? null, extra.path ?? null,
        ],
        onSeq: extra.onSeq,
    });
}

function flushLog() {
    if (logQueue.length === 0) return;
    writeLog(logQueue);
    logQueue.length = 0;
}

const lastSeqOf = db.prepare("SELECT MAX(seq) AS seq FROM edit_log WHERE jam_id = ?");

function latestSeq(jamId: string): number {
    flushLog();
    return (lastSeqOf.get(jamId) as { seq: number | null }).seq ?? 0;
}

function every(ms: number, work: () => void) {
    setInterval(() => {
        try { work(); } catch (err) { console.error("couldn't save, trying again soon:", err); }
    }, ms).unref();
}

every(1000, flushLog);
for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
        saveAll();
        process.exit();
    });
}

function onlyClient(update: Uint8Array): number | null {
    const { from } = Y.parseUpdateMeta(update);
    return from.size === 1 ? [...from.keys()][0] : null;
}

type FileKind = "live" | "snapshot";
interface TreeEntry { id: string; kind: FileKind };

const FILE_ID = /^[0-9a-f]{16}$/;

function isTreeEntry(value: unknown): value is TreeEntry {
    const entry = value as Partial<TreeEntry> | null;
    return !!entry && typeof entry === "object" && typeof entry.id === "string" && FILE_ID.test(entry.id) && (entry.kind === "live" || entry.kind === "snapshot");
}

const upsertTree = db.prepare(
    "INSERT INTO trees (jam_id, state, updated_at) VALUES (?, ?, ?) ON CONFLICT(jam_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at"
);
const getTree = db.prepare("SELECT state FROM trees WHERE jam_id = ?");

function persistTree(jamId: string, tree: Y.Doc) {
    upsertTree.run(jamId, Buffer.from(Y.encodeStateAsUpdate(tree)), Date.now());
}

const upsertLive = db.prepare(
    "INSERT INTO live_docs (jam_id, file_id, state, seq, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(jam_id, file_id) DO UPDATE SET state=excluded.state, seq=excluded.seq, updated_at=excluded.updated_at"
);
const deleteLive = db.prepare("DELETE FROM live_docs WHERE jam_id = ? AND file_id = ?");

const EMPTY_UPDATE = new Uint8Array([0, 0]);
interface LiveFile { state: Uint8Array; pending: Uint8Array[]; seq: number; dirty: boolean; sinceCheckpoint: number };

function currentState(file: LiveFile): Uint8Array {
    if (file.pending.length > 0) {
        file.state = Y.mergeUpdates([file.state, ...file.pending]);
        file.pending = [];
    }
    return file.state;
}

const insertOrBumpBlob = db.prepare(
    "INSERT INTO blobs (hash, data, stored_bytes, ref_count, gzip, size) VALUES (?, ?, ?, 1, 1, ?) ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1"
);
const insertSnapshotVersion = db.prepare(
    "INSERT INTO snapshot_versions (jam_id, file_id, version, hash, created_at) SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ? FROM snapshot_versions WHERE jam_id = ? AND file_id = ?"
);
const upsertPointer = db.prepare(
    "INSERT INTO snapshots (jam_id, file_id, hash, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(jam_id, file_id) DO UPDATE SET hash=excluded.hash, updated_at=excluded.updated_at"
);
const getPointer = db.prepare("SELECT hash FROM snapshots WHERE jam_id = ? AND file_id = ?");
const deletePointer = db.prepare("DELETE FROM snapshots WHERE jam_id = ? AND file_id = ?");
const lastSnapshotLog = db.prepare("SELECT user_id FROM edit_log WHERE jam_id = ? AND doc_id = ? AND kind = 'snapshot' ORDER BY seq DESC LIMIT 1");

function lastUploader(jamId: string, fileId: string): string | null {
    flushLog();
    return (lastSnapshotLog.get(jamId, fileId) as { user_id: string | null } | undefined)?.user_id ?? null;
}

function hashOf(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
}

const decrementBlob = db.prepare("UPDATE blobs SET ref_count = ref_count - 1 WHERE hash = ?");
const deleteEmptyBlob = db.prepare("DELETE FROM blobs WHERE hash = ? AND ref_count <= 0");
const deleteSnapshotVersion = db.prepare("DELETE FROM snapshot_versions WHERE jam_id = ? AND file_id = ? AND version = ?");
const deleteLastBlob = db.prepare("DELETE FROM blobs WHERE hash = ? AND ref_count <= 1");
const versionHashes = db.prepare("SELECT hash FROM snapshot_versions WHERE jam_id = ?");
const jamHasBlob = db.prepare("SELECT 1 FROM snapshot_versions WHERE jam_id = ? AND hash = ? LIMIT 1");
const replacedVersions = db.prepare(`
    SELECT v.file_id, v.version, v.hash, b.stored_bytes
    FROM snapshot_versions v JOIN blobs b ON b.hash = v.hash
    WHERE v.jam_id = ? AND NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.jam_id = v.jam_id AND s.file_id = v.file_id AND s.hash = v.hash)
    ORDER BY v.created_at, v.version
`);
const bytesByKind = db.prepare(`
    SELECT
        (SELECT COALESCE(SUM(LENGTH(state)), 0) FROM live_docs WHERE jam_id = @jamId) AS liveBytes,
        (SELECT COALESCE(SUM(stored_bytes), 0) FROM blobs WHERE hash IN (SELECT hash FROM snapshot_versions WHERE jam_id = @jamId)) AS snapshotBytes,
        (SELECT COALESCE(SUM(LENGTH(payload)), 0) FROM edit_log WHERE jam_id = @jamId) AS editLogBytes,
        (SELECT COALESCE(SUM(LENGTH(state)), 0) FROM checkpoints WHERE jam_id = @jamId) AS checkpointBytes
`);

const MAX_JAM_BYTES = 1024 * 1024 * 1024;
const MIN_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024;

class JamFullError extends Error { }

function jamStorage(jamId: string) {
    const bytes = bytesByKind.get({ jamId }) as { liveBytes: number; snapshotBytes: number; editLogBytes: number; checkpointBytes: number };
    return { ...bytes, totalBytes: bytes.liveBytes + bytes.snapshotBytes + bytes.editLogBytes + bytes.checkpointBytes };
}

function diskIsLow(): boolean {
    const { bavail, bsize } = statfsSync(".");
    return bavail * bsize < MIN_FREE_DISK_BYTES;
}

function dropReplacedVersions(jamId: string, bytesToFree: number): number {
    let freed = 0;
    for (const v of replacedVersions.all(jamId) as { file_id: string; version: number; hash: string; stored_bytes: number }[]) {
        if (freed >= bytesToFree) break;
        deleteSnapshotVersion.run(jamId, v.file_id, v.version);
        decrementBlob.run(v.hash);
        deleteEmptyBlob.run(v.hash);
        if (!jamHasBlob.get(jamId, v.hash)) freed += v.stored_bytes;
    }
    return freed;
}

const deleteJam = db.transaction((jamId: string) => {
    for (const { hash } of versionHashes.all(jamId) as { hash: string }[]) {
        if (deleteLastBlob.run(hash).changes === 0) decrementBlob.run(hash);
    }
    for (const table of ["trees", "live_docs", "snapshots", "snapshot_versions", "edit_log", "clients", "checkpoints", "chat", "comment_reactions", "comments", "comment_threads", "bans", "members"]) {
        db.prepare(`DELETE FROM ${table} WHERE jam_id = ?`).run(jamId);
    }
    db.prepare("DELETE FROM jams WHERE id = ?").run(jamId);
});

const storeSnapshot = db.transaction((jamId: string, fileId: string, hash: string, gzipped: Buffer, size: number) => {
    const current = getPointer.get(jamId, fileId) as { hash: string } | undefined;
    if (current?.hash === hash) return;

    const before = jamStorage(jamId).totalBytes;
    const now = Date.now();
    insertOrBumpBlob.run(hash, gzipped, gzipped.length, size);
    insertSnapshotVersion.run(jamId, fileId, hash, now, jamId, fileId);
    upsertPointer.run(jamId, fileId, hash, now);

    let after = jamStorage(jamId).totalBytes;
    if (after > MAX_JAM_BYTES) after -= dropReplacedVersions(jamId, after - MAX_JAM_BYTES);
    if (after > MAX_JAM_BYTES && after > before) throw new JamFullError();
});

type Peer = { send(d: any): void };

interface SnapshotInfo { hash: string, size: number };

interface JamRoom {
    tree: Y.Doc,
    clients: Map<number, string>,
    files: Map<string, TreeEntry & { path: string }>;
    live: Map<string, LiveFile>;
    snapshots: Map<string, SnapshotInfo>;
    peers: Set<Peer>;
    purged: Set<string>;
    cursorTimer?: NodeJS.Timeout;
}

const rooms = new Map<string, JamRoom>();

function treePaths(room: JamRoom): Y.Map<unknown> {
    return room.tree.getMap<unknown>("paths");
}

function indexTree(room: JamRoom) {
    room.files = new Map();
    for (const [path, entry] of treePaths(room).entries()) {
        if (isTreeEntry(entry) && !room.files.has(entry.id)) room.files.set(entry.id, { ...entry, path });
    }
}

function sanitizeTree(room: JamRoom): boolean {
    const paths = treePaths(room);
    const owners = new Set<string>();
    const drop: string[] = [];
    for (const path of [...paths.keys()].sort()) {
        const entry = paths.get(path);
        if (!isSafePath(path) || isAlwaysLocal(path) || !isTreeEntry(entry) || owners.has(entry.id)) drop.push(path);
        else owners.add(entry.id);
    }
    if (drop.length) room.tree.transact(() => { for (const path of drop) paths.delete(path); }, "server");
    return drop.length > 0;
}

function purgeFile(jamId: string, room: JamRoom, fileId: string) {
    if (room.live.delete(fileId)) room.purged.add(fileId);
    room.snapshots.delete(fileId);
    deleteLive.run(jamId, fileId);
    deletePointer.run(jamId, fileId);
}

function reviveLive(jamId: string, room: JamRoom, fileId: string) {
    flushLog();
    const rows = updatesBetween.all(jamId, fileId, 0, Number.MAX_SAFE_INTEGER) as { seq: number; payload: Buffer }[];
    if (rows.length === 0) return;
    const update = Y.mergeUpdates(rows.map((row) => new Uint8Array(row.payload)));
    room.live.set(fileId, { state: update, pending: [], seq: rows.at(-1)!.seq, dirty: true, sinceCheckpoint: 0 });
    const msg = JSON.stringify({ type: "update", id: fileId, update: Buffer.from(update).toString("base64") });
    for (const p of room.peers) p.send(msg);
}

function watchTree(jamId: string, room: JamRoom) {
    const paths = treePaths(room);
    paths.observe((event, trans) => {
        const before = room.files;
        indexTree(room);
        const userId = connectionUser.get(trans.origin as object)?.id ?? null;

        const removed = new Map<string, string>();
        for (const [path, change] of event.changes.keys) {
            if (change.action !== "add" && isTreeEntry(change.oldValue)) removed.set(change.oldValue.id, path);
            const entry = paths.get(path);
            if (change.action === "delete" || !isTreeEntry(entry)) continue;
            const from = removed.get(entry.id) ?? before.get(entry.id)?.path;
            if (from !== undefined && from !== path) logEvent(jamId, entry.id, userId, "rename", null, { meta: { from, to: path }, path });
            else if (!before.has(entry.id)) logEvent(jamId, entry.id, userId, "create", null, { meta: { path, kind: entry.kind }, path });
            if (entry.kind === "live" && room.purged.delete(entry.id)) reviveLive(jamId, room, entry.id);
        }
        for (const [fileId, path] of removed) {
            if (room.files.has(fileId)) continue;
            logEvent(jamId, fileId, userId, "delete", null, { meta: { path }, path });
            if (userId) announceDeleted(jamId, room, userId, path);
            commentsGone(jamId, room, fileId, path);
            purgeFile(jamId, room, fileId);
        }
    });

    room.tree.on("update", (update: Uint8Array, origin: unknown) => {
        persistTree(jamId, room.tree);
        logEvent(jamId, "tree", connectionUser.get(origin as object)?.id ?? null, "tree", Buffer.from(update), { clientId: onlyClient(update) });
        const msg = JSON.stringify({ type: "tree", update: Buffer.from(update).toString("base64") });
        for (const p of room.peers) if (p !== origin) p.send(msg);
    });
}

function loadRoom(jamId: string): JamRoom {
    let room = rooms.get(jamId);
    if (room) return room;

    room = { tree: new Y.Doc(), clients: new Map(), files: new Map(), live: new Map(), snapshots: new Map(), peers: new Set(), purged: new Set() };
    for (const row of clientsOf.all(jamId) as { client_id: number; user_id: string }[]) room.clients.set(row.client_id, row.user_id);
    const saved = getTree.get(jamId) as { state: Buffer } | undefined;
    if (saved) Y.applyUpdate(room.tree, saved.state);
    indexTree(room);

    for (const row of db.prepare("SELECT file_id, state, seq FROM live_docs WHERE jam_id = ?").all(jamId) as { file_id: string; state: Buffer, seq: number }[]) {
        if (room.files.get(row.file_id)?.kind !== "live") {
            deleteLive.run(jamId, row.file_id);
            continue;
        }
        room.live.set(row.file_id, { state: new Uint8Array(row.state), pending: [], seq: row.seq, dirty: false, sinceCheckpoint: 0 });
    }
    for (const [fileId, entry] of room.files) {
        if (entry.kind !== "live") continue;
        const file = room.live.get(fileId) ?? { state: EMPTY_UPDATE, pending: [], seq: 0, dirty: false, sinceCheckpoint: 0 };
        for (const row of updatesBetween.all(jamId, fileId, file.seq, Number.MAX_SAFE_INTEGER) as { seq: number; payload: Buffer }[]) {
            file.pending.push(new Uint8Array(row.payload));
            file.seq = row.seq;
            file.dirty = true;
        }
        file.sinceCheckpoint = (updatesSinceCheckpoint.get(jamId, fileId, jamId, fileId) as { n: number }).n;
        if (file.dirty) console.log(`room ${jamId}: recovered ${file.pending.length} unsaved update(s) for ${entry.path}`);
        if (room.live.has(fileId) || file.dirty) room.live.set(fileId, file);
    }
    for (const row of db.prepare(
        "SELECT s.file_id as file_id, s.hash as hash, b.size as size FROM snapshots s JOIN blobs b ON b.hash = s.hash WHERE s.jam_id = ?"
    ).all(jamId) as { file_id: string; hash: string; size: number | null }[]) {
        if (room.files.get(row.file_id)?.kind !== "snapshot") {
            deletePointer.run(jamId, row.file_id);
            continue;
        }
        room.snapshots.set(row.file_id, { hash: row.hash, size: row.size ?? 0 });
    }

    watchTree(jamId, room);
    sanitizeTree(room);
    rooms.set(jamId, room);
    console.log(`room ${jamId} loaded: ${room.files.size} file(s), ${room.live.size} live doc(s), ${room.snapshots.size} snapshot(s)`);
    return room;
}

const clientsOf = db.prepare("SELECT client_id, user_id FROM clients WHERE jam_id = ?");
const insertClient = db.prepare("INSERT INTO clients (jam_id, client_id, user_id, created_at) VALUES (?, ?, ?, ?)");

function allocateClientId(jamId: string, room: JamRoom, userId: string): number {
    const used = new Set<number>([...room.clients.keys(), room.tree.clientID]);
    for (const clientId of Y.decodeStateVector(Y.encodeStateVector(room.tree)).keys()) used.add(clientId);
    for (const file of room.live.values()) {
        for (const clientId of Y.decodeStateVector(Y.encodeStateVectorFromUpdate(currentState(file))).keys()) used.add(clientId);
    }
    let clientId = 0;
    while (clientId === 0 || used.has(clientId)) clientId = randomBytes(4).readUint32BE();
    insertClient.run(jamId, clientId, userId, Date.now());
    room.clients.set(clientId, userId);
    return clientId;
}

function authoredBy(room: JamRoom, userId: string, update: Uint8Array): boolean {
    for (const clientId of Y.parseUpdateMeta(update).from.keys()) {
        if (room.clients.get(clientId) !== userId) return false;
    }
    return true;
}

function liveFile(room: JamRoom, fileId: string): LiveFile {
    let file = room.live.get(fileId);
    if (!file) {
        file = { state: EMPTY_UPDATE, pending: [], seq: 0, dirty: false, sinceCheckpoint: 0 };
        room.live.set(fileId, file);
    }
    return file;
}

function saveRoom(jamId: string, room: JamRoom) {
    for (const [fileId, file] of room.live) {
        if (!file.dirty) continue;
        const state = Buffer.from(currentState(file));
        upsertLive.run(jamId, fileId, state, file.seq, Date.now());
        if (file.sinceCheckpoint >= 100) {
            insertCheckpoint.run(jamId, fileId, file.seq, state, Date.now());
            file.sinceCheckpoint = 0;
        }
        file.dirty = false;
    }
}

function saveAll() {
    flushLog();
    db.transaction(() => {
        for (const [jamId, room] of rooms) saveRoom(jamId, room);
    })();
}

every(5000, saveAll);

function replay(jamId: string, fileId: string, seq: number): { seq: number; text: string } {
    flushLog();
    const checkpoint = latestCheckpoint.get(jamId, fileId, seq) as { seq: number; state: Buffer } | undefined;
    const rows = updatesBetween.all(jamId, fileId, checkpoint?.seq ?? 0, seq) as { seq: number; payload: Buffer }[];
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.mergeUpdates([checkpoint?.state ?? EMPTY_UPDATE, ...rows.map((r) => new Uint8Array(r.payload))]))
    return { seq: rows.at(-1)?.seq ?? checkpoint?.seq ?? 0, text: doc.getText("content").toString() };
}

const updatesBetween = db.prepare("SELECT seq, payload FROM edit_log WHERE jam_id = ? AND doc_id = ? AND kind = 'update' AND seq > ? AND seq <= ? ORDER BY seq");
const updatesSinceCheckpoint = db.prepare("SELECT COUNT(*) as n FROM edit_log WHERE jam_id = ? AND doc_id = ? AND kind = 'update' AND seq > COALESCE((SELECT MAX(seq) FROM checkpoints WHERE jam_id = ? AND file_id = ?), 0)");
const insertCheckpoint = db.prepare("INSERT OR REPLACE INTO checkpoints (jam_id, file_id, seq, state, created_at) VALUES (?, ?, ?, ?, ?)");
const latestCheckpoint = db.prepare("SELECT seq, state FROM checkpoints WHERE jam_id = ? AND file_id = ? AND seq <= ? ORDER BY seq DESC LIMIT 1");

const connectionUser = new Map<object, User>();

function publicProfile({ id, name, color, avatar, picture }: User) {
    return { id, name, color, avatar, picture };
}

function onlineUsers(room: JamRoom) {
    const seen = new Map<string, ReturnType<typeof publicProfile>>();
    for (const p of room.peers) {
        const u = connectionUser.get(p);
        if (u && !seen.has(u.id)) seen.set(u.id, publicProfile(u));
    }
    return [...seen.values()];
}

function broadcastPresence(jamId: string) {
    const room = rooms.get(jamId);
    if (!room) return;
    const jam = getJamById.get(jamId) as Jam;
    const msg = JSON.stringify({
        type: "presence",
        online: onlineUsers(room),
        members: membersOf.all(jamId),
        jam: { name: jam.name, inviteCode: jam.invite_code, locked: !!jam.locked, defaultRole: jam.default_role },
    });
    for (const p of room.peers) p.send(msg);
}

interface ChatMessage { id: number; userId: string; body: string; system: number; at: number };
const MAX_CHAT_MESSAGES = 1000;
const MAX_CHAT_LENGTH = 2000;
const CHAT_BURST = 10;
const CHAT_BURST_MS = 10_000;
const DELETED_BATCH_MS = 2000;
const MAX_HISTORY_BYTES = 1024 * 1024;
const chatTimes = new Map<string, number[]>();
every(60_000, () => {
    for (const [key, times] of chatTimes) if (Date.now() - times.at(-1)! > CHAT_BURST_MS) chatTimes.delete(key);
});

const insertChat = db.prepare("INSERT INTO chat (jam_id, user_id, body, system, created_at) VALUES (?, ?, ?, ?, ?)");
const trimChat = db.prepare("DELETE FROM chat WHERE jam_id = ? AND id <= (SELECT id FROM chat WHERE jam_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)");
const chatOf = db.prepare("SELECT id, user_id AS userId, body, system, created_at AS at FROM chat WHERE jam_id = ? ORDER BY id");
const lastChatOf = db.prepare("SELECT user_id AS userId, body, system FROM chat WHERE jam_id = ? ORDER BY id DESC LIMIT 1");
const chattersOf = db.prepare("SELECT id, name, color, avatar, picture FROM users WHERE id IN (SELECT user_id FROM chat WHERE jam_id = ?)");

const saveChat = db.transaction((jamId: string, userId: string, body: string, system: number, at: number) => {
    const id = Number(insertChat.run(jamId, userId, body, system, at).lastInsertRowid);
    trimChat.run(jamId, jamId, MAX_CHAT_MESSAGES);
    return id;
});

function chatHistory(jamId: string): ChatMessage[] {
    const messages = chatOf.all(jamId) as ChatMessage[];
    let bytes = 0;
    const lastLeftOut = messages.findLastIndex((message) => (bytes += Buffer.byteLength(JSON.stringify(message.body))) > MAX_HISTORY_BYTES);
    return messages.slice(lastLeftOut + 1);
}

function postChat(jamId: string, userId: string, body: string, system = false) {
    const user = getUserById.get(userId) as User | undefined;
    if (!user || !getJamById.get(jamId)) return;
    const at = Date.now();
    const message: ChatMessage = { id: saveChat(jamId, userId, body, Number(system), at), userId, body, system: Number(system), at };
    const msg = JSON.stringify({ type: "chat", messages: [message], people: [publicProfile(user)] });
    for (const p of rooms.get(jamId)?.peers ?? []) p.send(msg);
}

function announce(jamId: string, userId: string, what: string) {
    const last = lastChatOf.get(jamId) as Pick<ChatMessage, "userId" | "body" | "system"> | undefined;
    if (last?.system && last.userId === userId && last.body === what) return;
    postChat(jamId, userId, what, true);
}

const deletedPaths = new Map<string, Set<string>>();

function announceDeleted(jamId: string, room: JamRoom, userId: string, path: string) {
    const key = `${jamId} ${userId}`;
    const waiting = deletedPaths.get(key);
    if (waiting) {
        waiting.add(path);
        return;
    }
    const deleted = new Set([path]);
    deletedPaths.set(key, deleted);
    setTimeout(() => {
        deletedPaths.delete(key);
        const gone = [...deleted].filter((p) => !treePaths(room).has(p));
        if (gone.length === 0) return;
        try {
            announce(jamId, userId, gone.length === 1 ? `deleted ${gone[0]}` : `deleted ${gone.length} files`);
        } catch (err) {
            console.error("couldn't save a chat message:", err);
        }
    }, DELETED_BATCH_MS);
}

function whyCantChat(jamId: string, userId: string, body: unknown): string | null {
    if (typeof body !== "string" || !body.trim()) return "that message is empty";
    if (body.length > MAX_CHAT_LENGTH) return `messages can be at most ${MAX_CHAT_LENGTH} characters`;
    return whyTooFast(jamId, userId);
}

function whyTooFast(jamId: string, userId: string): string | null {
    const now = Date.now();
    const key = `${jamId} ${userId}`;
    const recent = (chatTimes.get(key) ?? []).filter((at) => now - at < CHAT_BURST_MS);
    if (recent.length >= CHAT_BURST) return "you're sending messages too fast, wait a few seconds";
    chatTimes.set(key, [...recent, now]);
    return null;
}

const MAX_QUOTE_LENGTH = 2000;
const MAX_COMMENT_BYTES = 2 * 1024 * 1024;
const MAX_COMMENT_BYTES_EACH = 256 * 1024;
const COMMENT_OVERHEAD_BYTES = 200;
const REACTION_BYTES = 40;
const MAX_REACTIONS_EACH = 10;

const THREAD_COLUMNS = "id, file_id AS file, start_at AS start, end_at AS end, quote, unique_code AS \"unique\", path, resolved";
const COMMENT_COLUMNS = "id, thread_id AS thread, user_id AS userId, body, created_at AS at, edited_at AS editedAt, (SELECT json_group_array(json_array(emoji, user_id)) FROM comment_reactions WHERE comment_id = comments.id) AS reactions";
const threadsOf = db.prepare(`SELECT ${THREAD_COLUMNS} FROM comment_threads WHERE jam_id = ? ORDER BY id`);
const commentsOf = db.prepare(`SELECT ${COMMENT_COLUMNS} FROM comments WHERE jam_id = ? ORDER BY id`);
const commentersOf = db.prepare("SELECT id, name, color, avatar, picture FROM users WHERE id IN (SELECT user_id FROM comments WHERE jam_id = ?)");
const getThread = db.prepare(`SELECT ${THREAD_COLUMNS} FROM comment_threads WHERE jam_id = ? AND id = ?`);
const getComment = db.prepare(`SELECT ${COMMENT_COLUMNS} FROM comments WHERE jam_id = ? AND id = ?`);
const insertThread = db.prepare("INSERT INTO comment_threads (jam_id, file_id, user_id, start_at, end_at, quote, unique_code) VALUES (?, ?, ?, ?, ?, ?, ?)");
const insertComment = db.prepare("INSERT INTO comments (jam_id, thread_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)");
const editComment = db.prepare("UPDATE comments SET body = ?, edited_at = ? WHERE id = ?");
const addReaction = db.prepare("INSERT OR IGNORE INTO comment_reactions (jam_id, comment_id, user_id, emoji) VALUES (?, ?, ?, ?)");
const reactionsBy = db.prepare("SELECT COUNT(*) AS n FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji != ?");
const removeReaction = db.prepare("DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ? AND emoji = ?");
const removeReactions = db.prepare("DELETE FROM comment_reactions WHERE comment_id = ?");
const removeComment = db.prepare("DELETE FROM comments WHERE id = ?");
const removeEmptyThread = db.prepare("DELETE FROM comment_threads WHERE id = ? AND NOT EXISTS (SELECT 1 FROM comments WHERE thread_id = comment_threads.id)");
const moveThread = db.prepare("UPDATE comment_threads SET file_id = ?, start_at = ?, end_at = ?, path = NULL WHERE id = ?");
const rememberPath = db.prepare("UPDATE comment_threads SET path = ? WHERE jam_id = ? AND file_id = ?");
const threadsIn = db.prepare(`SELECT ${THREAD_COLUMNS} FROM comment_threads WHERE jam_id = ? AND file_id = ?`);
const resolveThread = db.prepare("UPDATE comment_threads SET resolved = ? WHERE id = ?");
const commentBytes = db.prepare(`
    SELECT COALESCE(SUM(bytes), 0) AS everyone, COALESCE(SUM(CASE WHEN user_id = ? THEN bytes END), 0) AS mine FROM (
        SELECT user_id, LENGTH(CAST(body AS BLOB)) + ${COMMENT_OVERHEAD_BYTES} AS bytes FROM comments WHERE jam_id = ?
        UNION ALL
        SELECT user_id, LENGTH(CAST(quote AS BLOB)) + ${COMMENT_OVERHEAD_BYTES} AS bytes FROM comment_threads WHERE jam_id = ?
        UNION ALL
        SELECT user_id, ${REACTION_BYTES} AS bytes FROM comment_reactions WHERE jam_id = ?
    )
`);

interface CommentThread { id: number; file: string; start: string; end: string; quote: string; unique: number; path: string | null; resolved: number };
interface Comment { id: number; thread: number; userId: string; body: string; at: number; editedAt: number | null; reactions: string };

function forClient(comment: Comment) {
    return { ...comment, reactions: JSON.parse(comment.reactions) as [emoji: string, userId: string][] };
}

const startThread = db.transaction((jamId: string, userId: string, thread: Omit<CommentThread, "id" | "path" | "resolved">, body: string) => {
    const id = Number(insertThread.run(jamId, thread.file, userId, thread.start, thread.end, thread.quote, thread.unique).lastInsertRowid);
    return { id, comment: Number(insertComment.run(jamId, id, userId, body, Date.now()).lastInsertRowid) };
});

const deleteComment = db.transaction((comment: Comment) => {
    removeReactions.run(comment.id);
    removeComment.run(comment.id);
    removeEmptyThread.run(comment.thread);
});

function withoutControlCharacters(text: string): string {
    return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

function commentsGone(jamId: string, room: JamRoom, fileId: string, path: string) {
    if (rememberPath.run(path, jamId, fileId).changes === 0) return;
    const msg = JSON.stringify({ type: "comments", threads: threadsIn.all(jamId, fileId), comments: [], people: [] });
    for (const p of room.peers) p.send(msg);
}

function whyNoRoom(jamId: string, userId: string, text: string): string | null {
    const used = commentBytes.get(userId, jamId, jamId, jamId) as { everyone: number; mine: number };
    const adding = Buffer.byteLength(text);
    if (used.mine + adding > MAX_COMMENT_BYTES_EACH) return "you have too many comments in this jam, delete some old ones first";
    if (used.everyone + adding > MAX_COMMENT_BYTES) return "this jam has too many comments, delete some old ones first";
    return null;
}

function changeComments(jamId: string, room: JamRoom, user: User, msg: any): string | null {
    const tell = ({ comments = [], ...change }: { threads?: unknown[]; comments?: unknown[]; gone?: number }) => {
        const out = JSON.stringify({ type: "comments", threads: [], comments: (comments as Comment[]).map(forClient), people: [publicProfile(user)], ...change });
        for (const p of room.peers) p.send(out);
    };
    const thread = Number.isSafeInteger(msg.thread) ? getThread.get(jamId, msg.thread) as CommentThread | undefined : undefined;
    const comment = Number.isSafeInteger(msg.id) ? getComment.get(jamId, msg.id) as Comment | undefined : undefined;

    const located = [msg.start, msg.end].every((position) => typeof position === "string" && RELATIVE_POSITION.test(position))
        && typeof msg.file === "string" && room.files.get(msg.file)?.kind === "live";

    if (msg.action === "move") {
        if (!thread || !located || msg.was !== thread.start || whyCantEdit(jamId, user.id)) return null;
        moveThread.run(msg.file, msg.start, msg.end, thread.id);
        tell({ threads: [getThread.get(jamId, thread.id)] });
        return null;
    }

    if (msg.action === "resolve") {
        if (!thread) return "that comment was deleted";
        const refused = whyTooFast(jamId, user.id);
        if (refused) return refused;
        resolveThread.run(Number(!!msg.resolved), thread.id);
        tell({ threads: [getThread.get(jamId, thread.id)] });
        return null;
    }

    if (msg.action === "react") {
        if (!comment) return "that comment was deleted";
        if (typeof msg.emoji !== "string" || !isSingleEmoji(msg.emoji)) return "reactions must be a single emoji";
        const refused = whyTooFast(jamId, user.id) ?? (msg.on ? whyNoRoom(jamId, user.id, "") : null);
        if (refused) return refused;
        const { n } = reactionsBy.get(comment.id, user.id, msg.emoji) as { n: number };
        if (msg.on && n >= MAX_REACTIONS_EACH) return `you can add at most ${MAX_REACTIONS_EACH} reactions to a comment`;
        if (msg.on) addReaction.run(jamId, comment.id, user.id, msg.emoji);
        else removeReaction.run(comment.id, user.id, msg.emoji);
        tell({ comments: [getComment.get(jamId, comment.id)] });
        return null;
    }

    if (msg.action === "delete") {
        if (!comment) return "that comment was already deleted";
        const role = (membershipOf.get(jamId, user.id) as { role: string } | undefined)?.role;
        if (comment.userId !== user.id && role !== "owner") return "you can only delete your own comments";
        deleteComment(comment);
        tell({ gone: comment.id });
        return null;
    }

    if (msg.action !== "add" && msg.action !== "edit") return "that isn't something you can do to a comment";
    const body = typeof msg.body === "string" ? withoutControlCharacters(msg.body).trim() : msg.body;
    const refused = whyCantChat(jamId, user.id, body);
    if (refused) return refused;

    if (msg.action === "edit") {
        if (!comment) return "that comment was deleted";
        if (comment.userId !== user.id) return "you can only edit your own comments";
        const full = Buffer.byteLength(body) > Buffer.byteLength(comment.body) ? whyNoRoom(jamId, user.id, body) : null;
        if (full) return full;
        editComment.run(body, Date.now(), comment.id);
        tell({ comments: [getComment.get(jamId, comment.id)] });
        return null;
    }

    if (msg.thread !== undefined) {
        if (!thread) return "that comment was deleted";
        const full = whyNoRoom(jamId, user.id, body);
        if (full) return full;
        const { lastInsertRowid } = insertComment.run(jamId, thread.id, user.id, body, Date.now());
        tell({ comments: [getComment.get(jamId, lastInsertRowid)] });
        return null;
    }

    if (!located || typeof msg.quote !== "string" || msg.quote.length > MAX_QUOTE_LENGTH) return "that comment isn't attached to any code in this jam";
    const quote = withoutControlCharacters(msg.quote);
    const full = whyNoRoom(jamId, user.id, body + quote);
    if (full) return full;
    const added = startThread(jamId, user.id, { file: msg.file, start: msg.start, end: msg.end, quote, unique: Number(msg.unique === true) }, body);
    tell({ threads: [getThread.get(jamId, added.id)], comments: [getComment.get(jamId, added.comment)] });
    return null;
}

interface Cursor { client: number; file: string | null; anchor?: string; head?: string; following?: string; movedAt: number };
const connectionCursor = new Map<object, Cursor>();
const CURSOR_BATCH_MS = 50;
const MAX_CURSOR_BACKLOG = 1024 * 1024;
const USER_ID = /^[0-9a-f]{16}$/;
const RELATIVE_POSITION = /^[A-Za-z0-9+/]{1,100}={0,2}$/;

function broadcastCursors(jamId: string) {
    const room = rooms.get(jamId);
    if (!room || room.cursorTimer) return;
    room.cursorTimer = setTimeout(() => {
        room.cursorTimer = undefined;
        const cursors = [];
        for (const p of room.peers) {
            const cursor = connectionCursor.get(p);
            if (cursor?.file) cursors.push({ ...cursor, userId: connectionUser.get(p)?.id });
        }
        const msg = JSON.stringify({ type: "cursors", cursors });
        for (const p of room.peers) if (socketOf(p as WSContext).bufferedAmount < MAX_CURSOR_BACKLOG) p.send(msg);
    }, CURSOR_BATCH_MS);
}

function broadcastProfile(userId: string) {
    for (const { jam_id } of membershipsOf.all(userId) as { jam_id: string }[]) broadcastPresence(jam_id);
}

function sendNotMember(ws: WSContext, jamId: string, userId: string) {
    const banned = !!isBanned.get(jamId, userId);
    ws.send(JSON.stringify({ type: "error", code: "not_a_member", message: banned ? "you're banned from this jam" : "you're not in this jam", banned }));
}

const ROLE_CHANGED = 4002;

function disconnectMember(jamId: string, userId: string, newRole?: string) {
    for (const [ws, jam] of connectionJam) {
        if (jam !== jamId || connectionUser.get(ws)?.id !== userId) continue;
        connectionJam.delete(ws);
        rooms.get(jamId)?.peers.delete(ws);
        if (newRole) {
            ws.close(ROLE_CHANGED, newRole);
            continue;
        }
        sendNotMember(ws, jamId, userId);
        ws.close(4001, "removed");
    }
    broadcastPresence(jamId);
    broadcastCursors(jamId);
    dropRoomIfEmpty(jamId);
}

function dropRoomIfEmpty(jamId: string) {
    const room = rooms.get(jamId);
    if (room && room.peers.size === 0) {
        flushLog();
        saveRoom(jamId, room);
        rooms.delete(jamId);
        console.log(`room ${jamId} emptied, dropped from memory`);
    }
}

const MIN_PROTOCOL = 4;
const MIN_VIEWER_PROTOCOL = 5;
const ALWAYS_LOCAL = new Set(["node_modules", ".git", ".vscode", ".jamboree"]);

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

function clientIp(c: Context): string {
    const direct = getConnInfo(c).remote.address ?? "unknown";
    const fromThisMachine = direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
    return (fromThisMachine && c.req.header("cf-connecting-ip")) || direct;
}

function rateLimit(limit: number, windowMs: number): MiddlewareHandler {
    const hits = new Map<string, { count: number; resetAt: number }>();
    setInterval(() => {
        const now = Date.now();
        for (const [ip, hit] of hits) if (hit.resetAt <= now) hits.delete(ip);
    }, windowMs).unref();

    return async (c, next) => {
        const now = Date.now();
        const ip = clientIp(c);
        let hit = hits.get(ip);
        if (!hit || hit.resetAt <= now) {
            hit = { count: 0, resetAt: now + windowMs };
            hits.set(ip, hit);
        }
        hit.count++;
        if (hit.count > limit) {
            const wait = Math.ceil((hit.resetAt - now) / 1000);
            return c.json({ error: "too many tries, wait a few minutes and try again" }, 429, { "retry-after": String(wait) });
        }
        await next();
    };
}

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_MEMBERS = 16;
const MAX_OWNED_JAMS = 10;
const MAX_GUEST_JAMS = 3;
app.use(bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError: (c) => c.json({ error: "that's too big" }, 413) }));

const joinLimit = rateLimit(30, 10 * 60000);
app.use("/auth/guest", rateLimit(20, 60 * 60000));
app.use("/jams/join", joinLimit);
app.use("/invites/*", joinLimit);

app.post("/auth/guest", async (c) => {
    const body = await c.req.json().catch(() => null) ?? {};
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 32) : "Guest";
    const id = randomBytes(8).toString("hex");
    const color = randomFrom(COLORS);
    const avatar = randomFrom(EMOJIS);
    const now = Date.now();
    insertUser.run(id, name, color, avatar, now);

    const token = randomToken();
    insertSession.run(hashToken(token), id, now, now);

    return c.json({ userId: id, token, name, color, avatar, picture: null, github: null });
});

app.post("/auth/github", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const body = await c.req.json().catch(() => null) ?? {};
    if (typeof body.accessToken !== "string" || !body.accessToken || body.accessToken.length > 512) {
        return c.json({ error: "accessToken is required" }, 400);
    }

    const gh = await fetchGithubUser(body.accessToken);
    if (gh === "unreachable") return c.json({ error: "couldn't reach GitHub, try again in a bit" }, 502);
    if (gh === "rejected") return c.json({ error: "GitHub didn't accept that sign-in" }, 401);

    const linkedId = (getGithubIdOf.get(user.id) as { github_id: number | null }).github_id;
    if (linkedId !== null && linkedId !== gh.id) {
        return c.json({ error: "this profile is already linked to a different GitHub account" }, 409);
    }

    let finalId = user.id;
    let merged = false;
    const oldMemberships = membershipsOf.all(user.id) as { jam_id: string; role: string }[];
    if (linkedId === null) {
        const githubPicture = getUserByGithubId.get(gh.id) ? null : await fetchGithubPicture(gh.id);
        const existing = getUserByGithubId.get(gh.id) as { id: string } | undefined;
        if (existing) {
            mergeUsers(user.id, existing.id);
            finalId = existing.id;
            merged = true;
        } else {
            const name = user.name === "Guest" ? (gh.name ?? gh.login).slice(0, 32) : user.name;
            linkGithub.run(gh.id, gh.login, name, user.id);
            if (githubPicture) setUserPicture(user.id, githubPicture);
        }
    }
    setGithubLogin.run(gh.login, finalId);

    const updated = getUserById.get(finalId) as User;
    for (const [conn, u] of connectionUser) {
        if (u.id === user.id || u.id === finalId) connectionUser.set(conn, updated);
    }
    if (merged) {
        for (const { jam_id } of bansOfUser.all(finalId) as { jam_id: string }[]) disconnectMember(jam_id, finalId);
        for (const { jam_id, role } of oldMemberships) {
            const now = membershipOf.get(jam_id, finalId) as { role: string } | undefined;
            if (now && now.role !== role) disconnectMember(jam_id, finalId, now.role);
        }
    }
    broadcastProfile(finalId);

    return c.json({ user: updated, merged });
});

app.post("/auth/logout", (c) => {
    const auth = c.req.header("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    if (token) deleteSession.run(hashToken(token));
    return c.json({ ok: true });
});

app.get("/me", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    return c.json(user);
});

app.patch("/me", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const body = await c.req.json().catch(() => null) ?? {};
    let { name, color, avatar } = user;

    if (body.name !== undefined) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 32) {
            return c.json({ error: "name must be 1-32 characters" }, 400);
        }
        name = body.name.trim();
    }
    if (body.color !== undefined) {
        if (typeof body.color !== "string" || !HEX_COLOR.test(body.color)) {
            return c.json({ error: "color must look like #61afef" }, 400);
        }
        color = body.color.toLowerCase();
    }
    if (body.avatar !== undefined) {
        if (typeof body.avatar !== "string" || !isSingleEmoji(body.avatar.trim())) {
            return c.json({ error: "avatar must be a single emoji" }, 400);
        }
        avatar = body.avatar.trim();
    }

    let picture: Picture | null | undefined;
    if (body.picture === null) {
        picture = null;
    } else if (body.picture === "github") {
        const githubId = (getGithubIdOf.get(user.id) as { github_id: number | null }).github_id;
        if (githubId === null) return c.json({ error: "sign in with GitHub to use your GitHub picture" }, 400);
        picture = await fetchGithubPicture(githubId);
        if (!picture) return c.json({ error: "couldn't get your GitHub picture, try again in a bit" }, 502);
    } else if (body.picture !== undefined) {
        const parsed = pictureFromDataUrl(body.picture);
        if (typeof parsed === "string") return c.json({ error: parsed }, 400);
        picture = parsed;
    }

    updateUser.run(name, color, avatar, user.id);
    if (picture !== undefined) setUserPicture(user.id, picture);
    const updated = getUserById.get(user.id) as User;

    for (const [conn, u] of connectionUser) {
        if (u.id === user.id) connectionUser.set(conn, updated);
    }
    broadcastProfile(user.id);

    return c.json(updated);
});

app.get("/pictures/:hash", (c) => {
    const hash = c.req.param("hash");
    const row = /^[0-9a-f]{64}$/.test(hash) ? getPictureByHash.get(hash) as Picture | undefined : undefined;
    if (!row) return c.json({ error: "no such picture" }, 404);
    return c.body(new Uint8Array(row.data), 200, {
        "content-type": row.mime,
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "cross-origin",
    });
});

app.get("/jams", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const rows = listMyJams.all(user.id) as { id: string; name: string; invite_code: string; role: string; created_at: number; last_active: number }[];
    return c.json(rows.map((r) => {
        const room = rooms.get(r.id);
        return {
            jamId: r.id,
            name: r.name,
            inviteCode: r.invite_code,
            role: r.role,
            lastActive: r.last_active,
            online: room ? onlineUsers(room).map((u) => u.name) : [],
        };
    }));
});

app.post("/jams", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const owned = (ownedJamCount.get(user.id) as { n: number }).n;
    if (owned >= MAX_OWNED_JAMS) return c.json({ error: `you can only own ${MAX_OWNED_JAMS} jams` }, 403);
    if (!user.github && owned >= MAX_GUEST_JAMS) {
        return c.json({ error: `guests can only own ${MAX_GUEST_JAMS} jams, sign in with GitHub to get ${MAX_OWNED_JAMS}` }, 403);
    }
    if (diskIsLow()) return c.json({ error: "the server is almost out of space" }, 503);

    const body = await c.req.json().catch(() => null) ?? {};
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : "Untitled Jam";
    const id = randomBytes(8).toString("hex");

    const inviteCode = unusedInviteCode();
    const now = Date.now();
    insertJam.run(id, name, user.id, inviteCode, now);
    insertMember.run(id, user.id, "owner", now);
    return c.json({ jamId: id, name, inviteCode });
});

app.get("/invites/:code", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const jam = getJamByCode.get(c.req.param("code").trim().toLowerCase()) as Jam | undefined;
    if (!jam) return c.json({ error: "invalid code" }, 404);
    return c.json({ jamId: jam.id, name: jam.name, inviteCode: jam.invite_code });
});

app.post("/jams/join", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);

    const body = await c.req.json().catch(() => null) ?? {};
    const code = typeof body.code === "string" ? body.code.trim().toLowerCase() : "";
    const jam = getJamByCode.get(code) as Jam | undefined;
    if (!jam) return c.json({ error: "invalid invite code" }, 404);

    const isNew = !membershipOf.get(jam.id, user.id);
    if (isNew) {
        if (isBanned.get(jam.id, user.id)) return c.json({ error: "you're banned from that jam" }, 403);
        if (jam.locked) return c.json({ error: "that jam is locked, ask the owner to unlock it" }, 403);
        if ((memberCount.get(jam.id) as { n: number }).n >= MAX_MEMBERS) return c.json({ error: "that jam is full" }, 403);
    }
    insertMember.run(jam.id, user.id, jam.default_role, Date.now());
    broadcastPresence(jam.id);
    if (isNew) announce(jam.id, user.id, "joined");
    return c.json({ jamId: jam.id, name: jam.name, inviteCode: jam.invite_code });
});

app.delete("/jams/:id/members/me", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    const me = membershipOf.get(jamId, user.id) as { role: string } | undefined;
    if (!me) return c.json({ error: "no such jam" }, 404);
    if (me.role === "owner") return c.json({ error: "you own this jam, so you can't leave it" }, 403);

    removeMember.run(jamId, user.id);
    disconnectMember(jamId, user.id);
    announce(jamId, user.id, "left");
    return c.json({ ok: true });
});

const ownerOnly: MiddlewareHandler<{ Variables: { body: any } }> = async (c, next) => {
    c.set("body", await c.req.json().catch(() => null) ?? {});
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const me = membershipOf.get(c.req.param("id"), user.id) as { role: string } | undefined;
    if (!me) return c.json({ error: "no such jam" }, 404);
    if (me.role !== "owner") return c.json({ error: "only the owner can do that" }, 403);
    await next();
};

app.delete("/jams/:id/members/:userId", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const userId = c.req.param("userId");
    const member = membershipOf.get(jamId, userId) as { role: string } | undefined;
    if (!member) return c.json({ error: "they're not in this jam" }, 404);
    if (member.role === "owner") return c.json({ error: "you can't remove the owner" }, 403);

    const ban = c.req.query("ban") === "1";
    kickMember(jamId, userId, ban);
    disconnectMember(jamId, userId);
    announce(jamId, userId, ban ? "was banned" : "was kicked");
    return c.json({ ok: true });
});

app.patch("/jams/:id/members/:userId", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const userId = c.req.param("userId");
    const body = c.get("body");
    if (!GIVEN_ROLES.has(body.role)) return c.json({ error: "role must be editor or viewer" }, 400);
    const member = membershipOf.get(jamId, userId) as { role: string } | undefined;
    if (!member) return c.json({ error: "they're not in this jam" }, 404);
    if (member.role === "owner") return c.json({ error: "you can't change the owner's role" }, 403);

    if (member.role !== body.role) {
        setRole.run(body.role, jamId, userId);
        disconnectMember(jamId, userId, body.role);
    }
    return c.json({ ok: true });
});

app.get("/jams/:id/bans", ownerOnly, (c) => c.json(bansOfJam.all(c.req.param("id"))));

app.delete("/jams/:id/bans/:userId", ownerOnly, (c) => {
    removeBan.run(c.req.param("id"), c.req.param("userId"));
    return c.json({ ok: true });
});

app.patch("/jams/:id", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const body = c.get("body");
    const jam = getJamById.get(jamId) as Jam;
    const { name = jam.name, locked = !!jam.locked, defaultRole = jam.default_role } = body;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) return c.json({ error: "name must be 1-100 characters" }, 400);
    if (typeof locked !== "boolean") return c.json({ error: "locked must be true or false" }, 400);
    if (!GIVEN_ROLES.has(defaultRole)) return c.json({ error: "defaultRole must be editor or viewer" }, 400);

    updateJam.run(name.trim(), Number(locked), defaultRole, jamId);
    broadcastPresence(jamId);
    return c.json({ ok: true });
});

app.delete("/jams/:id", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const { name } = userFromRequest(c) as User;
    flushLog();
    deleteJam(jamId);
    rooms.delete(jamId);
    for (const [ws, jam] of connectionJam) {
        if (jam !== jamId) continue;
        connectionJam.delete(ws);
        ws.send(JSON.stringify({ type: "error", code: "no_such_jam", message: "this jam was deleted", deletedBy: name }));
        ws.close(4001, "deleted");
    }
    console.log(`jam ${jamId} deleted by its owner`);
    return c.json({ ok: true });
});

app.post("/jams/:id/owner", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const body = c.get("body");
    const userId = typeof body.userId === "string" ? body.userId : "";
    const member = membershipOf.get(jamId, userId) as { role: string } | undefined;
    if (!member) return c.json({ error: "they're not in this jam" }, 404);
    if (member.role === "owner") return c.json({ error: "they already own this jam" }, 400);

    const user = getUserById.get(userId) as User;
    const limit = user.github ? MAX_OWNED_JAMS : MAX_GUEST_JAMS;
    if ((ownedJamCount.get(userId) as { n: number }).n >= limit) {
        return c.json({ error: `they already own ${limit} jams, so they can't take another` }, 403);
    }

    transferJam(jamId, userId);
    if (member.role === "viewer") disconnectMember(jamId, userId, "owner");
    else broadcastPresence(jamId);
    return c.json({ ok: true });
});

app.post("/jams/:id/invite", ownerOnly, (c) => {
    const jamId = c.req.param("id");
    const inviteCode = unusedInviteCode();
    setInviteCode.run(inviteCode, jamId);
    broadcastPresence(jamId);
    return c.json({ inviteCode });
});

app.get("/jams/:id/stats", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    if (!membershipOf.get(jamId, user.id)) return c.json({ error: "no such jam" }, 404);
    const liveFiles = (db.prepare("SELECT COUNT(*) as n FROM live_docs WHERE jam_id=?").get(jamId) as { n: number }).n;
    const snapshotFiles = (db.prepare("SELECT COUNT(*) as n FROM snapshots WHERE jam_id=?").get(jamId) as { n: number }).n;
    return c.json({ liveFiles, snapshotFiles, ...jamStorage(jamId) });
});

app.get("/jams/:id/files/:fileId/replay", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    const fileId = c.req.param("fileId")
    if (!membershipOf.get(jamId, user.id)) return c.json({ error: "no such jam" }, 404);
    if (!FILE_ID.test(fileId)) return c.json({ error: "no such file" }, 404);
    const seq = c.req.query("seq") === undefined ? Number.MAX_SAFE_INTEGER : Number(c.req.query("seq"));
    if (!Number.isSafeInteger(seq) || seq < 0) return c.json({ error: "seq must be a whole number" }, 400);
    return c.json({ fileId, ...replay(jamId, fileId, seq) });
});

const MAX_LOG_ROWS = 5000;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
interface LogRow { seq: number; file: string; user: string | null; kind: string; source: string | null; path: string | null; meta: string | null; payload: Buffer | null };
const logAfter = db.prepare(`
    SELECT seq, doc_id AS file, user_id AS user, kind, source, path, client_meta AS meta, payload
    FROM edit_log
    WHERE jam_id = ? AND seq > ? AND kind != 'tree' AND ts >= (SELECT joined_at FROM members WHERE jam_id = ? AND user_id = ?)
    ORDER BY seq
`);

app.get("/jams/:id/log", (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    if (!membershipOf.get(jamId, user.id)) return c.json({ error: "no such jam" }, 404);
    const after = Number(c.req.query("after"));
    if (!Number.isSafeInteger(after) || after < 0) return c.json({ error: "after must be a whole number" }, 400);
    flushLog();

    const rows = [];
    const authors = new Set<string>();
    let bytes = 0;
    let more = false;
    for (const { meta, payload, ...row } of logAfter.iterate(jamId, after, jamId, user.id) as Iterable<LogRow>) {
        if (rows.length >= MAX_LOG_ROWS || bytes >= MAX_LOG_BYTES) {
            more = true;
            break;
        }
        bytes += payload?.length ?? 0;
        if (row.user) authors.add(row.user);
        rows.push({
            ...row,
            from: row.kind === "rename" && meta ? JSON.parse(meta).from : undefined,
            update: row.kind === "update" ? payload?.toString("base64") : undefined,
        });
    }
    const people = [...authors].map((id) => getUserById.get(id) as User | undefined).filter((person) => !!person).map(publicProfile);
    return c.json({ rows, people, more });
});

const SHA256 = /^[0-9a-f]{64}$/;
const LOCKFILES = new Set([
    "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
    "Cargo.lock", "Gemfile.lock", "composer.lock", "Pipfile.lock", "poetry.lock", "pdm.lock", "uv.lock", "pixi.lock",
    "go.sum", "Gopkg.lock", "glide.lock", "Package.resolved", "pubspec.lock", "packages.lock.json", "mix.lock",
    "deno.lock", "flake.lock", "MODULE.bazel.lock", "esy.lock", "Manifest.toml",
]);

function whyCantEdit(jamId: string, userId: string): { error: string; status: 403 | 404 } | null {
    const member = membershipOf.get(jamId, userId) as { role: string } | undefined;
    if (!member) return { error: "no such jam", status: 404 };
    return member.role === "viewer" ? { error: "viewers can't change files", status: 403 } : null;
}

const getBlob = db.prepare("SELECT data, gzip FROM blobs WHERE hash = ?");

app.put("/jams/:id/files/:fileId/snapshot", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    const fileId = c.req.param("fileId");
    const refused = whyCantEdit(jamId, user.id);
    if (refused) return c.json({ error: refused.error }, refused.status);

    if (diskIsLow()) return c.json({ error: "the server is almost out of space" }, 503);

    const hash = c.req.header("x-sha256") ?? "";
    if (!SHA256.test(hash)) return c.json({ error: "x-sha256 must be the sha-256 of the file" }, 400);
    if (c.req.header("content-encoding") !== "gzip") return c.json({ error: "snapshots must be uploaded gzipped" }, 415);

    const gzipped = Buffer.from(await c.req.arrayBuffer());
    const refusedSince = whyCantEdit(jamId, user.id);
    if (refusedSince) return c.json({ error: refusedSince.error }, refusedSince.status);
    let content: Buffer;
    try {
        content = gunzipSync(gzipped, { maxOutputLength: MAX_UPLOAD_BYTES });
    } catch (err) {
        if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return c.json({ error: "that file is too big" }, 413);
        return c.json({ error: "that upload isn't valid gzip" }, 400);
    }
    if (hashOf(content) !== hash) return c.json({ error: "the upload doesn't match its hash" }, 400);

    const room = loadRoom(jamId);
    try {
        const file = room.files.get(fileId);
        if (file?.kind !== "snapshot") return c.json({ error: "that file isn't a snapshot in this jam" }, 404);

        const base = c.req.header("x-base-sha256");
        const current = room.snapshots.get(fileId)?.hash;
        const unseen = !!base && !!current && current !== base && current !== hash;
        const replacedUser = unseen ? lastUploader(jamId, fileId) : null;

        storeSnapshot(jamId, fileId, hash, gzipped, content.length);
        const info = { hash, size: content.length };
        room.snapshots.set(fileId, info);
        logEvent(jamId, fileId, user.id, "snapshot", null, { meta: { hash, size: info.size }, source: "tool", path: file.path });
        console.log(`[${jamId}] snapshot ${file.path}, ${info.size} bytes (${gzipped.length} gzipped)`);

        for (const p of room.peers) {
            const peerId = connectionUser.get(p)?.id;
            const replacedBy = peerId !== user.id && peerId === replacedUser ? user.name : undefined;
            p.send(JSON.stringify({ type: "snapshot", id: fileId, ...info, replacedBy }));
        }
        if (current && current !== hash && LOCKFILES.has(file.path.split("/").at(-1)!)) announce(jamId, user.id, "updated dependencies");
        return c.json(info);
    } catch (err) {
        if (err instanceof JamFullError) return c.json({ error: "this jam is out of space" }, 507);
        throw err;
    } finally {
        dropRoomIfEmpty(jamId);
    }
});

app.get("/jams/:id/blobs/:hash", async (c) => {
    const user = userFromRequest(c);
    if (!user) return c.json({ error: "invalid token" }, 401);
    const jamId = c.req.param("id");
    const hash = c.req.param("hash");

    if (!membershipOf.get(jamId, user.id)) return c.json({ error: "no such jam" }, 404);
    if (!SHA256.test(hash) || !jamHasBlob.get(jamId, hash)) return c.json({ error: "no such snapshot" }, 404);
    const blob = getBlob.get(hash) as { data: Buffer; gzip: number } | undefined;
    if (!blob) return c.json({ error: "no such snapshot" }, 404);
    return c.body(new Uint8Array(blob.gzip ? blob.data : gzipSync(blob.data)), 200, {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        "x-sha256": hash,
        "cache-control": "private, max-age=31536000, immutable",
    })
});

const connectionJam = new Map<WSContext, string>();
const lastHeard = new Map<WSContext, number>();
const SILENT_MS = 90_000;
const MAX_CONNECTIONS = 5;
const MAX_BACKLOG = 4 * 1024 * 1024;
const STUCK_MS = 60_000;
const backlog = new Map<WSContext, { bytes: number; since: number }>();

function socketOf(ws: WSContext) {
    return ws.raw as { terminate(): void; bufferedAmount: number };
}

function isStuck(ws: WSContext): boolean {
    const bytes = socketOf(ws).bufferedAmount;
    const before = backlog.get(ws);
    if (bytes < MAX_BACKLOG) backlog.delete(ws);
    else if (!before || bytes < before.bytes) backlog.set(ws, { bytes, since: Date.now() });
    else return Date.now() - before.since > STUCK_MS;
    return false;
}

every(5_000, () => {
    for (const [ws, at] of lastHeard) if (Date.now() - at > SILENT_MS || isStuck(ws)) socketOf(ws).terminate();
});

function dropOldConnections(jamId: string, userId: string) {
    const mine = [...connectionJam].filter(([ws, jam]) => jam === jamId && connectionUser.get(ws)?.id === userId);
    for (const [ws] of mine.slice(0, Math.max(0, mine.length - MAX_CONNECTIONS + 1))) socketOf(ws).terminate();
}

const FILE_MESSAGES = new Set(["request_state", "update"]);

function sendError(ws: WSContext, code: string, message: string) {
    ws.send(JSON.stringify({ type: "error", code, message }));
}

function handleMessage(msg: any, raw: unknown, ws: WSContext) {
    if (msg.type === "ping") {
        const jamId = connectionJam.get(ws);
        ws.send(JSON.stringify({ type: "pong", seq: jamId ? latestSeq(jamId) : undefined }));
        return;
    }

    if (msg.type === "auth") {
        if (connectionJam.has(ws)) {
            sendError(ws, "bad_message", "already in a jam on this connection");
            return;
        }
        const user = userFromToken(typeof msg.token === "string" ? msg.token : null);
        if (!user) {
            sendError(ws, "unauthorized", "invalid session token");
            return;
        }
        connectionUser.set(ws, user);
        return;
    }

    const me = connectionUser.get(ws);

    if (msg.type === "join_jam") {
        if (typeof msg.protocol !== "number" || msg.protocol < MIN_PROTOCOL) {
            sendError(ws, "outdated", "update Jamboree to keep jamming");
            ws.close(4000, "outdated");
            return;
        }
        if (!me) {
            sendError(ws, "unauthorized", "send auth before join_jam");
            return;
        }
        const jam = typeof msg.jamId === "string" ? getJamById.get(msg.jamId) as { id: string; name: string } | undefined : undefined;
        if (!jam) {
            sendError(ws, "no_such_jam", "that jam doesn't exist");
            return;
        }
        const member = membershipOf.get(jam.id, me.id) as { role: string } | undefined;
        if (!member) {
            sendNotMember(ws, jam.id, me.id);
            return;
        }
        if (member.role === "viewer" && msg.protocol < MIN_VIEWER_PROTOCOL) {
            sendError(ws, "outdated", "update Jamboree to join as a viewer");
            ws.close(4000, "outdated");
            return;
        }
        if (connectionJam.has(ws)) {
            sendError(ws, "bad_message", "already in a jam on this connection");
            return;
        }
        dropOldConnections(jam.id, me.id);
        const room = loadRoom(jam.id);
        room.peers.add(ws);
        connectionJam.set(ws, jam.id);

        const client = allocateClientId(jam.id, room, me.id);
        connectionCursor.set(ws, { client, file: null, movedAt: 0 });
        ws.send(JSON.stringify({ type: "session", clientId: client, role: member.role }));
        ws.send(JSON.stringify({ type: "tree", update: Buffer.from(Y.encodeStateAsUpdate(room.tree)).toString("base64") }));
        const have: Record<string, string> = member.role !== "viewer" && msg.have && typeof msg.have === "object" ? msg.have : {};
        let sent = 0;
        for (const [id, file] of room.live) {
            const state = currentState(file);
            let update = state;
            const theirs = have[id];
            if (typeof theirs === "string") {
                try { update = Y.diffUpdate(state, new Uint8Array(Buffer.from(theirs, "base64"))); } catch { }
            }
            sent += update.length;
            const sv = Buffer.from(Y.encodeStateVectorFromUpdate(state)).toString("base64");
            ws.send(JSON.stringify({ type: "update", id, update: Buffer.from(update).toString("base64"), sv }));
        }
        console.log(`room ${jam.id}: sent ${room.live.size} live doc(s) to ${me.name}, ${sent} bytes`);
        for (const [id, info] of room.snapshots) {
            ws.send(JSON.stringify({ type: "snapshot", id, ...info }));
        }
        ws.send(JSON.stringify({ type: "chat", messages: chatHistory(jam.id), people: chattersOf.all(jam.id), history: true }));
        ws.send(JSON.stringify({ type: "comments", threads: threadsOf.all(jam.id), comments: (commentsOf.all(jam.id) as Comment[]).map(forClient), people: commentersOf.all(jam.id), history: true }));
        ws.send(JSON.stringify({ type: "synced", seq: latestSeq(jam.id) }));
        broadcastPresence(jam.id);
        broadcastCursors(jam.id);
        return;
    }

    const jamId = connectionJam.get(ws);
    if (!jamId || !me) return;
    const room = rooms.get(jamId);
    if (!room) return;

    if (msg.type === "cursor") {
        const cursor = connectionCursor.get(ws);
        if (!cursor) return;
        const located = [msg.anchor, msg.head].every((position) => typeof position === "string" && RELATIVE_POSITION.test(position));
        cursor.file = room.files.has(msg.file) ? msg.file : null;
        cursor.anchor = located ? msg.anchor : undefined;
        cursor.head = located ? msg.head : undefined;
        cursor.following = typeof msg.following === "string" && USER_ID.test(msg.following) ? msg.following : undefined;
        cursor.movedAt = Date.now();
        broadcastCursors(jamId);
        return;
    }

    if (msg.type === "chat") {
        const refused = whyCantChat(jamId, me.id, msg.body);
        if (refused) ws.send(JSON.stringify({ type: "error", code: "chat_refused", message: refused, body: String(msg.body).slice(0, MAX_CHAT_LENGTH) }));
        else postChat(jamId, me.id, msg.body.trim());
        return;
    }

    if (msg.type === "comment") {
        const refused = changeComments(jamId, room, me, msg);
        if (refused) ws.send(JSON.stringify({ type: "error", code: "comment_refused", message: refused, body: typeof msg.body === "string" ? msg.body.slice(0, MAX_CHAT_LENGTH) : undefined }));
        return;
    }

    if (msg.type === "tree" || msg.type === "update") {
        const refused = whyCantEdit(jamId, me.id);
        if (refused) {
            sendError(ws, "read_only", refused.error);
            return;
        }
    }

    if (msg.type === "tree") {
        if (typeof msg.update !== "string") {
            sendError(ws, "bad_message", "tree messages need an update");
            return;
        }
        const update = new Uint8Array(Buffer.from(msg.update, "base64"));
        if (!authoredBy(room, me.id, update)) {
            sendError(ws, "bad_client", "that tree edit isn't from your session");
            return;
        }
        let cleaned = false;
        room.tree.transact(() => {
            try {
                Y.applyUpdate(room.tree, update, ws);
            } finally {
                cleaned = sanitizeTree(room);
            }
        }, ws);
        if (cleaned) ws.send(JSON.stringify({ type: "tree", update: Buffer.from(Y.encodeStateAsUpdate(room.tree)).toString("base64") }));
        return;
    }

    if (FILE_MESSAGES.has(msg.type) && (typeof msg.id !== "string" || !FILE_ID.test(msg.id))) {
        sendError(ws, "bad_file", `${JSON.stringify(String(msg.id).slice(0, 40))} isn't a file id`);
        return;
    }

    const file = room.files.get(msg.id);

    if (msg.type === "request_state") {
        const live = room.live.get(msg.id);
        if (live) {
            const state = currentState(live);
            if (state.length > 2) {
                ws.send(JSON.stringify({ type: "update", id: msg.id, update: Buffer.from(state).toString("base64") }));
            }
        }
        return;
    }

    if (msg.type === "update") {
        if (file?.kind !== "live") return;
        const update = new Uint8Array(Buffer.from(msg.update, "base64"));
        if (!authoredBy(room, me.id, update)) {
            sendError(ws, "bad_client", "that edit isn't from your session");
            return;
        }
        Y.decodeUpdate(update);
        const live = liveFile(room, msg.id);
        live.pending.push(update);
        live.dirty = true;
        live.sinceCheckpoint++;
        const { from, to } = Y.parseUpdateMeta(update);
        logEvent(jamId, msg.id, me.id, "update", Buffer.from(update), {
            meta: { from: Object.fromEntries(from), to: Object.fromEntries(to) },
            clientId: from.size === 1 ? [...from.keys()][0] : null,
            source: EDIT_SOURCES.has(msg.source) ? msg.source : "tool",
            path: file.path,
            onSeq: (seq) => { live.seq = Math.max(live.seq, seq); },
        });
        console.log(`[${jamId}] update on ${file.path} from clients:`, [...from.keys()]);
        for (const p of room.peers) if (p !== ws) p.send(raw);
    }
}

app.get("/ws", upgradeWebSocket(() => ({
    onOpen: (_e, ws) => { lastHeard.set(ws, Date.now()); },

    onMessage: (e, ws) => {
        lastHeard.set(ws, Date.now());
        let msg: any;
        try {
            msg = JSON.parse(e.data.toString());
        } catch {
            sendError(ws, "bad_message", "messages must be JSON");
            return;
        }
        if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
            sendError(ws, "bad_message", "messages need a type");
            return;
        }

        try {
            handleMessage(msg, e.data, ws);
        } catch (err) {
            console.error(`couldn't handle a ${msg.type} message:`, err);
            sendError(ws, "bad_message", `couldn't handle that ${msg.type} message`);
        }
    },

    onClose: (_e, ws) => {
        const jamId = connectionJam.get(ws);
        connectionJam.delete(ws);
        connectionUser.delete(ws);
        connectionCursor.delete(ws);
        lastHeard.delete(ws);
        backlog.delete(ws);
        if (jamId) {
            const room = rooms.get(jamId);
            if (room) {
                room.peers.delete(ws);
                broadcastPresence(jamId);
                broadcastCursors(jamId);
            }
            dropRoomIfEmpty(jamId);
        }
    },
})));

const server = serve({ fetch: app.fetch, port: 6006 });
server.prependListener("upgrade", (req) => { if (!URL.canParse(req.url ?? "", "http://localhost")) req.url = "/"; });
injectWebSocket(server);
console.log("Serving on http://localhost:6006");