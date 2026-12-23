import { ListStepsSchema, RedoSchema, TaskDiffSchema, UndoSchema, type IncomingMessgageType, type OutgoingMessageType } from "commons/types";
import { errorKind } from "../lib/errors";
import { timed } from "../lib/metrics";
import { invalid } from "../middleware/validate";
import { holdSession } from "../middleware/hold";
import { sessionState } from "../services/runs/tasks";
import { latestChangedTask, listPaths, listSteps, previewUndo, redo, taskDiff, undo } from "../services/runs/undo";
import { sendSessionState } from "../services/runs/status";
import type { Client } from "../lib/client";

// Errors come back without a sessionId: with one the UI would end that session's running task
export async function undoMessage(
    client: Client,
    msg: Extract<IncomingMessgageType, { type: "list-steps" | "undo-preview" | "undo" | "redo" | "task-diff" }>,
): Promise<OutgoingMessageType> {
    try {
        if (msg.type === "list-steps") {
            const { success, data, error } = ListStepsSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            const steps = await listSteps(data.sessionId, data.n);
            return { type: "task-steps", payload: { sessionId: data.sessionId, n: data.n, steps } };
        }
        if (msg.type === "task-diff") {
            const { success, data, error } = TaskDiffSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            // Held like a preview: it writes to the snapshot repository
            return { type: "task-diff", payload: { sessionId: data.sessionId, n: data.n, ...(await holdSession(data.sessionId, () => taskDiff(data.sessionId, data.n))) } };
        }
        if (msg.type === "redo") {
            const { success, data, error } = RedoSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            const { sessionId } = data;
            const r = await holdSession(sessionId, () => redo(sessionId, data.force));
            if (r.conflicts.length) return { type: "redo-conflict", payload: { sessionId, files: r.conflicts } };
            return await afterUndo(client, sessionId, r.left);
        }
        const { success, data, error } = UndoSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        const { sessionId } = data;
        const n = data.n || (await latestChangedTask(sessionId));
        const step = data.n ? data.step : undefined;
        if (msg.type === "undo-preview") {
            const files = await holdSession(sessionId, () => previewUndo(sessionId, { n, step }));
            return { type: "undo-preview", payload: { sessionId, n, ...(step && { step }), files } };
        }
        const { left, conflicts, unsure, nothing, lost } = await timed("undo", () => holdSession(sessionId, () => undo(sessionId, { n, step }, data.overwrite)));
        const kept = [
            conflicts.length && `Not undone, because they were changed since by another chat or you, or that can't be ruled out: ${listPaths(conflicts, 30)}`,
            unsure.length && `Left alone, because they changed while a command ran and may include your own edits: ${listPaths(unsure, 30)}`,
            lost && `Redo can no longer bring back the earlier undo of these, because the same lines were changed since: ${listPaths(lost, 30)}`,
        ].filter(Boolean);
        if (kept.length) client.send({ type: "error", payload: { message: [...(nothing ? ["Nothing was undone."] : []), ...kept].join(" ") } });
        return await afterUndo(client, sessionId, left);
    } catch (e) {
        console.error(`${msg.type} failed: ${errorKind(e)}`);
        // A failed undo or redo may still have left a redo behind: show the Redo button
        const sessionId = (msg.payload as { sessionId?: unknown }).sessionId;
        if ((msg.type === "undo" || msg.type === "redo") && typeof sessionId === "string") {
            await sendSessionState(client, sessionId);
        }
        return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
    }
}

async function afterUndo(client: Client, sessionId: string, left: string[]): Promise<OutgoingMessageType> {
    if (left.length) {
        client.send({
            type: "error",
            payload: { message: `Left these alone because they're ignored or contain files AgenticRouter didn't record: ${listPaths(left, 10)}` },
        });
    }
    return { type: "session-updated", payload: await sessionState(sessionId) };
}
