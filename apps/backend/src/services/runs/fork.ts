import { cp, readFile, stat, writeFile } from "node:fs/promises";
import type { AgentId, OutgoingMessageType } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { getAdapter, realPath, requireAvailable } from "../../adapters/index";
import { dirsFor } from "../memory/store";
import { pauseOpenGoal } from "./goal";
import { rulesDir, rulesFile } from "../memory/rules";
import { copyMessages, deleteChat } from "../chat/store";
import { sessionInfo } from "../chat/info";

// /fork: a new session in the same workspace. The provider copies its thread; the chat and the session rules are copied here.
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
    // A copy of the rules the session has learned; a session without any has nothing to copy
    const from = rulesDir(dirsFor({ id: String(workspace._id), name: workspace.name }, sessionId).session);
    if (await stat(from).then(() => true, () => false)) {
        const to = dirsFor({ id: String(workspace._id), name: workspace.name }, String(made._id)).session;
        await cp(from, rulesDir(to), { recursive: true });
        // The copy has no tasks yet: its first ones are checked from task 1
        const file = rulesFile(to);
        if (await stat(file).then(() => true, () => false)) await writeFile(file, (await readFile(file, "utf8")).replace(/^Checked up to task \d+/im, "Checked up to task 0"));
    }
    return { type: "session-created", payload: { id: String(made._id), workspaceId: String(workspace._id), agent, name, session: await sessionInfo(String(made._id)) } };
}
