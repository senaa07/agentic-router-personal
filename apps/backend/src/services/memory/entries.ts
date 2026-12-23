// The memory's entries: what a model's operations may do to them, and what the memory screen saves and deletes.
import { looksSecret, risky } from "../../lib/secrets";
import { deleteVectors, vectorsLater } from "./vectors";
import { terms } from "./recall";
import { join } from "node:path";
import { MEMORY_KINDS, MEMORY_SCOPES, MEMORY_TEXT_MAX, type MemoryEntry, type MemoryKind, type MemoryScope } from "commons/types";
import { MemoryModel, SessionModel, WorkspaceModel } from "db/client";
import { dirsFor, writeAtomic } from "./store";
import { errorKind } from "../../lib/errors";
import { plainObject } from "../../lib/values";
import { ENDS, type MemoryOp } from "./extract";

export type Ids = { sessionId?: string; workspaceId?: string };
export const scopeIdOf = (scope: MemoryScope, ids: Ids) => (scope === "user" ? "user" : scope === "project" ? ids.workspaceId : ids.sessionId);
export const scopeIds = (ids: Ids) => ["user", ids.workspaceId, ids.sessionId].filter((x): x is string => !!x);

export { looksSecret };

const same = (a: string, b: string) => a.toLowerCase().replace(/[\s.!]+/g, " ").trim() === b.toLowerCase().replace(/[\s.!]+/g, " ").trim();
const subject = (key: unknown) => (typeof key === "string" && key.trim() ? key.trim().toLowerCase().slice(0, 60) : undefined);
const validId = (id: unknown) => typeof id === "string" && /^[0-9a-f]{24}$/i.test(id);
const bad = (text: unknown) => typeof text !== "string" || !text.trim() || text.trim().length > MEMORY_TEXT_MAX || looksSecret(text);

// The one rule for "the user said it" (extract.ts has no say): the text is in the prompt word for word, or at least half
// of its telling words are. What was pasted as a block doesn't count. What fails is kept unsure, to be confirmed
const COMMON = new Set("the and for with that this use used uses using when from into are was not all any always never should must will can does dont every its our their has have is it in on to of an we me my be or as at by do no so if up us am he she".split(" "));
const plain = (text: string) => (text.toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(" ");
const stem = (word: string) => word.replace(/(?<=.{3})(ing|ed|es|s|e)$/, "").slice(0, 5);
const telling = (text: string) => [...new Set(plain(text).split(" ").filter((w) => w.length > 1 && !COMMON.has(w)).map(stem))];
const typed = (prompt = "") => prompt.replace(/```[\s\S]*?(```|$)/g, " ");
export function userSaid(text: string, prompt = ""): boolean {
    const whole = plain(text);
    if (whole && ` ${plain(typed(prompt))} `.includes(` ${whole} `)) return true;
    const own = new Set(telling(typed(prompt)));
    const said = telling(text);
    return said.length > 0 && said.filter((w) => own.has(w)).length * 2 >= said.length;
}
// The other way, in any language: the user's words, as the model quotes them, stand in the prompt (two words at least, or all of it)
const flat = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
function quoted(quote: unknown, prompt?: string): boolean {
    // Punctuation around a quote is the model's
    const q = typeof quote === "string" ? flat(quote).replace(/^[\s"'.,;:!?]+|[\s"'.,;:!?]+$/g, "") : "";
    const said = flat(typed(prompt));
    if (!q || (q !== said && !q.includes(" "))) return false;
    return new RegExp(`(?<![\\p{L}\\p{N}])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(said);
}
// A true quote says nothing about an entry it shares no word with ("ok do it"): that one is asked about. And words that
// only agree state nothing themselves
const about = (quote: string, text: string) => {
    const said = terms(quote);
    return [...terms(text).keys()].some((t) => said.has(t));
};
const AGREES = /^(?:(?:ok(?:ay)?|yes|yep|yeah|sure|do|it|that|this|please|go|ahead|thanks|sounds|good|great|perfect|fine|ja|mach|das|mal|bitte|gut|si|sí|vale|hazlo)(?![\p{L}\p{N}])[^\p{L}\p{N}]*)+$/iu;
const stated = (text: string, quote: unknown, prompt = "") =>
    !AGREES.test(typed(prompt).trim()) && (userSaid(text, prompt) || (quoted(quote, prompt) && about(quote as string, text)));
// An address, a path or a command in the text must be the user's own: a true quote says nothing about the rest
const EXACT = /`[^`]+`|\bhttps?:\/\/\S+|\bwww\.\S+|[\w.~-]*\/[\w./~-]+|(?<![\w-])--?[a-z][\w-]*|\b(curl|wget|sudo|rm|chmod|chown|ssh|scp|eval|bash|zsh|npm|npx|pnpm|yarn|bun|bunx|pip|uv|git|docker|kubectl|brew|cargo)\b/gi;
const foreign = (text: string, prompt?: string) => {
    const said = flat(typed(prompt));
    return (text.match(EXACT) ?? []).some((part) => !said.includes(flat(part.replace(/`/g, "").replace(/[.,;:)]+$/, ""))));
};
// A removal has no text of its own: the user says that something goes, and names it
const TAKES_BACK = /\b(forget|remove|delete|drop|scrap|stop|no longer|not any ?more|don'?t|never ?mind)\b/i;
const takesBack = (entry: string, quote: unknown, prompt = "") => {
    const names = (words: string) => {
        const own = new Set(telling(words));
        return telling(entry).some((w) => own.has(w));
    };
    return (quoted(quote, prompt) && names(quote as string)) || (TAKES_BACK.test(typed(prompt)) && names(typed(prompt)));
};
// An end date counts only when the user names one
function endOf(until: unknown, prompt?: string): Date | undefined {
    if (typeof until !== "string" || !/^\d{4}-\d\d-\d\d$/.test(until) || !ENDS.test(typed(prompt))) return;
    const end = new Date(`${until}T23:59:59`);
    if (!Number.isNaN(end.getTime())) return end;
}
export const expired = (d: { validUntil?: unknown }) => !!d.validUntil && new Date(d.validUntil as Date).getTime() < Date.now();
// A download or text piped into a shell or an interpreter
const PIPED = /\|\s*(sudo\s+)?(\S*\/)?((ba|z|da|k)?sh|python3?|node|perl|ruby)\b|\$\(\s*(curl|wget)\b/i;

// When it was said: an older chat's turns can be read after a newer one's
const saidAt = (d: any) => new Date(d.source?.at ?? d.updatedAt).getTime();
// The user beats an agent; else newer beats older. A pinned entry is the user's
const wins = (old: any, saidBy: "user" | "agent", at: number) => {
    const theirs = old.saidBy === "user" || old.pinned;
    if (theirs !== (saidBy === "user")) return saidBy === "user";
    return at >= saidAt(old);
};

export type Said = { n: number; agent: string; at?: string; seq?: number; prompt?: string };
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
            // What the user said goes only when the user takes it back; what is pinned, only on the memory screen
            const user = op.saidBy === "user" && !!target && takesBack(target.text, op.quote, turn.prompt);
            if (!target || target.pinned || !wins(target, user ? "user" : "agent", at)) { done.refused++; continue; }
            await MemoryModel.updateOne({ _id: target._id }, { status: "replaced", replacedBy: `${ids.sessionId}:${op.n}` });
            done.removed++;
            continue;
        }
        if (bad(op.text) || (op.saidBy !== "user" && op.saidBy !== "agent")) { done.refused++; continue; }
        const text = op.text.trim();
        const saidBy = op.saidBy === "user" && stated(text, op.quote, turn.prompt) && !foreign(text, turn.prompt) ? "user" : "agent";
        // Claimed for the user without their words, or an agent's command to run unseen: kept, not sent
        const piped = PIPED.test(text);
        const claimed = saidBy !== op.saidBy && !piped; // "Did you say this?" on the memory screen
        // A web address or a fetching command an agent brought along may come from a file it read
        const doubtful = saidBy !== op.saidBy || piped || (saidBy === "agent" && risky(text, typed(turn.prompt)));
        const validUntil = endOf(op.until, turn.prompt);
        if (op.op === "replace") {
            if (!target) { done.refused++; continue; }
            const next = { kind: target.kind, scope: target.scope, scopeId: target.scopeId, key: target.key, text, saidBy, source, validUntil };
            if (doubtful) {
                if (await MemoryModel.exists({ scopeId: target.scopeId, text, status: "unsure" })) continue;
                await MemoryModel.create({ ...next, status: "unsure", claimed, replaces: String(target._id) });
                done.added++;
                continue;
            }
            // The entry may have been replaced or be unsure while another holds its subject: that one gives way
            const old = (target.key && (await MemoryModel.findOne({ scopeId: target.scopeId, key: target.key, status: "active" }).lean<any>())) || target;
            if (!wins(old, saidBy, at)) { done.refused++; continue; }
            await supersede(old, { ...next, status: "active", pinned: old.pinned });
            done.replaced++;
            continue;
        }
        // What holds in every project is the user's to say
        const scope = saidBy === "agent" && op.scope === "user" ? "project" : op.scope;
        const scopeId = scopeIdOf(scope, ids);
        const key = subject(op.key);
        if (!MEMORY_KINDS.includes(op.kind) || !MEMORY_SCOPES.includes(scope) || !scopeId || (key && looksSecret(key))) { done.refused++; continue; }
        // Rules and preferences are the user's to state: an agent's (or one it read in a file) is kept, not sent
        const status = doubtful || (saidBy === "agent" && (op.kind === "rule" || op.kind === "preference")) ? "unsure" : "active";
        const doc = { kind: op.kind, scope, scopeId, ...(key && { key }), text, saidBy, source, status, claimed, validUntil };
        const known = await MemoryModel.find({ scopeId, status: { $in: ["active", "unsure"] }, ...(key ? { key } : { kind: op.kind }) }).lean<any[]>();
        const twin = known.find((d) => same(d.text, text));
        if (twin) {
            // Said again: the user saying it makes it the user's
            if (saidBy === "user" && twin.saidBy !== "user") await MemoryModel.updateOne({ _id: twin._id }, { saidBy: "user", status: "active", source });
            continue;
        }
        const old = key && status === "active" ? known.find((d) => d.status === "active") : undefined;
        if (old) {
            if (!wins(old, saidBy, at)) { done.refused++; continue; }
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
    ...(d.claimed && d.status === "unsure" && { claimed: true }),
    ...(d.validUntil && { validUntil: new Date(d.validUntil).toISOString() }),
    pinned: !!d.pinned,
    createdAt: new Date(d.createdAt).toISOString(),
    updatedAt: new Date(d.updatedAt).toISOString(),
    ...(d.lastUsedAt && { lastUsedAt: new Date(d.lastUsedAt).toISOString() }),
});

// Without a project or a chat: everything. ponytail: the newest 1,000; the screen would need pages beyond that
export const listEntries = async (ids: Ids): Promise<MemoryEntry[]> =>
    (await MemoryModel.find({ ...(ids.workspaceId || ids.sessionId ? { scopeId: { $in: scopeIds(ids) } } : {}), status: { $ne: "deleted" } }).sort({ updatedAt: -1 }).limit(1000).lean()).map(toEntry);

// From the memory screen: the user's own words
export async function saveEntry(e: { id?: string; kind: MemoryKind; scope: MemoryScope; text: string; pinned: boolean } & Ids): Promise<void> {
    if (looksSecret(e.text)) throw new Error("This looks like a secret (a key, token or password), so it isn't saved in the memory.");
    const before = e.id ? await MemoryModel.findOne({ _id: e.id, status: { $ne: "deleted" } }).lean<any>() : null;
    if (e.id && !before) throw new Error("That memory no longer exists.");
    // An edit that keeps the scope keeps the project or chat it belonged to
    const scopeId = before && before.scope === e.scope ? before.scopeId : scopeIdOf(e.scope, e);
    if (!scopeId) throw new Error(e.scope === "project" ? "Choose a project for this memory." : "Choose a chat for this memory.");
    const fields = { kind: e.kind, scope: e.scope, scopeId, text: e.text, saidBy: "user" as const, pinned: e.pinned, status: "active", claimed: false };
    if (!before) await MemoryModel.create(fields);
    else {
        // Another entry may hold the key in the scope it moves to
        if (before.key) await MemoryModel.updateMany({ _id: { $ne: before._id }, scopeId, key: before.key, status: "active" }, { status: "replaced", replacedBy: String(before._id) });
        // An edit is news to everyone, whoever the entry came from, and the old words no longer hold
        const changed = before.text !== e.text || before.scopeId !== scopeId;
        if (changed && before.status === "active") await markDeleted(before);
        await MemoryModel.updateOne({ _id: before._id }, { ...fields, ...(changed && { edited: true, $unset: { validUntil: 1 } }) });
        if (before.scopeId !== scopeId) await exportFor(before.scope, before.scopeId);
    }
    await exportFor(e.scope, scopeId);
}

// "Did you say this?": yes. It is the user's now, and takes the place of what it was to replace
export async function confirmEntry(id: string): Promise<void> {
    const entry = await MemoryModel.findOne({ _id: id, status: "unsure" }).lean<any>();
    if (!entry) throw new Error("That memory no longer needs an answer.");
    const others = [entry.replaces && { _id: entry.replaces }, entry.key && { scopeId: entry.scopeId, key: entry.key }].filter(Boolean);
    if (others.length) await MemoryModel.updateMany({ $and: [{ _id: { $ne: entry._id } }, { status: "active" }, { $or: others }] }, { status: "replaced", replacedBy: id });
    await MemoryModel.updateOne({ _id: entry._id }, { saidBy: "user", status: "active", claimed: false, edited: true });
    await exportFor(entry.scope, entry.scopeId);
}

export async function deleteEntry(id: string): Promise<void> {
    const gone = await MemoryModel.findOne({ _id: id, status: { $ne: "deleted" } }).lean<any>();
    if (!gone) throw new Error("That memory no longer exists.");
    if (gone.status === "active") await markDeleted(gone);
    await MemoryModel.deleteOne({ _id: gone._id });
    await deleteVectors({ ref: [gone._id] });
    await exportFor(gone.scope, gone.scopeId);
}

// ponytail: a chat nobody opens again keeps its mark this long
const MARK_MS = 30 * 86_400_000;

// At start: marks past their time, and those waiting for chats that are gone
export async function sweepMarks(): Promise<void> {
    await MemoryModel.deleteMany({ status: "deleted", createdAt: { $lt: new Date(Date.now() - MARK_MS) } });
    const keys: string[] = await MemoryModel.distinct("waiting", { status: "deleted" });
    const ids = [...new Set(keys.map((k) => k.split(":")[0]!))];
    const live = new Set((await SessionModel.distinct("_id", { _id: { $in: ids } })).map(String));
    const gone = keys.filter((k) => !live.has(k.split(":")[0]!));
    if (gone.length) await MemoryModel.updateMany({ status: "deleted" }, { $pull: { waiting: { $in: gone } } });
    await MemoryModel.deleteMany({ status: "deleted", waiting: { $size: 0 } });
}

// What a provider was told and the user takes away is kept, unseen on the screen, until each such provider has heard
// so (see markDelivered); then the text is gone for good
async function markDeleted(old: any): Promise<void> {
    await MemoryModel.deleteMany({ status: "deleted", createdAt: { $lt: new Date(Date.now() - MARK_MS) } });
    const where = old.scope === "session" ? { _id: old.scopeId } : old.scope === "project" ? { workspace: old.scopeId } : {};
    const sessions = await SessionModel.find(where).select("threads told").lean<any[]>();
    const waiting = sessions.flatMap((x) => Object.entries(plainObject(x.threads))
        .filter(([agent, thread]) => thread && (new Date(x.told?.[agent] ?? 0) >= old.createdAt || (old.source?.agent === agent && old.source.sessionId === String(x._id))))
        .map(([agent]) => `${x._id}:${agent}`));
    if (waiting.length) await MemoryModel.create({ kind: old.kind, scope: old.scope, scopeId: old.scopeId, text: old.text, saidBy: old.saidBy, status: "deleted", waiting });
}

const EXPORTED = "Written by AgenticRouter from its memory. Changes made here are not read; change entries on the Memory screen.";
// The memories.md files an entry of this scope is in: the user's entries are in every project's
async function exportFor(scope: MemoryScope, scopeId: string): Promise<void> {
    vectorsLater(scopeId); // the text may be new
    const ids = scope === "project" ? [scopeId] : scope === "session" ? [(await SessionModel.findById(scopeId).select("workspace").lean<any>())?.workspace] : await WorkspaceModel.distinct("_id");
    for (const id of ids) if (id) await exportMemory(String(id)).catch((e) => console.error(`Couldn't write memories.md: ${errorKind(e)}`));
}

// memories.md in the project's memory folder: a copy to read, never read back
export async function exportMemory(workspaceId: string): Promise<void> {
    const workspace = await WorkspaceModel.findById(workspaceId).select("name").lean<any>();
    if (!workspace) return;
    const sessions = (await SessionModel.distinct("_id", { workspace: workspaceId })).map(String);
    const entries = (await MemoryModel.find({ scopeId: { $in: ["user", workspaceId, ...sessions] }, status: "active" }).sort({ kind: 1, scope: 1, createdAt: 1 }).lean<any[]>()).filter((e) => !expired(e));
    const lines = ["# Memory", "", EXPORTED, ""];
    for (const kind of MEMORY_KINDS) {
        const own = entries.filter((e) => e.kind === kind);
        if (own.length) lines.push(`## ${TITLES[kind]}`, "", ...own.map((e) => `- ${e.text.replace(/\s+/g, " ")} (${e.scope}, ${e.saidBy})`), "");
    }
    const folder = dirsFor({ id: workspaceId, name: workspace.name }, "").memory;
    const path = join(folder, "memories.md");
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
