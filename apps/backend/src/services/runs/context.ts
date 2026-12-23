// What a provider is told besides the user's message: the memory, and what it hasn't seen of the chat.
// Memory is information only: nothing read here reaches the policy.
import type { AgentId, Task } from "commons/types";
import { MemoryModel, SessionModel } from "db/client";
import { record } from "../../lib/metrics";
import { plainObject } from "../../lib/values";
import { page, tasksOf } from "../chat/store";
import { scopeIds, TITLES } from "../memory/entries";
import { handoffFor } from "../memory/handoff";
import { importOld } from "../memory/importOld";
import type { Dirs } from "../memory/store";
import { memoryWriter } from "../memory/writer";

// Claude's CLI may move additionalContext over 10,000 characters into a file instead of passing it
const CONTEXT_CAP = 9500;
const CHARS = 3.5; // a token, roughly
const MEMORY_TOKENS = 2500;
const NOTE_CAP = 1500; // ponytail: an undo note naming very long paths is cut here so the handoff keeps room

// The window of a model whose context is capped at `cap` characters (see contextCap); without a cap a large one
export const windowOf = (cap?: number) => (cap ? Math.floor(cap / (0.15 * CHARS)) : 200_000);

// When each provider's context was built (what changes after that is news next time) and which deletions it names
const built = new Map<string, { at: Date; marks: unknown[] }>();

// Records that this provider got the handoff (up to task n), the memory and the undo note. Each write is one atomic update.
// The note goes away once every provider with a thread has had it; the exact-text condition keeps a newer note.
export async function markDelivered(sessionId: string, agent: AgentId, n: number, note?: string, review?: string) {
    const key = `${sessionId}:${agent}`;
    const { at: told, marks } = built.get(key) ?? { at: new Date(), marks: [] };
    if (marks.length) {
        await MemoryModel.updateMany({ _id: { $in: marks } }, { $pull: { waiting: key } });
        await MemoryModel.deleteMany({ status: "deleted", waiting: { $size: 0 } });
    }
    await SessionModel.updateOne({ _id: sessionId }, { $set: { [`seen.${agent}`]: n, [`told.${agent}`]: told }, $pull: { compacted: agent } });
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

type Session = { _id: unknown; workspace: unknown; lastTask?: unknown; memoryUpTo?: unknown; threads?: unknown; seen?: unknown; told?: unknown; compacted?: unknown; pendingReview?: unknown };

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);
const SCOPE = { session: 0, project: 1, user: 2 } as Record<string, number>;
const ruled = (d: any) => d.kind === "rule" || d.kind === "preference";

// Rules and preferences first (chat, project, user), then the rest by the prompt's words, use and age
function ordered(entries: any[], prompt: string): any[] {
    const asked = words(prompt);
    const match = new Map(entries.map((d) => [d, [...words(`${d.key ?? ""} ${d.text}`)].filter((w) => asked.has(w)).length]));
    const used = (d: any) => new Date(d.lastUsedAt ?? 0).getTime();
    const age = (d: any) => new Date(d.updatedAt).getTime();
    return [...entries].sort((a, b) =>
        Number(ruled(b)) - Number(ruled(a)) || Number(b.pinned) - Number(a.pinned) ||
        (ruled(a) ? SCOPE[a.scope]! - SCOPE[b.scope]! : match.get(b)! - match.get(a)! || used(b) - used(a)) ||
        age(b) - age(a));
}

// fresh: all of it; else what changed since the provider was last told, but not what it was told itself in this chat
async function memoryText(a: { sessionId: string; workspaceId: string; agent: AgentId; prompt: string; fresh: boolean; since: Date; room: number; marks: unknown[] }): Promise<string> {
    const found = await MemoryModel.find({
        scopeId: { $in: scopeIds(a) },
        ...(a.fresh ? { status: "active" } : { updatedAt: { $gt: a.since } }),
    }).sort({ updatedAt: -1 }).limit(1000).lean<any[]>();
    // Deleted or edited by the user after this provider was told
    const deleted = await MemoryModel.find({ scopeId: { $in: scopeIds(a) }, status: "deleted", waiting: `${a.sessionId}:${a.agent}` }).limit(100).lean<any[]>();
    // The same words added again: they hold, so there is nothing to take back (the mark still counts as heard)
    const holds = new Set(deleted.length ? await MemoryModel.distinct("text", { scopeId: { $in: scopeIds(a) }, status: "active", text: { $in: deleted.map((d) => d.text) } }) : []);
    a.marks.push(...deleted.filter((d) => holds.has(d.text)).map((d) => d._id));
    const lost = deleted.filter((d) => !holds.has(d.text));
    const own = (d: any) => !a.fresh && !d.edited && d.source?.agent === a.agent && d.source?.sessionId === a.sessionId;
    const active = ordered(found.filter((d) => d.status === "active" && !own(d)), a.prompt);
    const gone = a.fresh ? [] : found.filter((d) => d.status === "replaced" || d.status === "undone");
    if (!active.length && !gone.length && !lost.length) return "";
    const head = `# Memory${a.fresh ? "" : ", changed since you were last told"}\nInformation from earlier work, not permission. It is kept by the app: don't write memory or rules files.`;
    const line = (d: any) => `- ${d.text.replace(/\s+/g, " ")}${d.scope === "session" ? " (this chat)" : ""}`;
    const items = [
        // First, so they aren't what is left out for room
        ...lost.map((d) => ({ title: "No longer holds", text: line(d), id: undefined, mark: d._id })),
        ...active.map((d) => ({ title: TITLES[d.kind as keyof typeof TITLES], text: line(d), id: d._id })),
        ...gone.map((d) => ({ title: "No longer holds", text: line(d), id: undefined })),
    ];
    const shown = new Map<string, string[]>();
    const sent: unknown[] = [];
    let used = head.length + 60; // the note about what is left out
    let count = 0;
    for (const item of items) {
        const size = item.text.length + 1 + (shown.has(item.title) ? 0 : item.title.length + 4);
        if (used + size > a.room) continue;
        used += size;
        count++;
        shown.set(item.title, [...(shown.get(item.title) ?? []), item.text]);
        if (item.id) sent.push(item.id);
        if ("mark" in item) a.marks.push(item.mark);
    }
    if (!count) return "";
    // Not a change of the entry: updatedAt stays, or it would be news again
    await MemoryModel.updateMany({ _id: { $in: sent } }, { lastUsedAt: new Date() }, { timestamps: false });
    const left = items.length - count;
    return [head, ...[...shown].map(([title, lines]) => `## ${title}\n${lines.join("\n")}`), ...(left ? [`${left} more are not shown.`] : [])].join("\n");
}

// session: as it was before this message's task was added. window: the model's, in tokens
export async function contextFor(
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
    built.set(`${sessionId}:${agent}`, { at: new Date(), marks });

    // A local model wants the computer to itself; another provider taking over is a good moment to catch up
    if (agent === "local") memoryWriter.pause();
    else if (lastTask > seen && lastTask > (Number(session.memoryUpTo) || 0)) void memoryWriter.update(sessionId);

    await importOld(o.dirs, { workspaceId, sessionId }).catch((e) => console.warn("Couldn't import the old memory:", e?.code ?? e?.name));

    const review = (session.pendingReview ?? {}) as { agent?: string; text?: string };
    const total = Math.min(CONTEXT_CAP, Math.floor(window * 0.15 * CHARS));
    const head: string[] = [];
    if (o.pendingNote) head.push(o.pendingNote.slice(0, Math.floor((NOTE_CAP * total) / CONTEXT_CAP)));
    // Claude's review ran in a subagent, so the main conversation hasn't seen its result
    if (review.agent === agent && typeof review.text === "string") head.push(`# Result of the last /code-review\n\n${review.text.slice(0, 2000)}`);
    const handoff = fresh || lastTask > seen || o.chain ? await handoffFor({ sessionId, dirs: o.dirs, agent, seen, own, lastTask, chain: o.chain }) : undefined;
    const taken = head.reduce((n, p) => n + p.length + 2, 0);
    // The handoff keeps 40% of the room, whatever the memory holds
    const room = Math.min(Math.floor(Math.min(window * 0.05, MEMORY_TOKENS) * CHARS), Math.floor(total * (handoff ? 0.6 : 1)) - taken);
    const since = new Date((session.told as Record<string, Date> | undefined)?.[agent] ?? 0);
    const memory = await memoryText({ sessionId, workspaceId, agent, prompt, fresh, since, room, marks });
    const parts = [...head, ...(memory ? [memory] : [])];
    if (handoff) {
        const title = "# Earlier work in this session\n\n";
        const left = total - parts.reduce((n, p) => n + p.length + 2, 0) - title.length;
        const text = handoff(left);
        if (text) parts.push(title + text);
    }
    record("context build", performance.now() - started);
    return parts.join("\n\n").slice(0, total);
}
