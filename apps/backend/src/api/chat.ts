import { MAX_MESSAGE_CHARS, AddMessageSchema, ListSessionsSchema, OpenSessionSchema, SearchChatsSchema, StopRunSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { runningSessions } from "../lib/running";
import { errorKind } from "../lib/errors";
import { invalid } from "../middleware/validate";
import { sendMessage } from "../services/runs/sendMessage";
import type { Client } from "../lib/client";
import { listSessions, openSession, searchChats } from "../services/chat/info";

export async function addMessage(client: Client, msg: Extract<IncomingMessgageType, { type: "add-message" }>): Promise<OutgoingMessageType> {
    // Without a sessionId: with one the UI would end a task that is running
    const text = (msg.payload as { message?: unknown } | undefined)?.message;
    if (typeof text === "string" && text.length > MAX_MESSAGE_CHARS) {
        return { type: "error", payload: { message: `This message is too long (${text.length} characters, ${MAX_MESSAGE_CHARS} at most). Put it in a file and point the agent at it.` } };
    }
    const { success, data, error } = AddMessageSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }
    return sendMessage(client, data);
}

export async function stopRun(msg: Extract<IncomingMessgageType, { type: "stop-run" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = StopRunSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const controller = runningSessions.get(data.sessionId);
    if (!controller) {
        throw new Error("The agent isn't running on this session.");
    }
    // The run's own add-message handler then saves and sends the "stopped" reply
    controller.abort();

    return {
        type: "stop-requested",
        payload: { sessionId: data.sessionId },
    };
}

// Reading a chat: its pages, a project's list and search. Errors carry no sessionId, so they can't end a running task in the UI.
export async function readChats(msg: Extract<IncomingMessgageType, { type: "open-session" | "list-sessions" | "search-chats" }>): Promise<OutgoingMessageType> {
    try {
        if (msg.type === "open-session") {
            const { success, data, error } = OpenSessionSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            return await openSession(data);
        }
        if (msg.type === "list-sessions") {
            const { success, data, error } = ListSessionsSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            return { type: "session-list", payload: { workspaceId: data.workspaceId, ...(await listSessions(data.workspaceId, data.before)) } };
        }
        const { success, data, error } = SearchChatsSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        return { type: "search-results", payload: { query: data.query, hits: await searchChats(data.query, data.workspaceId) } };
    } catch (e) {
        console.error(`${msg.type} failed: ${errorKind(e)}`);
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    }
}
