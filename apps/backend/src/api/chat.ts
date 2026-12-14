import { AddMessageSchema, StopRunSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { runningSessions } from "../lib/running";
import { invalid } from "../middleware/validate";
import { sendMessage } from "../services/runs/sendMessage";
import type { Client } from "../lib/client";

export async function addMessage(client: Client, msg: Extract<IncomingMessgageType, { type: "add-message" }>): Promise<OutgoingMessageType> {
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
