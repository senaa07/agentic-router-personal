import { CompactSessionSchema, CreateSessionSchema, DeleteSessionSchema, RenameSessionSchema, SessionInfoSchema, SwitchAgentSchema, UpdateSessionToolsSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { busyWorkspaces, runningSessions } from "../lib/running";
import { errorKind } from "../lib/errors";
import { invalid } from "../middleware/validate";
import { holdWorkspace } from "../middleware/hold";
import { requireAvailable } from "../adapters/index";
import { dirsFor } from "../services/memory/store";
import { dropSession } from "../services/history/history";
import { sessionState } from "../services/runs/tasks";
import { sessionStatus } from "../services/runs/status";
import { removeDir } from "./workspaces";

export async function createSession(msg: Extract<IncomingMessgageType, { type: "create-session" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = CreateSessionSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    if (!(await WorkspaceModel.exists({ _id: data.workspaceId }))) {
        throw new Error(
            "Workspace not found. It may have been deleted.",
        );
    }
    // Throws e.g. "Codex support isn't implemented yet." for agents that can't run
    await requireAvailable(data.agent);

    const session = await SessionModel.create({
        workspace: data.workspaceId,
        agent: data.agent,
        conversation: [],
    });

    return {
        type: "session-created",
        payload: {
            id: session._id.toString(),
            workspaceId: data.workspaceId,
            agent: data.agent,
        },
    };
}

export async function renameSession(msg: Extract<IncomingMessgageType, { type: "rename-session" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = RenameSessionSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const result = await SessionModel.updateOne(
        { _id: data.sessionId },
        { name: data.name },
    );
    if (result.matchedCount === 0) {
        throw new Error("Session not found. It may have been deleted.");
    }

    return {
        type: "session-renamed",
        payload: { id: data.sessionId, name: data.name },
    };
}

export async function deleteSession(msg: Extract<IncomingMessgageType, { type: "delete-session" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = DeleteSessionSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const doomed = await SessionModel.findById(data.sessionId).select(
        "workspace",
    );
    const workspace = doomed
        ? await WorkspaceModel.findById(doomed.workspace)
        : null;
    // Held, so no undo works on the snapshots while they're dropped. Only this session's own run
    // blocks it: other sessions of the project may keep running.
    await holdWorkspace(
        String(doomed?.workspace),
        [data.sessionId],
        async () => {
            const result = await SessionModel.deleteOne({
                _id: data.sessionId,
            });
            if (result.deletedCount === 0) {
                throw new Error(
                    "Session not found. It may have been deleted.",
                );
            }
            if (workspace) {
                const dirs = dirsFor(
                    { id: String(workspace._id), name: workspace.name },
                    data.sessionId,
                );
                await removeDir(dirs.session);
                await dropSession(dirs.history, data.sessionId).catch(
                    (e) =>
                        console.error(
                            "Couldn't drop the session's snapshots:",
                            e,
                        ),
                );
            }
        },
        "The agent is still working on this session. Wait for it to finish before deleting.",
    );

    return {
        type: "session-deleted",
        payload: { id: data.sessionId },
    };
}

export async function updateSessionTools(msg: Extract<IncomingMessgageType, { type: "update-session-tools" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = UpdateSessionToolsSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const skills = [...new Set(data.skills)];
    const result = await SessionModel.updateOne(
        { _id: data.sessionId },
        { skills },
    );
    if (result.matchedCount === 0) {
        throw new Error("Session not found. It may have been deleted.");
    }

    return {
        type: "session-tools-updated",
        payload: { id: data.sessionId, skills },
    };
}

// Same checks as undo: not while the session runs or an undo holds the project. Errors come back without a
// sessionId, like undo's, so they can't end a running task in the UI.
export async function switchAgent(msg: Extract<IncomingMessgageType, { type: "switch-agent" }>): Promise<OutgoingMessageType> {
    let claimed: string | undefined;
    try {
        const { success, data, error } = SwitchAgentSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before switching provider.");
        // Claimed before the first await, so a message can't start between the checks and the update
        runningSessions.set(data.sessionId, new AbortController());
        claimed = data.sessionId;
        const session = await SessionModel.findById(data.sessionId).select("workspace agent");
        if (!session) throw new Error("Session not found. It may have been deleted.");
        if (busyWorkspaces.has(String(session.workspace))) throw new Error("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
        if (session.agent !== data.agent) {
            await requireAvailable(data.agent);
            const r = await SessionModel.updateOne({ _id: data.sessionId }, { $set: { agent: data.agent } });
            if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
        }
        return { type: "session-updated", payload: await sessionState(data.sessionId) };
    } catch (e) {
        console.error(`switch-agent failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    } finally {
        if (claimed) runningSessions.delete(claimed);
    }
}

// Same checks as switch-agent. The next run has no thread, so contextFor gives it the memory and the full handoff.
export async function compactSession(msg: Extract<IncomingMessgageType, { type: "compact-session" }>): Promise<OutgoingMessageType> {
    let claimed: string | undefined;
    try {
        const { success, data, error } = CompactSessionSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before compacting.");
        runningSessions.set(data.sessionId, new AbortController());
        claimed = data.sessionId;
        const session = await SessionModel.findById(data.sessionId).select("workspace agent");
        if (!session) throw new Error("Session not found. It may have been deleted.");
        if (busyWorkspaces.has(String(session.workspace))) throw new Error("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
        // The undo note goes to the new thread too: it has not seen it
        const r = await SessionModel.updateOne({ _id: data.sessionId }, { $unset: { [`threads.${session.agent}`]: "", [`costTotals.${session.agent}`]: "" }, $pull: { noteSeenBy: session.agent } });
        if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
        return {
            type: "notice",
            payload: { sessionId: data.sessionId, title: "Compact", text: "Started a fresh thread. The next message carries the project memory and a summary." },
        };
    } catch (e) {
        console.error(`compact-session failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    } finally {
        if (claimed) runningSessions.delete(claimed);
    }
}

// /status and /memory: read-only, from this session's files and this project's memory folder. Errors carry no sessionId.
export async function sessionInfo(msg: Extract<IncomingMessgageType, { type: "session-info" }>): Promise<OutgoingMessageType> {
    try {
        const { success, data, error } = SessionInfoSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        return await sessionStatus(data);
    } catch (e) {
        console.error(`session-info failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    }
}
