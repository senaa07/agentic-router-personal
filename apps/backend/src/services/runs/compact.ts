import { isConfirmed, type AgentId, type Message, type Task } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { getAdapter, realPath, requireAvailable } from "../../adapters/index";
import { dirsFor } from "../memory/store";
import { logCommand } from "./commands";
import { pauseOpenGoal } from "./goal";

// A local thread is compacted by the model that last answered in it, not whichever is first
const lastModel = (conversation: Message[], tasks: Task[]) => {
    const ours = new Set(tasks.filter((t) => t.agent === "local").map((t) => t.messageId));
    let asked: string | undefined; // the user message the replies belong to
    let model: string | undefined;
    for (const m of conversation) {
        if (m.role === "user") asked = m.id;
        else if (ours.has(asked ?? "")) model = m.payload.usage?.model ?? model;
    }
    return model;
};

// /compact: the provider's own compact on the same thread. Returns the notice text.
// A provider without one starts a fresh thread, as before. The caller holds the session (runningSessions).
export async function compactThread(sessionId: string, signal: AbortSignal, args = ""): Promise<string> {
    const session = await SessionModel.findById(sessionId).select("workspace agent threads conversation tasks");
    const workspace = session && (await WorkspaceModel.findById(session.workspace));
    if (!session || !workspace) throw new Error("Session not found. It may have been deleted.");
    const agent = session.agent as AgentId;
    const adapter = getAdapter(agent);
    const thread = (session.threads as Partial<Record<AgentId, string>> | undefined)?.[agent];
    if (!adapter.commands.compact) {
        // The undo note goes to the new thread too: it has not seen it
        await SessionModel.updateOne({ _id: sessionId }, { $unset: { [`threads.${agent}`]: "", [`costTotals.${agent}`]: "" }, $pull: { noteSeenBy: agent } });
        return "Started a fresh thread. The next message carries the project memory and a summary.";
    }
    if (!thread) return `There is nothing to compact: ${adapter.name} has no thread in this session yet.`;
    await requireAvailable(agent);
    await pauseOpenGoal(sessionId, signal);
    const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, sessionId);
    const result = await adapter.run({
        prompt: `/compact${args ? " " + args : ""}`,
        command: { name: "compact", args, route: "command", extra: "", fallback: `/compact${args ? " " + args : ""}` },
        cwd: await realPath(workspace.path),
        resume: thread,
        ...(agent === "local" && { model: lastModel(session.conversation as Message[], session.tasks as Task[]) }),
        mode: adapter.capabilities.modes.includes("default") ? "default" : "plan", // nothing runs, so the mode only has to be one it takes
        integrations: [],
        limits: {},
        signal,
        sessionDir: dirs.session,
        onSession: () => {},
        onText: () => {},
        onToolUse: () => {},
        checkTool: async () => ({ decision: "deny", reason: "Compacting runs no tools." }),
        onStep: async () => {},
        onTodos: () => {},
    });
    const confirmed = result.type === "result" && !!isConfirmed(agent, "compact", "command", result.proof);
    // The thread's total cost moved, so the next run's own cost stays its own
    if (result.totalCostUsd) await SessionModel.updateOne({ _id: sessionId }, { $set: { [`costTotals.${agent}`]: result.totalCostUsd } });
    await logCommand(dirs.session, { provider: agent, name: "compact", route: "command", sent: `/compact${args ? " " + args : ""}`, confirmed, files: [] });
    if (!confirmed) return `${adapter.name} did not compact the thread: ${result.message.trim() || (result.type === "stopped" ? "stopped" : "no sign that it ran")}`;
    // The rules and the memory were in the thread that is now a summary: the next message brings them again
    await SessionModel.updateOne({ _id: sessionId }, { $addToSet: { compacted: agent } });
    return `Compacted ${adapter.name}'s thread with its own /compact. The next message carries the project memory and the rules again.`;
}
