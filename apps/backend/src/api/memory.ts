import { ConfirmMemorySchema, DeleteMemorySchema, ListMemoriesSchema, SaveMemorySchema, UpdateMemoryNowSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import type { Client } from "../lib/client";
import { invalid } from "../middleware/validate";
import { confirmEntry, deleteEntry, listEntries, saveEntry } from "../services/memory/entries";
import { importOld } from "../services/memory/importOld";
import { dirsFor } from "../services/memory/store";
import { memoryWriter } from "../services/memory/writer";

async function memories(ids: { workspaceId?: string; sessionId?: string }): Promise<OutgoingMessageType> {
    const workspaceId = ids.workspaceId ?? (ids.sessionId ? String((await SessionModel.findById(ids.sessionId).select("workspace").lean<any>())?.workspace ?? "") : "");
    const workspace = workspaceId ? await WorkspaceModel.findById(workspaceId).select("name").lean<any>() : null;
    if (workspace) await importOld(dirsFor({ id: workspaceId, name: workspace.name }, ids.sessionId ?? ""), { workspaceId, sessionId: ids.sessionId });
    const scope = { ...ids, ...(workspace && { workspaceId }) };
    return { type: "memories", payload: { ...scope, entries: await listEntries(scope), status: await memoryWriter.status(ids.sessionId) } };
}

export async function memoryMessage(client: Client, msg: Extract<IncomingMessgageType, { type: "list-memories" | "save-memory" | "delete-memory" | "confirm-memory" | "update-memory-now" }>): Promise<OutgoingMessageType> {
    const changed: OutgoingMessageType = { type: "memories-changed", payload: {} };
    switch (msg.type) {
        case "list-memories": {
            const { success, data, error } = ListMemoriesSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            return memories(data);
        }
        case "save-memory": {
            const { success, data, error } = SaveMemorySchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            await saveEntry(data);
            break;
        }
        case "delete-memory": {
            const { success, data, error } = DeleteMemorySchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            await deleteEntry(data.id);
            break;
        }
        case "confirm-memory": {
            const { success, data, error } = ConfirmMemorySchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            await confirmEntry(data.id);
            break;
        }
        case "update-memory-now": {
            const { success, data, error } = UpdateMemoryNowSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            void memoryWriter.update(data.sessionId, client); // says memories-changed when it is done
            return memories({ sessionId: data.sessionId });
        }
    }
    client.broadcastOthers(changed);
    return changed;
}
