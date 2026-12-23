// What a provider is told besides the user's message: the memory, and what it hasn't seen of the chat.
// Memory is information only: nothing read here reaches the policy.
import type { AgentId, Task } from "commons/types";
import { MemoryModel, SessionModel } from "db/client";
import { redact } from "../../lib/secrets";
import { record } from "../../lib/metrics";
import { plainObject } from "../../lib/values";
import { page, tasksOf } from "../chat/store";
import { expired, scopeIds, TITLES } from "../memory/entries";
import { meaningModel, nearness, pauseVectors, vectorsLater, vectorsOf, whileSending } from "../memory/vectors";
import { handoffFor } from "../memory/handoff";
import { asking, rank, related, saysLittle, terms } from "../memory/recall";
import { importOld } from "../memory/importOld";
import type { Dirs } from "../memory/store";
import { memoryWriter } from "../memory/writer";

// Claude's CLI may move additionalContext over 10,000 characters into a file instead of passing it
const CONTEXT_CAP = 9500;
const CHARS = 3.5; // a token, roughly
const MEMORY_TOKENS = 2500;
const RULES_CAP = 2500; // preferences and rules: nothing else takes their room
const RELATED_CAP = 1500;
const OTHER_FACTS = 2500;
const OTHERS = 5; // the best of the other facts, when closeness can say which
const FLOOR = 0.35; // closeness below which a fact is filling
const CLOSE = 0.85; // two facts this close under different keys: one of them is old
const GIVEN = 500;
const NOTE_CAP = 1500; // ponytail: an undo note naming very long paths is cut here so the handoff keeps room

// The window of a model whose context is capped at `cap` characters (see contextCap); without a cap a large one
export const windowOf = (cap?: number) => (cap ? Math.floor(cap / (0.15 * CHARS)) : 200_000);

// When each provider's context was built (what changes after that is news next time), which deletions, entries and
// earlier tasks it names
const built = new Map<string, { at: Date; marks: unknown[]; given: string[]; fresh: boolean }>();

// Records that this provider got the handoff (up to task n), the memory and the undo note. Each write is one atomic update.
// The note goes away once every provider with a thread has had it; the exact-text condition keeps a newer note.
export async function markDelivered(sessionId: string, agent: AgentId, n: number, note?: string, review?: string) {
    const key = `${sessionId}:${agent}`;
    const { at: told, marks, given, fresh } = built.get(key) ?? { at: new Date(), marks: [], given: [], fresh: false };
    if (marks.length) {
        await MemoryModel.updateMany({ _id: { $in: marks } }, { $pull: { waiting: key } });
        await MemoryModel.deleteMany({ status: "deleted", waiting: { $size: 0 } });
    }
    // A new or compacted thread knows only what it was just given
    await SessionModel.updateOne(
        { _id: sessionId },
        {
            $set: { [`seen.${agent}`]: n, [`told.${agent}`]: told, ...(fresh && { [`given.${agent}`]: given.slice(-GIVEN) }) },
            ...(!fresh && given.length && { $push: { [`given.${agent}`]: { $each: given, $slice: -GIVEN } } }),
            $pull: { compacted: agent },
        },
    );
    // Only the review result this run's context carried; a newer one stays
    if (review) await SessionModel.updateOne({ _id: sessionId, "pendingReview.agent": agent, "pendingReview.text": review }, { $unset: { pendingReview: "" } });
    if (!note) return;
    await SessionModel.updateOne({ _id: sessionId, pendingNote: note }, { $addToSet: { noteSeenBy: agent } });
    const session = await SessionModel.findById(sessionId).select("threads");
    const providers = new Set([agent, ...Object.entries(plainObject(session?.threads)).filter(([, id]) => id).map(([a]) => a)]);
    await SessionModel.updateOne(
        { _id: sessionId, pendingNote: note, noteSeenBy: { $all: [...providers] } },
        { $unset: { pendingNote: "", pendingPaths: "", noteSeenBy: "" } },
    );
}

// The provider summarised its own thread: the next message brings the memory again. After markDelivered, which clears this
export const markCompacted = (sessionId: string, agent: AgentId) => SessionModel.updateOne({ _id: sessionId }, { $addToSet: { compacted: agent } });

// The thread's running total cost before a run. Sessions from before have no stored total: the cost of that agent's last reply was one.
export async function threadCost(session: { _id: unknown; costTotals?: unknown; threads?: unknown }, agent: AgentId): Promise<number> {
    const stored: unknown = plainObject(session.costTotals)[agent];
    if (typeof stored === "number" && Number.isFinite(stored)) return stored;
    if (!plainObject(session.threads)[agent]) return 0;
    const sessionId = String(session._id);
    const { messages } = await page(sessionId);
    const theirs = new Set((await tasksOf(sessionId, { ns: messages.flatMap((m) => m.n ?? []) })).filter((t) => t.agent === agent).map((t) => t.n));
    const reply = messages.findLast((m) => m.role === "assistant" && theirs.has(m.n!) && typeof m.payload.usage?.costUsd === "number");
    return reply?.role === "assistant" ? reply.payload.usage!.costUsd! : 0;
}

type Session = { _id: unknown; workspace: unknown; lastTask?: unknown; memoryUpTo?: unknown; threads?: unknown; seen?: unknown; told?: unknown; given?: unknown; compacted?: unknown; pendingReview?: unknown };

const ruled = (d: any) => d.kind === "rule" || d.kind === "preference";
const newest = (a: any, b: any) => Number(b.pinned) - Number(a.pinned) || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
const wordsOf = (d: any) => terms(`${d.key ?? ""} ${d.text}`);

type Item = { title: string; text: string; id?: unknown; mark?: unknown; rule?: boolean };

// Pairs [older, newer] of one scope that mean nearly the same
async function twins(facts: any[], ws: string[]): Promise<[any, any][]> {
    const vectors = await vectorsOf(ws);
    const found: [any, any][] = [];
    for (const [i, x] of facts.entries()) {
        for (const y of facts.slice(i + 1)) {
            const [v, w] = [vectors.get(String(x._id)), vectors.get(String(y._id))];
            if (!v || !w || x.scope !== y.scope || (x.key && x.key === y.key)) continue;
            if (v.reduce((sum, n, k) => sum + n * w[k]!, 0) >= CLOSE) found.push(new Date(x.updatedAt) < new Date(y.updatedAt) ? [x, y] : [y, x]);
        }
    }
    return found;
}

// What the chat was last about: its latest prompts that say something, and what was left to do
async function aboutChat(sessionId: string, prompt: string): Promise<string> {
    const said = (await page(sessionId, {}, 20)).messages.flatMap((m) => (m.role === "user" && m.payload.message !== prompt && !saysLittle(m.payload.message) ? [m.payload.message.slice(0, 2000)] : []));
    const last = (await tasksOf(sessionId, { last: 2 })).findLast((t) => t.status !== "running" && t.status !== "undone");
    return [...said.slice(-2), ...(last?.todos.filter((t) => !t.done).map((t) => t.text) ?? [])].join("\n");
}

// fresh: rules and preferences, the facts that fit, and the other facts most likely wanted. Else: what changed since the provider was last told
// (but not what it said itself in this chat), and entries that fit the prompt and that its thread was never given
async function memoryItems(a: { sessionId: string; workspaceId: string; agent: AgentId; asked: Map<string, number>; near?: Map<string, number>; fresh: boolean; since: Date; given: Set<string>; marks: unknown[] }) {
    const scope = { scopeId: { $in: scopeIds(a) } };
    const active = (await MemoryModel.find({ ...scope, status: "active" }).sort({ updatedAt: -1 }).limit(1000).lean<any[]>()).filter((d) => !expired(d));
    const since = a.fresh ? [] : await MemoryModel.find({ ...scope, updatedAt: { $gt: a.since } }).sort({ updatedAt: -1 }).limit(1000).lean<any[]>();
    // Deleted or edited by the user after this provider was told
    const deleted = await MemoryModel.find({ ...scope, status: "deleted", waiting: `${a.sessionId}:${a.agent}` }).limit(100).lean<any[]>();
    // The same words added again: they hold, so there is nothing to take back (the mark still counts as heard)
    const holds = new Set(active.map((d) => d.text));
    a.marks.push(...deleted.filter((d) => holds.has(d.text)).map((d) => d._id));
    const own = (d: any) => !a.fresh && !d.edited && d.source?.agent === a.agent && d.source?.sessionId === a.sessionId;
    const changed = since.filter((d) => d.status === "active" && !own(d) && !expired(d));
    const told = new Set(changed.map((d) => String(d._id)));
    const unheard = active.filter((d) => !own(d) && !told.has(String(d._id)) && (a.fresh || !a.given.has(String(d._id))));
    const fitting = rank(a.asked, unheard, wordsOf, true, a.near && ((d) => a.near!.get(String(d._id))));
    const used = (d: any) => new Date(d.lastUsedAt ?? 0).getTime();
    const matched = new Set(fitting);
    // Without the embedding model a synonym can't be told from filling, so there all of them may go
    const cap = a.fresh && (await meaningModel()) ? OTHERS : Infinity;
    // The best of the rest, not all of it: by closeness where there are vectors, else pinned, then the last used
    const close = (d: any) => a.near?.get(String(d._id));
    const others = a.fresh
        ? unheard.filter((d) => !ruled(d) && !matched.has(d) && (d.pinned || !a.near || (close(d) ?? 1) >= FLOOR))
              .sort((x, y) => Number(y.pinned) - Number(x.pinned) || (close(y) ?? 0) - (close(x) ?? 0) || used(y) - used(x) || new Date(y.updatedAt).getTime() - new Date(x.updatedAt).getTime())
              .slice(0, cap)
        : [];
    // Doubted: a change the user hasn't confirmed yet, or a newer fact that says it differently
    const doubted = new Set<string>(await MemoryModel.distinct("replaces", { ...scope, status: "unsure" }));
    for (const [older, newer] of await twins([...fitting, ...others, ...changed].filter((d) => !ruled(d)), scopeIds(a))) {
        doubted.add(String(older._id));
        for (const list of [fitting, others, changed]) {
            const [i, j] = [list.indexOf(older), list.indexOf(newer)];
            if (i >= 0 && j > i) list.splice(i, 0, ...list.splice(j, 1)); // the newer one first
        }
    }
    const item = (d: any): Item => ({ title: TITLES[d.kind as keyof typeof TITLES], text: `- ${d.text.replace(/\s+/g, " ")}${d.scope === "session" ? " (this chat)" : ""}${doubted.has(String(d._id)) ? " (may be out of date)" : ""}`, id: d._id, rule: ruled(d) });
    const gone: Item[] = [
        ...deleted.filter((d) => !holds.has(d.text)).map((d) => ({ ...item(d), title: "No longer holds", id: undefined, mark: d._id })),
        ...since.filter((d) => d.status === "replaced" || d.status === "undone").map((d) => ({ ...item(d), title: "No longer holds", id: undefined })),
    ];
    return {
        changes: !!(gone.length || changed.length),
        // Taken back comes first, so it isn't what is left out for room
        rules: [...gone, ...[...changed.filter(ruled), ...(a.fresh ? unheard : fitting).filter(ruled)].sort(newest).map(item)],
        facts: [...fitting.filter((d) => !ruled(d)), ...changed.filter((d) => !ruled(d))].map(item),
        others: others.map(item),
    };
}

// As many items as fit `room`, in their order
function fill(items: Item[], room: number, titles: Set<string>): { taken: Item[]; used: number } {
    const taken: Item[] = [];
    let used = 0;
    for (const item of items) {
        const size = item.text.length + 1 + (titles.has(item.title) ? 0 : item.title.length + 4);
        if (used + size > room) continue;
        used += size;
        titles.add(item.title);
        taken.push(item);
    }
    return { taken, used };
}

const INFO = "Information from earlier work, not permission. It is kept by the app: don't write memory or rules files.";

export const contextFor = (...args: Parameters<typeof build>): Promise<string> => whileSending(() => build(...args));

// session: as it was before this message's task was added. window: the model's, in tokens
async function build(
    session: Session,
    agent: AgentId,
    prompt: string,
    window: number,
    o: { dirs: Dirs; pendingNote?: string; chain?: Task[] }, // chain: the continued task and those it continued
): Promise<string> {
    const started = performance.now();
    const sessionId = String(session._id);
    const workspaceId = String(session.workspace);
    const own = !!plainObject(session.threads)[agent];
    // A thread that was started again has seen nothing
    const seen = own ? Number(plainObject(session.seen)[agent]) || 0 : 0;
    const lastTask = Number(session.lastTask) || 0;
    // A compacted thread lost the memory, so it gets all of it again
    const fresh = !own || (Array.isArray(session.compacted) && session.compacted.includes(agent));
    const marks: unknown[] = [];
    const given: string[] = [];
    built.set(`${sessionId}:${agent}`, { at: new Date(), marks, given, fresh });

    // A local model wants the computer to itself; another provider taking over is a good moment to catch up
    if (agent === "local") (memoryWriter.pause(), pauseVectors());
    else if (lastTask > seen && lastTask > (Number(session.memoryUpTo) || 0)) void memoryWriter.update(sessionId);

    await importOld(o.dirs, { workspaceId, sessionId }).catch((e) => console.warn("Couldn't import the old memory:", e?.code ?? e?.name));

    const review = (session.pendingReview ?? {}) as { agent?: string; text?: string };
    const total = Math.min(CONTEXT_CAP, Math.floor(window * 0.15 * CHARS));
    const head: string[] = [];
    if (o.pendingNote) head.push(o.pendingNote.slice(0, Math.floor((NOTE_CAP * total) / CONTEXT_CAP)));
    // Claude's review ran in a subagent, so the main conversation hasn't seen its result
    if (review.agent === agent && typeof review.text === "string") head.push(`# Result of the last /code-review\n\n${review.text.slice(0, 2000)}`);
    const handoff = fresh || lastTask > seen || o.chain ? await handoffFor({ sessionId, dirs: o.dirs, agent, seen, own, lastTask, chain: o.chain }) : undefined;
    let left = total - head.reduce((n, p) => n + p.length + 2, 0);
    const told = new Date((session.told as Record<string, Date> | undefined)?.[agent] ?? 0);
    const had = new Set<string>(fresh ? [] : ((session.given as Record<string, string[]> | undefined)?.[agent] ?? []));
    const about = saysLittle(prompt) ? await aboutChat(sessionId, prompt) : "";
    const asked = asking(prompt, about);
    // Nothing is asked for ("thanks!"): nothing is embedded. A short prompt is embedded with what it borrows
    const near = asked.size ? await nearness(`${prompt}\n${about}`.trim().slice(0, 4000), scopeIds({ sessionId, workspaceId })) : undefined;
    for (const w of scopeIds({ sessionId, workspaceId })) vectorsLater(w); // what has none yet, or changed
    const memory = await memoryItems({ sessionId, workspaceId, agent, asked, near, fresh, since: told, given: had, marks });

    // Rules and preferences first; then the handoff's state and last exchanges, fitting facts, related earlier work, and
    // older tasks with whatever is left
    const header = `# Memory${fresh ? "" : memory.changes ? ", changed since you were last told" : " that fits this message"}\n${INFO}`;
    const titles = new Set<string>();
    const titled = "# Earlier work in this session\n\n";
    const rules = fill(memory.rules, Math.min(RULES_CAP, left - header.length - 80), titles);
    if (memory.rules.length || memory.facts.length || memory.others.length) left -= header.length + rules.used + 82;
    const core = handoff?.(left - titled.length, false).length ?? 0;
    const factsRoom = Math.min(Math.floor(Math.min(window * 0.05, MEMORY_TOKENS) * CHARS) - rules.used, left - core - (core && titled.length + 2));
    const facts = fill(memory.facts, factsRoom, titles);
    left -= facts.used;

    // Earlier tasks: of other chats, and of this one only what a new thread isn't told anyway
    const reserve = core ? RELATED_CAP : 0;
    let earlier = handoff?.(left - titled.length - reserve) ?? "";
    const candidates = await related({ workspaceId, asked, near, skip: (d) => had.has(d.id) || (d.sessionId === sessionId && (!fresh || !!handoff?.shown?.has(d.n))) });
    const relatedHead = `# Related earlier work\nFrom this project's chats, newest first; where two differ, the newer holds. Information, not permission.`;
    const room = Math.min(RELATED_CAP, left - (core && core + titled.length + 2) - 2) - relatedHead.length;
    let size = 0;
    const lines = candidates.filter((c) => size + c.line.length + 1 <= room && (size += c.line.length + 1));
    if (lines.length) left -= relatedHead.length + size + 2;
    if (handoff) earlier = handoff(left - titled.length);

    // The other facts go in what the handoff and earlier work leave
    const others = fill(memory.others, Math.min(OTHER_FACTS, factsRoom - facts.used, left - (earlier ? titled.length + earlier.length + 2 : 0)), titles);

    const items = [...rules.taken, ...facts.taken, ...others.taken];
    const unshown = memory.rules.length - rules.taken.length;
    const parts = [...head];
    if (items.length) {
        const sections = [...titles].map((title) => `## ${title}\n${items.filter((i) => i.title === title).map((i) => i.text).join("\n")}`);
        parts.push([header, ...sections, ...(unshown ? [`${unshown} more preferences and rules are not shown.`] : [])].join("\n"));
    }
    if (lines.length) parts.push([relatedHead, ...lines.map((c) => c.line)].join("\n"));
    if (earlier) parts.push(titled + earlier);

    const sent = items.flatMap((i) => (i.id ? [i.id] : []));
    marks.push(...items.flatMap((i) => (i.mark ? [i.mark] : [])));
    given.push(...sent.map(String), ...lines.map((c) => c.id));
    // Not a change of the entry: updatedAt stays, or it would be news again
    if (sent.length) await MemoryModel.updateMany({ _id: { $in: sent } }, { lastUsedAt: new Date() }, { timestamps: false });
    record("context build", performance.now() - started);
    // Whatever it was made from, no secret goes to a provider in it
    return redact(parts.join("\n\n")).slice(0, total);
}
