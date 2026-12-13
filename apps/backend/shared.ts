import type { AgentId, Message, Workspace } from "commons/types";
import { SessionModel } from "db/client";
import { clientTasks, type StoredTask } from "./tasks";

// Sessions with an agent run in progress -> the controller that stops it. Shared across connections.
// ponytail: in-memory, so it only works with a single backend process
export const runningSessions = new Map<string, AbortController>();

// First validation issue as a readable sentence, e.g. "Invalid add-message request: Message can't be empty"
export function invalid(type: string, error: { issues: { message: string }[] }) {
    return new Error(
        `Invalid ${type} request: ${error.issues[0]?.message ?? "bad payload"}`,
    );
}

type WorkspaceDoc = { _id: unknown; name: string; path: string; integrations?: unknown[] };
type SessionDoc = Awaited<ReturnType<typeof SessionModel.find>>[number];

// A project as the browser sees it, with its sessions
export function toClientWorkspace(w: WorkspaceDoc, sessions: SessionDoc[]): Workspace {
    return {
        id: String(w._id),
        name: w.name,
        path: w.path,
        integrations: (w.integrations ?? []).map(String),
        sessions: sessions
            .filter((s) => String(s.workspace) === String(w._id))
            .map((s) => ({
                id: s._id.toString(),
                agent: s.agent as AgentId,
                name: s.name ?? undefined,
                messages: s.conversation as Message[],
                skills: s.skills,
                tasks: clientTasks(s.tasks as StoredTask[]),
                canRedo: !!s.redo,
            })),
    };
}
