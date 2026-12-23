import { CompactSessionSchema, ForkSessionSchema, SetEffortSchema, CreateSessionSchema, DeleteSessionSchema, RenameSessionSchema, SessionInfoSchema, SwitchAgentSchema, UpdateSessionToolsSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { busyWorkspaces, runningSessions } from "../lib/running";
import { errorKind } from "../lib/errors";
import { invalid } from "../middleware/validate";
import { holdWorkspace } from "../middleware/hold";
import { requireAvailable } from "../adapters/index";
import { dirsFor } from "../services/memory/store";
import { dropSession } from "../services/history/history";
import { compactThread } from "../services/runs/compact";
import { forkSession } from "../services/runs/fork";
import { sessionState } from "../services/runs/tasks";
import { sessionStatus } from "../services/runs/status";
import { removeDir } from "./workspaces";
import { deleteChat } from "../services/chat/store";
import { sessionInfo as chatRow } from "../services/chat/info";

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
        storage: 2,
    });

    return {
        type: "session-created",
        payload: {
            id: session._id.toString(),
            workspaceId: data.workspaceId,
            agent: data.agent,
            session: await chatRow(session._id.toString()),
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
            if (!(await SessionModel.exists({ _id: data.sessionId }))) {
                throw new Error(
                    "Session not found. It may have been deleted.",
                );
            }
            // The messages first: a stop half way leaves a chat that can be deleted again
            await deleteChat(data.sessionId);
            await SessionModel.deleteOne({ _id: data.sessionId });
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
            const r = await SessionModel.updateOne({ _id: data.sessionId }, { $set: { agent: data.agent }, $unset: { "totals.contextAgent": "" } }); // switching back shows none until its next answer
            if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
        }
        return { type: "session-updated", payload: await sessionState(data.sessionId, []) };
    } catch (e) {
        console.error(`switch-agent failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    } finally {
        if (claimed) runningSessions.delete(claimed);
    }
}

// Same checks as switch-agent. The provider's own compact keeps the thread; one without starts a fresh thread, and contextFor gives it the memory and the full handoff.
export async function compactSession(msg: Extract<IncomingMessgageType, { type: "compact-session" }>): Promise<OutgoingMessageType> {
    let claimed: string | undefined;
    try {
        const { success, data, error } = CompactSessionSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before compacting.");
        const controller = new AbortController(); // stop-run ends the compact
        runningSessions.set(data.sessionId, controller);
        claimed = data.sessionId;
        const session = await SessionModel.findById(data.sessionId).select("workspace");
        if (!session) throw new Error("Session not found. It may have been deleted.");
        if (busyWorkspaces.has(String(session.workspace))) throw new Error("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
        return { type: "notice", payload: { sessionId: data.sessionId, title: "Compact", text: await compactThread(data.sessionId, controller.signal) } };
    } catch (e) {
        console.error(`compact-session failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    } finally {
        if (claimed) runningSessions.delete(claimed);
    }
}

// Like compactSession: the source session is held while the provider copies its thread
export async function forkSessionMessage(msg: Extract<IncomingMessgageType, { type: "fork-session" }>): Promise<OutgoingMessageType> {
    let claimed: string | undefined;
    try {
        const { success, data, error } = ForkSessionSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before forking.");
        const controller = new AbortController();
        runningSessions.set(data.sessionId, controller);
        claimed = data.sessionId;
        const session = await SessionModel.findById(data.sessionId).select("workspace");
        if (!session) throw new Error("Session not found. It may have been deleted.");
        if (busyWorkspaces.has(String(session.workspace))) throw new Error("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
        return await forkSession(data.sessionId, controller.signal);
    } catch (e) {
        console.error(`fork-session failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    } finally {
        if (claimed) runningSessions.delete(claimed);
    }
}

// /effort: sets the session's level ("auto" clears it); none shows it. Read by every run after.
export async function setEffort(msg: Extract<IncomingMessgageType, { type: "set-effort" }>): Promise<OutgoingMessageType> {
    try {
        const { success, data, error } = SetEffortSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        const session = data.effort
            ? await SessionModel.findByIdAndUpdate(data.sessionId, data.effort === "auto" ? { $unset: { effort: "" } } : { $set: { effort: data.effort } }, { returnDocument: "before" }).select("effort")
            : await SessionModel.findById(data.sessionId).select("effort");
        if (!session) throw new Error("Session not found. It may have been deleted.");
        const text = !data.effort ? `Effort is ${session.effort ?? "the provider's default"}. Use /effort low, medium, high, xhigh, max or auto.` : data.effort === "auto" ? "Effort is back to the provider's default." : `Effort is ${data.effort} from the next message on.`;
        return { type: "notice", payload: { sessionId: data.sessionId, title: "Effort", text } };
    } catch (e) {
        console.error(`set-effort failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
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
