// The memory's entries: what a model's operations may do to them, and what the memory screen saves and deletes.
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { MEMORY_KINDS, MEMORY_SCOPES, MEMORY_TEXT_MAX, type MemoryEntry, type MemoryKind, type MemoryScope } from "commons/types";
import { MemoryModel, SessionModel, WorkspaceModel } from "db/client";
import { dirsFor, readRegular, writeAtomic } from "./store";
import { errorKind } from "../../lib/errors";
import type { MemoryOp } from "./extract";

export type Ids = { sessionId?: string; workspaceId?: string };
export const scopeIdOf = (scope: MemoryScope, ids: Ids) => (scope === "user" ? "user" : scope === "project" ? ids.workspaceId : ids.sessionId);
export const scopeIds = (ids: Ids) => ["user", ids.workspaceId, ids.sessionId].filter((x): x is string => !!x);

// Known key formats, private keys, a value given to a secret's name, a password in an address
const SECRETS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}|\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}/,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\bhf_[A-Za-z0-9]{30,}|\bnpm_[A-Za-z0-9]{30,}/,
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./,
    /(passw(or)?d|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?[^\s"'<>{}$]{4,}/i,
    /:\/\/[^\s/:@]+:[^\s/@]+@/,
    /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i,
];
// A long random string: a long hex one, or 32+ characters mixing cases and several digits
const random = (word: string) => /^[0-9a-f]{32,}$/i.test(word) || (word.length >= 32 && /[a-z]/.test(word) && /[A-Z]/.test(word) && (word.match(/\d/g)?.length ?? 0) >= 3);
export const looksSecret = (text: string) => SECRETS.some((re) => re.test(text)) || text.split(/[^A-Za-z0-9+=_-]+/).some(random);

const same = (a: string, b: string) => a.toLowerCase().replace(/[\s.!]+/g, " ").trim() === b.toLowerCase().replace(/[\s.!]+/g, " ").trim();
const subject = (key: unknown) => (typeof key === "string" && key.trim() ? key.trim().toLowerCase().slice(0, 60) : undefined);
const validId = (id: unknown) => typeof id === "string" && /^[0-9a-f]{24}$/i.test(id);
const bad = (text: unknown) => typeof text !== "string" || !text.trim() || text.trim().length > MEMORY_TEXT_MAX || looksSecret(text);

// When it was said: an older chat's turns can be read after a newer one's
const saidAt = (d: any) => new Date(d.source?.at ?? d.updatedAt).getTime();
// The user beats an agent; else newer beats older. A pinned entry is the user's
const wins = (old: any, saidBy: "user" | "agent", at: number) => {
    const theirs = old.saidBy === "user" || old.pinned;
    if (theirs !== (saidBy === "user")) return saidBy === "user";
    return at >= saidAt(old);
};

export type Said = { n: number; agent: string; at?: string; seq?: number };
export type Applied = { added: number; replaced: number; removed: number; refused: number };

// The operations of one update, checked and applied in order. `turns`: the tasks the model was given
export async function applyOps(ops: MemoryOp[], ids: Required<Ids>, turns: Said[]): Promise<Applied> {
    const done: Applied = { added: 0, replaced: 0, removed: 0, refused: 0 };
    const byN = new Map(turns.map((t) => [t.n, t]));
    const mine = scopeIds(ids);
    for (const op of ops) {
        const turn = byN.get(op?.n);
        if (!turn) { done.refused++; continue; }
        const at = turn.at ? Date.parse(turn.at) : Date.now();
        const source = { sessionId: ids.sessionId, n: op.n, agent: turn.agent, ...(turn.seq !== undefined && { seq: turn.seq }), at: new Date(at).toISOString() };
        const target = op.op !== "add" && validId(op.id) ? await MemoryModel.findOne({ _id: op.id, scopeId: { $in: mine }, status: { $in: ["active", "unsure"] } }).lean<any>() : null;
        if (op.op === "remove") {
            // A removal doesn't say who asked for it: what the user said or pinned is only removed on the memory screen
            if (!target || target.saidBy === "user" || target.pinned) { done.refused++; continue; }
            await MemoryModel.updateOne({ _id: target._id }, { status: "replaced", replacedBy: `${ids.sessionId}:${op.n}` });
            done.removed++;
            continue;
        }
        if (bad(op.text) || (op.saidBy !== "user" && op.saidBy !== "agent")) { done.refused++; continue; }
        const text = op.text.trim();
        if (op.op === "replace") {
            if (!target || !wins(target, op.saidBy, at)) { done.refused++; continue; }
            await supersede(target, { kind: target.kind, scope: target.scope, scopeId: target.scopeId, key: target.key, text, saidBy: op.saidBy, source, status: "active", pinned: target.pinned });
            done.replaced++;
            continue;
        }
        const scopeId = scopeIdOf(op.scope, ids);
        const key = subject(op.key);
        if (!MEMORY_KINDS.includes(op.kind) || !MEMORY_SCOPES.includes(op.scope) || !scopeId || (key && looksSecret(key))) { done.refused++; continue; }
        // Rules and preferences are the user's to state: an agent's (or one it read in a file) is kept, not sent
        const status = op.saidBy === "agent" && (op.kind === "rule" || op.kind === "preference") ? "unsure" : "active";
        const doc = { kind: op.kind, scope: op.scope, scopeId, ...(key && { key }), text, saidBy: op.saidBy, source, status };
        const known = await MemoryModel.find({ scopeId, status: { $in: ["active", "unsure"] }, ...(key ? { key } : { kind: op.kind }) }).lean<any[]>();
        const twin = known.find((d) => same(d.text, text));
        if (twin) {
            // Said again: the user saying it makes it the user's
            if (op.saidBy === "user" && twin.saidBy !== "user") await MemoryModel.updateOne({ _id: twin._id }, { saidBy: "user", status: "active", source });
            continue;
        }
        const old = key && status === "active" ? known.find((d) => d.status === "active") : undefined;
        if (old) {
            if (!wins(old, op.saidBy, at)) { done.refused++; continue; }
            await supersede(old, { ...doc, pinned: old.pinned });
            done.replaced++;
        } else {
            await MemoryModel.create(doc);
            done.added++;
        }
    }
    return done;
}

// The old one goes first: only one entry per key and scope may be active
async function supersede(old: any, next: object): Promise<string> {
    await MemoryModel.updateOne({ _id: old._id }, { status: "replaced" });
    const made = await MemoryModel.create(next);
    await MemoryModel.updateOne({ _id: old._id }, { replacedBy: String(made._id) });
    return String(made._id);
}

export const toEntry = (d: any): MemoryEntry => ({
    id: String(d._id),
    kind: d.kind,
    scope: d.scope,
    scopeId: d.scopeId,
    ...(d.key && { key: d.key }),
    text: d.text,
    saidBy: d.saidBy,
    ...(d.source && { source: { sessionId: d.source.sessionId, n: d.source.n, agent: d.source.agent, ...(d.source.seq !== undefined && { seq: d.source.seq }) } }),
    status: d.status,
    pinned: !!d.pinned,
    createdAt: new Date(d.createdAt).toISOString(),
    updatedAt: new Date(d.updatedAt).toISOString(),
    ...(d.lastUsedAt && { lastUsedAt: new Date(d.lastUsedAt).toISOString() }),
});

// Without a project or a chat: everything. ponytail: the newest 1,000; the screen would need pages beyond that
export const listEntries = async (ids: Ids): Promise<MemoryEntry[]> =>
    (await MemoryModel.find(ids.workspaceId || ids.sessionId ? { scopeId: { $in: scopeIds(ids) } } : {}).sort({ updatedAt: -1 }).limit(1000).lean()).map(toEntry);

// From the memory screen: the user's own words
export async function saveEntry(e: { id?: string; kind: MemoryKind; scope: MemoryScope; text: string; pinned: boolean } & Ids): Promise<void> {
    if (looksSecret(e.text)) throw new Error("This looks like a secret (a key, token or password), so it isn't saved in the memory.");
    const before = e.id ? await MemoryModel.findById(e.id).lean<any>() : null;
    if (e.id && !before) throw new Error("That memory no longer exists.");
    // An edit that keeps the scope keeps the project or chat it belonged to
    const scopeId = before && before.scope === e.scope ? before.scopeId : scopeIdOf(e.scope, e);
    if (!scopeId) throw new Error(e.scope === "project" ? "Choose a project for this memory." : "Choose a chat for this memory.");
    const fields = { kind: e.kind, scope: e.scope, scopeId, text: e.text, saidBy: "user" as const, pinned: e.pinned, status: "active" };
    if (!before) await MemoryModel.create(fields);
    else {
        // Another entry may hold the key in the scope it moves to
        if (before.key) await MemoryModel.updateMany({ _id: { $ne: before._id }, scopeId, key: before.key, status: "active" }, { status: "replaced", replacedBy: String(before._id) });
        await MemoryModel.updateOne({ _id: before._id }, fields);
        if (before.scopeId !== scopeId) await exportFor(before.scope, before.scopeId);
    }
    await exportFor(e.scope, scopeId);
}

export async function deleteEntry(id: string): Promise<void> {
    const gone = await MemoryModel.findOneAndDelete({ _id: id }).lean<any>();
    if (!gone) throw new Error("That memory no longer exists.");
    await exportFor(gone.scope, gone.scopeId);
}

const EXPORTED = "Written by AgenticRouter from its memory. Changes made here are not read; change entries on the Memory screen.";
// The memory.md files an entry of this scope is in: the user's entries are in every project's
async function exportFor(scope: MemoryScope, scopeId: string): Promise<void> {
    const ids = scope === "project" ? [scopeId] : scope === "session" ? [(await SessionModel.findById(scopeId).select("workspace").lean<any>())?.workspace] : await WorkspaceModel.distinct("_id");
    for (const id of ids) if (id) await exportMemory(String(id)).catch((e) => console.error(`Couldn't write memory.md: ${errorKind(e)}`));
}

// memory.md in the project's memory folder: a copy to read, never read back
export async function exportMemory(workspaceId: string): Promise<void> {
    const workspace = await WorkspaceModel.findById(workspaceId).select("name").lean<any>();
    if (!workspace) return;
    const sessions = (await SessionModel.distinct("_id", { workspace: workspaceId })).map(String);
    const entries = await MemoryModel.find({ scopeId: { $in: ["user", workspaceId, ...sessions] }, status: "active" }).sort({ kind: 1, scope: 1, createdAt: 1 }).lean<any[]>();
    const lines = ["# Memory", "", EXPORTED, ""];
    for (const kind of MEMORY_KINDS) {
        const own = entries.filter((e) => e.kind === kind);
        if (own.length) lines.push(`## ${TITLES[kind]}`, "", ...own.map((e) => `- ${e.text.replace(/\s+/g, " ")} (${e.scope}, ${e.saidBy})`), "");
    }
    const folder = dirsFor({ id: workspaceId, name: workspace.name }, "").memory;
    const path = join(folder, "memory.md");
    // On a disk that ignores case this is the old index MEMORY.md: it is kept under another name
    const before = await readRegular(path, 100);
    if (before !== null && !before.includes(EXPORTED.slice(0, 40))) await rename(path, join(folder, "MEMORY.old.md"));
    await writeAtomic(path, lines.join("\n"));
}
export const TITLES: Record<MemoryKind, string> = { rule: "Rules", preference: "Preferences", decision: "Decisions", fact: "Facts", howto: "How-tos" };

// /memory: what is kept for this chat, by kind
export async function memoryNotice(ids: Ids): Promise<string> {
    const entries = (await listEntries(ids)).filter((e) => e.status === "active" || e.status === "unsure");
    const note = (e: MemoryEntry) => `- ${e.text.replace(/\s+/g, " ")} (${e.scope === "session" ? "this chat" : e.scope}${e.status === "unsure" ? ", not sent: unsure" : ""})`;
    return MEMORY_KINDS.flatMap((kind) => {
        const own = entries.filter((e) => e.kind === kind);
        return own.length ? [`## ${TITLES[kind]}\n\n${own.map(note).join("\n")}`] : [];
    }).join("\n\n");
}
