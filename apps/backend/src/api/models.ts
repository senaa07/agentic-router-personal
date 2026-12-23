import { DownloadModelSchema, ListLocalModelsSchema, LocalModelSchema, ModelDetailsSchema, SearchModelsSchema, LoadModelSchema, SetModelSettingsSchema, type IncomingMessgageType, type ModelsIncoming, type OutgoingMessageType } from "commons/types";
import type { Client } from "../lib/client";
import { invalid } from "../middleware/validate";
import { modelDetails, searchModels } from "../services/models/hub";
import { announceModels, cancelDownload, deleteModel, ejectModel, localState, saveSettings, startDownload, startLoad } from "../services/models/library";

function read<T>(type: string, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, payload: unknown): T {
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw invalid(type, parsed.error);
    return parsed.data;
}

// The answer goes to the tab that asked; a changed state goes to every other tab too
export async function handleModels(client: Client, msg: Extract<IncomingMessgageType, { type: ModelsIncoming["type"] }>): Promise<OutgoingMessageType> {
    const all = (m: OutgoingMessageType) => client.broadcast(m);
    switch (msg.type) {
        case "search-models": {
            const { query, sort, cursor } = read(msg.type, SearchModelsSchema, msg.payload);
            return { type: "model-search", payload: await searchModels(query, sort, cursor) };
        }
        case "model-details":
            return { type: "model-details", payload: await modelDetails(read(msg.type, ModelDetailsSchema, msg.payload).repo) };
        case "list-local-models":
            read(msg.type, ListLocalModelsSchema, msg.payload);
            break;
        case "download-model": {
            const { repo, tag } = read(msg.type, DownloadModelSchema, msg.payload);
            await startDownload(repo, tag, all);
            break;
        }
        case "cancel-download":
            cancelDownload(read(msg.type, LocalModelSchema, msg.payload).name);
            break;
        case "delete-model":
            await deleteModel(read(msg.type, LocalModelSchema, msg.payload).name);
            break;
        case "set-model-settings": {
            const { name, settings } = read(msg.type, SetModelSettingsSchema, msg.payload);
            await saveSettings(name, settings);
            break;
        }
        case "load-model": {
            const { name, settings } = read(msg.type, LoadModelSchema, msg.payload);
            await startLoad(name, settings, all);
            break;
        }
        case "eject-model":
            await ejectModel(read(msg.type, LocalModelSchema, msg.payload).name);
            break;
    }
    await announceModels(await localState(), all);
    // Read again: a download can end while the lists above are being made, and must not come back as running
    const answer: OutgoingMessageType = { type: "local-models", payload: await localState() };
    if (msg.type !== "list-local-models") client.broadcastOthers(answer);
    return answer;
}
