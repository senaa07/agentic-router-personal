import type { AgentId, OutgoingMessageType } from "commons/types";
import { MemoryModel, SessionModel, WorkspaceModel } from "db/client";
import { getAdapter, realPath, requireAvailable } from "../../adapters/index";
import { pauseOpenGoal } from "./goal";
import { copyMessages, deleteChat } from "../chat/store";
import { sessionInfo } from "../chat/info";

// /fork: a new session in the same workspace. The provider copies its thread; the chat and its memory are copied here.
// Tasks and undo history are not: the copy starts with none. The caller holds the session (runningSessions).
export async function forkSession(sessionId: string, signal: AbortSignal): Promise<OutgoingMessageType> {
    const session = await SessionModel.findById(sessionId);
    const workspace = session && (await WorkspaceModel.findById(session.workspace));
    if (!session || !workspace) throw new Error("Session not found. It may have been deleted.");
    const agent = session.agent as AgentId;
    const adapter = await requireAvailable(agent);
    const thread = (session.threads as Partial<Record<AgentId, string>> | undefined)?.[agent];
    if (!thread) throw new Error(`There is nothing to copy yet: ${adapter.name} has no thread in this session.`);
    await pauseOpenGoal(sessionId, signal);
    if (!adapter.fork) throw new Error(`${adapter.name} can't fork a session.`);
    const copy = await adapter.fork({ cwd: await realPath(workspace.path), thread, signal });
    const total = (session.costTotals as Partial<Record<AgentId, number>> | undefined)?.[agent];
    const name = `${session.name ?? "Session"} (fork)`.slice(0, 100);
    const made = await SessionModel.create({
        workspace: session.workspace,
        agent,
        storage: 2,
        count: session.count,
        lastSeq: session.lastSeq,
        title: session.title,
        totals: session.totals,
        threads: { [agent]: copy },
        ...(total !== undefined && { costTotals: { [agent]: total } }),
        skills: session.skills,
        effort: session.effort,
        // What the thread has been told is the copy's too
        pendingNote: session.pendingNote,
        noteSeenBy: session.noteSeenBy,
        compacted: session.compacted,
        pendingReview: session.pendingReview,
        name,
    });
    try {
        await copyMessages(sessionId, String(made._id));
    } catch (e) {
        // Half a copy would pass for the whole chat
        await deleteChat(String(made._id));
        await SessionModel.deleteOne({ _id: made._id });
        throw e;
    }
    // What was remembered for this chat only holds in the copy too. Where it was said stays the first chat
    const kept = await MemoryModel.find({ scope: "session", scopeId: sessionId, status: "active" }).select("-_id").lean();
    if (kept.length) await MemoryModel.insertMany(kept.map((d) => ({ ...d, scopeId: String(made._id) })));
    return { type: "session-created", payload: { id: String(made._id), workspaceId: String(workspace._id), agent, name, session: await sessionInfo(String(made._id)) } };
}
