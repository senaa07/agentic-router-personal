import { PermissionResponseSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { invalid } from "../middleware/validate";
import { pendingApproval } from "../services/runs/approvals";

export async function permissionResponse(msg: Extract<IncomingMessgageType, { type: "permission-response" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = PermissionResponseSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const pending = pendingApproval(data.requestId);
    if (!pending) {
        throw new Error(
            "This request was already answered or the run has ended.",
        );
    }
    pending.answer(data.allow); // resumes the paused run
    return {
        type: "permission-resolved",
        payload: {
            sessionId: pending.sessionId,
            requestId: data.requestId,
        },
    };
}
