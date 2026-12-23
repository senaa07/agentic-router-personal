import { deleteVectors } from "../services/memory/vectors";
import { rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { CreateWorkspaceSchema, DeleteWorkspaceSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { MemoryModel, SessionModel, WorkspaceModel } from "db/client";
import { dropCursor } from "../services/cursor/sync";
import { invalid } from "../middleware/validate";
import { holdWorkspace } from "../middleware/hold";
import { realPath, unsafeWorkspace } from "../adapters/index";
import { dirsFor } from "../services/memory/store";
import { deleteChat } from "../services/chat/store";
import type { Client } from "../lib/client";

// Only ever called with paths from dirsFor
export async function removeDir(path: string) {
    await rm(path, { recursive: true, force: true }).catch((e) =>
        console.error(`Couldn't delete ${path}:`, e),
    );
}

export async function createWorkspace(msg: Extract<IncomingMessgageType, { type: "create-workspace" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = CreateWorkspaceSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    // Normalizes trailing slashes and ".." so the same folder can't be added twice
    const info = await stat(resolve(data.path)).catch(() => null);
    if (!info?.isDirectory()) {
        throw new Error(`Folder not found: ${resolve(data.path)}`);
    }
    const unsafe = await unsafeWorkspace(data.path);
    if (unsafe) throw new Error(unsafe);
    // Canonical path (symlinks, case, "..", trailing slash), so the sandbox root
    // and the duplicate check can't be fooled by another spelling
    const path = await realPath(data.path);
    if (await WorkspaceModel.exists({ path })) {
        throw new Error(`Workspace already added: ${path}`);
    }

    // Last folder name; resolve() already stripped any trailing slash
    const name = path.split("/").pop();
    if (!name) {
        throw new Error(`Can't use the root folder as a workspace`);
    }

    const workspace = await WorkspaceModel.create({
        path,
        name,
        createdAt: new Date(),
    });

    return {
        type: "workspace-created",
        payload: {
            id: workspace._id.toString(),
            path: workspace.path,
            name: workspace.name,
        },
    };
}

export async function deleteWorkspace(client: Client, msg: Extract<IncomingMessgageType, { type: "delete-workspace" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = DeleteWorkspaceSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const sessionIds = await SessionModel.distinct("_id", {
        workspace: data.workspaceId,
    });
    // Held, so no undo works on the snapshots while they're deleted
    await holdWorkspace(
        data.workspaceId,
        sessionIds.map(String),
        async () => {
            const workspace = await WorkspaceModel.findById(
                data.workspaceId,
            );
            if (workspace) await dropCursor(workspace, (m) => client.broadcast(m)); // its Cursor entries and env files; never fails
            // The chats first: a stop half way leaves a project that can be deleted again
            for (const id of sessionIds) await deleteChat(String(id));
            // A session can't exist without its workspace
            await SessionModel.deleteMany({
                workspace: data.workspaceId,
            });
            await deleteVectors({ w: data.workspaceId });
            await MemoryModel.deleteMany({ scope: "project", scopeId: data.workspaceId });
            const result = await WorkspaceModel.deleteOne({
                _id: data.workspaceId,
            });
            if (result.deletedCount === 0) {
                throw new Error(
                    "Workspace not found. It may have been deleted.",
                );
            }
            // The records are gone, so a failed folder delete is only logged
            if (workspace) {
                const ws = {
                    id: String(workspace._id),
                    name: workspace.name,
                };
                const first = dirsFor(ws, "");
                await removeDir(first.memory);
                await removeDir(first.history);
                for (const id of sessionIds) {
                    await removeDir(dirsFor(ws, String(id)).session);
                }
            }
        },
        "The agent is still working in this workspace. Wait for it to finish before deleting.",
    );

    return {
        type: "workspace-deleted",
        payload: { id: data.workspaceId },
    };
}
