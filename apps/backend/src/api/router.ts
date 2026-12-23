import type { IncomingMessgageType, OutgoingMessageType } from "commons/types";
import { handleIntegration } from "./marketplace";
import type { Client } from "../lib/client";
import { createWorkspace, deleteWorkspace } from "./workspaces";
import { compactSession, createSession, forkSessionMessage, deleteSession, renameSession, sessionInfo, setEffort, switchAgent, updateSessionTools } from "./sessions";
import { addMessage, readChats, stopRun } from "./chat";
import { permissionResponse } from "./approvals";
import { undoMessage } from "./undo";
import { createSkill, listSkills } from "./skills";
import { changeSettings, verifyProvider } from "./settings";
import { handleModels } from "./models";
import { memoryMessage } from "./memory";

const SHARED = new Set<string>(["integrations", "workspace-updated", "workspace-created", "workspace-deleted", "session-deleted", "session-renamed", "session-updated"]);

// Results that every tab needs; the tab that asked gets its copy as the answer
export async function handleIncomingMessage(msg: IncomingMessgageType, client: Client): Promise<OutgoingMessageType> {
    const r = (await handleIntegration(msg, (m) => client.broadcast(m), (m) => void client.send(m))) ?? (await handle(msg, client));
    if (r.type === "session-created") client.broadcastOthers({ ...r, payload: { ...r.payload, fromOtherTab: true } });
    else if (SHARED.has(r.type)) client.broadcastOthers(r);
    return r;
}

// Not async: that would let a run's next message overtake the answer to its approval card
function handle(msg: IncomingMessgageType, client: Client): Promise<OutgoingMessageType> {
    switch (msg.type) {
        case "create-workspace": return createWorkspace(msg);
        case "create-session": return createSession(msg);
        case "add-message": return addMessage(client, msg);
        case "open-session":
        case "list-sessions":
        case "search-chats": return readChats(msg);
        case "switch-agent": return switchAgent(msg);
        case "compact-session": return compactSession(msg);
        case "session-info": return sessionInfo(msg);
        case "set-effort": return setEffort(msg);
        case "fork-session": return forkSessionMessage(msg);
        case "delete-workspace": return deleteWorkspace(client, msg);
        case "delete-session": return deleteSession(msg);
        case "rename-session": return renameSession(msg);
        case "permission-response": return permissionResponse(msg);
        case "stop-run": return stopRun(msg);
        case "list-steps":
        case "undo-preview":
        case "undo":
        case "redo":
        case "task-diff": return undoMessage(client, msg);
        case "list-skills": return listSkills(msg);
        case "update-session-tools": return updateSessionTools(msg);
        case "create-skill": return createSkill(msg);
        case "update-settings": return changeSettings(msg);
        case "verify-provider": return verifyProvider(msg);
        case "list-local-models":
        case "search-models":
        case "model-details":
        case "download-model":
        case "cancel-download":
        case "delete-model":
        case "set-model-settings":
        case "load-model":
        case "eject-model": return handleModels(client, msg);
        case "list-memories":
        case "save-memory":
        case "delete-memory":
        case "confirm-memory":
        case "update-memory-now": return memoryMessage(client, msg);
        default: throw new Error(`Unknown message type: ${(msg as any).type}`);
    }
}
