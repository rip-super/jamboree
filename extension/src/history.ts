import * as Y from "yjs";

export interface LogRow {
    seq: number;
    file: string;
    user: string | null;
    kind: string;
    source: string | null;
    path: string | null;
    from?: string;
    update?: string;
}

export interface FileChange {
    file: string;
    path: string;
    was?: string;
    replaced?: string;
    state: "created" | "changed" | "deleted";
    added: number;
    removed: number;
}

export interface PersonChanges { id: string; files: FileChange[] }

interface Span { from: number; to: number; user: string | null }
type Spans = Map<number, Span[]>;
type LineCounts = Map<string, { added: number; removed: number }>;

function addSpan(spans: Spans, client: number, span: Span) {
    const list = spans.get(client);
    if (list) list.push(span);
    else spans.set(client, [span]);
}

function spanAt(list: Span[] | undefined, clock: number): Span | undefined {
    let low = 0;
    let high = (list?.length ?? 0) - 1;
    while (list && low <= high) {
        const middle = (low + high) >> 1;
        if (clock < list[middle].from) high = middle - 1;
        else if (clock >= list[middle].to) low = middle + 1;
        else return list[middle];
    }
}

function lineTally(count: (user: string) => void) {
    let touched = new Set<string>();
    let empty = true;
    let unusedBreak: string | null = null;

    function endLine(breakBy: string | null) {
        let unused = breakBy;
        if (touched.size === 0 && unusedBreak) touched.add(unusedBreak);
        else if (empty && breakBy) {
            touched.add(breakBy);
            unused = null;
        }
        else if (breakBy && touched.has(breakBy)) unused = null;
        for (const user of touched) count(user);
        touched = new Set();
        empty = true;
        unusedBreak = unused;
    }

    return {
        add(char: string, user: string | null) {
            if (char === "\n") endLine(user);
            else if (char !== "\r") {
                empty = false;
                if (user) touched.add(user);
            }
        },
        finish() { if (!empty) endLine(null); },
    };
}

function countLines(before: Uint8Array | undefined, rows: LogRow[]): LineCounts {
    const doc = new Y.Doc({ gc: false });
    const text = doc.getText("content");
    if (before) Y.applyUpdate(doc, before);
    const known = Y.decodeStateVector(Y.encodeStateVector(doc));

    const written: Spans = new Map();
    const erased: Spans = new Map();
    let user: string | null = null;
    doc.on("afterTransaction", (txn: Y.Transaction) => {
        for (const [client, to] of txn.afterState) {
            const from = txn.beforeState.get(client) ?? 0;
            if (to > from) addSpan(written, client, { from, to, user });
        }
        for (const [client, ranges] of txn.deleteSet.clients) {
            for (const { clock, len } of ranges) addSpan(erased, client, { from: clock, to: clock + len, user });
        }
    });
    for (const row of rows) {
        if (!row.update) continue;
        user = row.source === "tool" ? null : row.user;
        try { Y.applyUpdate(doc, new Uint8Array(Buffer.from(row.update, "base64"))); } catch { }
    }
    for (const list of erased.values()) list.sort((a, b) => a.from - b.from);

    const counts: LineCounts = new Map();
    const countFor = (key: "added" | "removed") => (id: string) => {
        const total = counts.get(id) ?? { added: 0, removed: 0 };
        total[key]++;
        counts.set(id, total);
    };
    const oldLines = lineTally(countFor("removed"));
    const newLines = lineTally(countFor("added"));
    for (let item = text._start; item; item = item.right) {
        if (!(item.content instanceof Y.ContentString)) continue;
        const { client, clock } = item.id;
        const { str } = item.content;
        const knownTo = known.get(client) ?? 0;
        for (let i = 0; i < str.length; i++) {
            const isOld = clock + i < knownTo;
            const erasure = item.deleted && isOld ? spanAt(erased.get(client), clock + i) : undefined;
            if (isOld && (!item.deleted || erasure)) oldLines.add(str[i], erasure?.user ?? null);
            if (!item.deleted) newLines.add(str[i], isOld ? null : spanAt(written.get(client), clock + i)?.user ?? null);
        }
    }
    oldLines.finish();
    newLines.finish();
    doc.destroy();
    return counts;
}

export function whatChanged(rows: LogRow[], before: Map<string, Uint8Array>): PersonChanges[] {
    const byFile = new Map<string, LogRow[]>();
    for (const row of rows) {
        const together = byFile.get(row.file);
        if (together) together.push(row);
        else byFile.set(row.file, [row]);
    }

    const changes: { user: string; change: FileChange }[] = [];
    for (const [file, history] of byFile) {
        const lifecycle = history.filter((row) => row.kind === "create" || row.kind === "delete");
        const last = lifecycle.at(-1);
        const isNew = lifecycle[0]?.kind === "create";
        const path = history.filter((row) => row.path).at(-1)?.path;
        if (!path || (isNew && last?.kind === "delete")) continue;
        if (last?.kind === "delete") {
            if (last.user) changes.push({ user: last.user, change: { file, path, state: "deleted", added: 0, removed: 0 } });
            continue;
        }

        const counts = countLines(before.get(file), history);
        const oldPath = isNew ? undefined : history.find((row) => row.kind === "rename")?.from;
        for (const user of new Set(history.map((row) => row.user))) {
            if (!user) continue;
            const state = isNew && lifecycle[0].user === user ? "created" : "changed";
            const { added, removed } = counts.get(user) ?? { added: 0, removed: 0 };
            changes.push({ user, change: { file, path, was: oldPath === path ? undefined : oldPath, state, added, removed } });
        }
    }

    const gone = new Map(changes.filter(({ change }) => change.state === "deleted").map(({ change }) => [change.path, change.file]));
    const remade = new Set(changes.filter(({ change }) => change.state === "created" && gone.has(change.path)).map(({ change }) => change.path));
    const people = new Map<string, FileChange[]>();
    for (const { user, change } of changes) {
        if (remade.has(change.path)) {
            if (change.state === "deleted") continue;
            change.state = "changed";
            change.replaced = gone.get(change.path);
        }
        people.set(user, [...(people.get(user) ?? []), change]);
    }
    return [...people].map(([id, files]) => ({ id, files }));
}
