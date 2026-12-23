// What the page is told about chats without their whole history: the list, one page of messages, and search.
import { SessionModel } from "db/client";
import type { ChatIncoming, ChatOutgoing, SearchHit, SessionInfo, SessionTotals, Task } from "commons/types";
import type { AgentId } from "commons/types";
import { timed } from "../../lib/metrics";
import { pendingRequests } from "../runs/approvals";
import * as chat from "./store";
import { isLive, liveState } from "./live";

export const LIST_SIZE = 50;
const FIELDS = "workspace agent name title skills redo.snapshot count totals updatedAt lastTask";
const NO_TOTALS: SessionTotals = { responses: 0, durationMs: 0, inputTokens: 0, outputTokens: 0 };
const gone = () => new Error("Session not found. It may have been deleted.");

const waitingFor = () => pendingRequests().flatMap((m) => (m.type === "permission-request" ? [m.payload] : []));
const updated = (d: any): Date => d.updatedAt ?? d._id.getTimestamp();

export async function sessionInfos(docs: any[]): Promise<SessionInfo[]> {
    const interrupted = new Set(await chat.interruptedChats(docs.filter((d) => d.lastTask).map((d) => String(d._id))));
    const waiting = new Set(waitingFor().map((p) => p.sessionId));
    return Promise.all(
        docs.map(async (d) => {
            const id = String(d._id);
            const continuable = interrupted.has(id) ? (await chat.continuableTask(id))?.n : undefined;
            // Context numbers of another provider, or stored before theirs was recorded, are left out
            const { contextAgent, contextTokens, contextWindow, ...totals } = d.totals ?? {};
            return {
                id,
                agent: d.agent as AgentId,
                ...(d.name && { name: d.name }),
                ...(d.title && { title: d.title }),
                skills: d.skills ?? [],
                canRedo: !!d.redo,
                count: d.count ?? 0,
                totals: { ...NO_TOTALS, ...totals, ...(contextAgent === d.agent && { contextTokens, contextWindow }) },
                updatedAt: updated(d).toISOString(),
                running: isLive(id),
                waiting: waiting.has(id),
                ...(continuable && { continuable }),
            };
        }),
    );
}

export async function sessionInfo(sessionId: string): Promise<SessionInfo> {
    const doc = await SessionModel.findById(sessionId).select(FIELDS).lean();
    if (!doc) throw gone();
    return (await sessionInfos([doc]))[0]!;
}

// A project's chats, newest first. `before` is the `next` of the answer before (or just a date)
export async function listSessions(workspaceId: string, before?: string): Promise<{ sessions: SessionInfo[]; next?: string }> {
    const [at, id] = (before ?? "").split("_");
    const date = at ? new Date(at) : undefined;
    if (date && Number.isNaN(date.getTime())) throw new Error("That list position isn't valid.");
    const older = date && (/^[0-9a-f]{24}$/i.test(id ?? "") ? { $or: [{ updatedAt: { $lt: date } }, { updatedAt: date, _id: { $lt: id } }] } : { updatedAt: { $lt: date } });
    const docs = await SessionModel.find({ workspace: workspaceId, ...older }).select(FIELDS).sort({ updatedAt: -1, _id: -1 }).limit(LIST_SIZE + 1).lean();
    const shown = docs.slice(0, LIST_SIZE);
    const last = shown[shown.length - 1];
    return { sessions: await sessionInfos(shown), ...(docs.length > LIST_SIZE && last && { next: `${updated(last).toISOString()}_${last._id}` }) };
}

export function openSession(data: Extract<ChatIncoming, { type: "open-session" }>["payload"]): Promise<Extract<ChatOutgoing, { type: "session-page" }>> {
    const { sessionId, before, after, around } = data;
    const at = before !== undefined ? "before" : after !== undefined ? "after" : around !== undefined ? "around" : "latest";
    return timed("page open", async () => {
        for (;;) {
            const version = chat.savedCount(sessionId);
            const state = await SessionModel.findById(sessionId).select("storage convertError").lean();
            if (state?.storage !== 2 && state?.convertError) throw chat.unconverted(state.convertError);
            const session = await sessionInfo(sessionId);
            const { messages, hasOlder, hasNewer } = await chat.page(sessionId, { before, after, around });
            const tasks: Task[] = chat.clientTasks(await chat.tasksOf(sessionId, { ns: [...new Set(messages.flatMap((m) => (m.n ? [m.n] : [])))] }));
            // A message saved while we read would be in neither the page nor what follows it: read again
            if (chat.savedCount(sessionId) !== version) continue;
            // Nothing is awaited from here to the send, so the text ends exactly where the next piece starts
            const run = at === "latest" ? liveState(sessionId) : undefined;
            const { replyId, ...live } = run ?? {};
            return {
                type: "session-page",
                payload: {
                    session, messages, tasks, hasOlder, hasNewer, at,
                    ...(run && !messages.some((m) => m.id === replyId) && { live: { ...(live as Omit<NonNullable<typeof run>, "replyId">), approvals: waitingFor().filter((p) => p.sessionId === sessionId).map((p) => p.request) } }),
                },
            };
        }
    });
}

// Chats whose name or first prompt has every word, then prompts that have every word
export async function searchChats(query: string, workspaceId?: string): Promise<SearchHit[]> {
    const where = workspaceId ? { workspace: workspaceId } : {};
    const words = query.split(/\s+/).filter(Boolean).map((w) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    const named = await SessionModel.find({ ...where, $and: words.map((w) => ({ $or: [{ name: w }, { title: w }] })) }).select("workspace name title updatedAt").sort({ updatedAt: -1 }).limit(20).lean();
    const ids = workspaceId ? (await SessionModel.distinct("_id", where)).map(String) : undefined;
    const prompts = await chat.searchPrompts(query, ids);
    const docs = await SessionModel.find({ _id: { $in: prompts.map((p) => p.sessionId) } }).select("workspace name title").lean();
    const known = new Map([...named, ...docs].map((d: any) => [String(d._id), d]));
    const label = (d: any): string => d.name || d.title || "New chat";
    return [
        // A title is the start of the first prompt: not listed twice when that prompt matched
        ...named.filter((d: any) => !prompts.some((p) => p.sessionId === String(d._id)) || words.every((w) => w.test(d.name ?? ""))).map((d: any) => ({ sessionId: String(d._id), workspaceId: String(d.workspace), label: label(d), text: label(d), at: updated(d).toISOString() })),
        // A chat being deleted may still have messages
        ...prompts.flatMap((p) => {
            const d = known.get(p.sessionId);
            return d ? [{ ...p, workspaceId: String(d.workspace), label: label(d) }] : [];
        }),
    ];
}
