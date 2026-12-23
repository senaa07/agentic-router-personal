import { join } from "node:path";
import type { AgentId, Message, Task } from "commons/types";
import { SessionModel } from "db/client";
import { rulesFile, rulesNote, rulesText, checkedUpTo } from "../memory/rules";
import { buildContext, buildHandoff, readSteps } from "../memory/store";
import type { TaskRun } from "./tasks";

// A damaged document (e.g. threads: null) counts as empty
const plainRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// Records that this provider got the handoff (up to task n) and the undo note. Each write is one atomic update.
// The note goes away once every provider with a thread has had it; the exact-text condition keeps a newer note.
export async function markDelivered(sessionId: string, agent: AgentId, n: number, note?: string, review?: string) {
    await SessionModel.updateOne({ _id: sessionId }, { $set: { [`seen.${agent}`]: n }, $pull: { compacted: agent } });
    // Only the review result this run's context carried; a newer one stays
    if (review) await SessionModel.updateOne({ _id: sessionId, "pendingReview.agent": agent, "pendingReview.text": review }, { $unset: { pendingReview: "" } });
    if (!note) return;
    await SessionModel.updateOne({ _id: sessionId, pendingNote: note }, { $addToSet: { noteSeenBy: agent } });
    const session = await SessionModel.findById(sessionId).select("threads");
    const providers = new Set([agent, ...Object.entries(plainRecord(session?.threads)).filter(([, id]) => id).map(([a]) => a)]);
    await SessionModel.updateOne(
        { _id: sessionId, pendingNote: note, noteSeenBy: { $all: [...providers] } },
        { $unset: { pendingNote: "", pendingPaths: "", noteSeenBy: "" } },
    );
}

// The thread's running total cost before a run. Sessions from before have no stored total: the cost of that agent's last reply was one.
export function threadCost(session: { costTotals?: unknown; threads?: unknown; tasks: unknown[]; conversation: Message[] }, agent: AgentId): number {
    const stored = plainRecord(session.costTotals)[agent];
    if (typeof stored === "number" && Number.isFinite(stored)) return stored;
    if (!plainRecord(session.threads)[agent]) return 0;
    let cost = 0;
    let current: AgentId | undefined;
    for (const m of session.conversation) {
        if (m.role === "user") current = (session.tasks as Task[]).find((t) => t.messageId === m.id)?.agent;
        else if (current === agent && typeof m.payload.usage?.costUsd === "number") cost = m.payload.usage.costUsd;
    }
    return cost;
}

// What the agent is told besides the user's message. Memory is information only: nothing read here reaches the policy.
export async function contextFor(
    session: { tasks: unknown[]; threads?: unknown; seen?: unknown; conversation: Message[]; compacted?: unknown; pendingReview?: unknown },
    agent: AgentId,
    dirs: TaskRun["dirs"],
    memoryDir: string,
    pendingNote: string | undefined,
    readOnly: boolean,
    rules: string | undefined, // the session rules file as it was before this run; undefined: they can't be used
    chain?: Task[], // the continued task and those it continued
    cap?: number, // the most characters this model can take
): Promise<string> {
    const tasks = session.tasks as Task[];
    const threads = plainRecord(session.threads) as Partial<Record<AgentId, string>>;
    // seen: the last task of this agent's whose context was really delivered; other providers' later tasks are news to it
    const seen = Number(plainRecord(session.seen)[agent]) || 0;
    const unseen = threads[agent] ? tasks.filter((t) => t.agent !== agent && t.n > seen) : tasks; // no thread: its own tasks too
    // A compacted thread lost the memory and the rules, so it counts as new
    const fresh = !threads[agent] || unseen.length > 0 || (Array.isArray(session.compacted) && session.compacted.includes(agent));
    const review = plainRecord(session.pendingReview);
    let handoff: ((room: number) => string) | undefined;
    // Continuing always brings the continued task's handoff, even to a provider that is caught up
    if (chain || (fresh && unseen.length)) {
        const read = (t: Task) => readSteps(dirs.session, t).catch((e) => (console.warn("Couldn't read steps for the handoff:", e?.code ?? e?.name), [] as Awaited<ReturnType<typeof readSteps>>));
        // Main task: when continuing, the nearest task of the chain with steps (a continuation that failed at once has none),
        // else the continued one; otherwise the latest unseen task with steps, else the latest unseen
        let main: Task | undefined;
        let mainSteps: Awaited<ReturnType<typeof readSteps>> = [];
        for (const t of chain ?? [...unseen].reverse()) {
            const found = await read(t);
            if (found.length) [main, mainSteps] = [t, found];
            if (main) break;
        }
        main ??= chain?.[0] ?? unseen[unseen.length - 1]!;
        const steps = new Map([[main.n, mainSteps]]);
        const i = session.conversation.findIndex((m) => m.id === main.messageId);
        const reply = i < 0 ? undefined : session.conversation.slice(i + 1).find((m) => m.role === "assistant");
        // The session's latest plan that still stands, whichever task is being handed over
        let planPath: string | undefined;
        for (const t of [...tasks].reverse()) {
            const file = join(dirs.session, t.agent, `${String(t.n).padStart(3, "0")}.plan.md`);
            if (t.command === "plan" && t.status !== "undone" && (await Bun.file(file).exists())) {
                planPath = file;
                break;
            }
        }
        handoff = (room) =>
            buildHandoff({ tasks: unseen, main, steps, lastMessage: reply?.payload.message, sessionDir: dirs.session, planPath }, room);
    } else if (fresh && !tasks.length && session.conversation.length) {
        // From before tasks were recorded: all there is to hand over is the last exchange
        const last = (role: Message["role"]) => session.conversation.findLast((m) => m.role === role)?.payload.message.replace(/\s+/g, " ").trim();
        const user = last("user");
        const assistant = last("assistant");
        handoff = () => [user && `The user's last message: "${user.slice(0, 800)}"`, assistant && `The assistant's last message: "${assistant.slice(-800)}"`].filter(Boolean).join("\n");
    }
    // Tasks after the rules' "checked up to" line that nobody has checked (the task about to start is not one of them)
    const unchecked = tasks.filter((t) => t.n > checkedUpTo(rules ?? "") && t.status !== "undone").map((t) => t.n);
    const next = tasks.reduce((max, t) => Math.max(max, t.n), 0) + 1;
    return buildContext({
        memoryDir, fresh, handoff, pendingNote, readOnly, cap,
        review: review.agent === agent && typeof review.text === "string" ? review.text.slice(0, 2000) : undefined,
        ...(rules !== undefined && {
            rules: (room: number) => rulesText(rules, rulesFile(dirs.session), room),
            rulesNote: rulesNote(dirs.session, next, unchecked, readOnly),
        }),
    });
}
