import { SessionModel, WorkspaceModel } from "db/client";
import { getAdapter, realPath } from "../../adapters/index";

// A Codex goal a run left active (the server crashed, or so did we) would start working on its own at the next resume.
// Before any run on that thread it is paused through a fresh app server; if that fails, nothing resumes. The caller holds the session.
export async function pauseOpenGoal(sessionId: string, signal: AbortSignal): Promise<void> {
    const session = await SessionModel.findById(sessionId).select("goalOpen threads workspace agent");
    if (!session?.goalOpen || session.agent !== "codex") return;
    const thread = (session.threads as Record<string, string> | undefined)?.codex;
    const workspace = await WorkspaceModel.findById(session.workspace);
    const adapter = getAdapter("codex");
    if (thread && workspace && adapter.pauseGoal) {
        try {
            await adapter.pauseGoal({ cwd: await realPath(workspace.path), thread, signal });
        } catch (e) {
            throw new Error(`Codex's earlier goal is still active and couldn't be paused, so nothing was run: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    await SessionModel.updateOne({ _id: sessionId }, { $unset: { goalOpen: "" } });
}
