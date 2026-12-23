import { SessionModel } from "db/client";
import { busyWorkspaces, runningSessions } from "../lib/running";

// Runs fn with the workspace held, if it isn't held already and none of the `watch` sessions is running
export async function holdWorkspace<T>(
    workspaceId: string,
    watch: string[],
    fn: () => Promise<T>,
    running = "Wait for the running task in this project to finish first.",
): Promise<T> {
    // No await from here to the claim: a run can't slip in between
    if (busyWorkspaces.has(workspaceId)) throw new Error("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
    if (watch.some((id) => runningSessions.has(id))) throw new Error(running);
    busyWorkspaces.add(workspaceId);
    try {
        return await fn();
    } finally {
        busyWorkspaces.delete(workspaceId);
    }
}

// Undo, redo and preview: holds the session's workspace, refusing if any session of it is running
export async function holdSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const session = await SessionModel.findById(sessionId).select("workspace");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const workspaceId = String(session.workspace);
    const ids = (await SessionModel.distinct("_id", { workspace: workspaceId })).map(String);
    return holdWorkspace(workspaceId, ids, fn);
}
