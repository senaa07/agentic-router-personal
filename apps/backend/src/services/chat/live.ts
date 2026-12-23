// What a run in progress has said and done, so a tab that opens or reloads the chat can go on from there.
// Text goes out in pieces joined for 50 ms; `at` is how many characters came before a piece.
import type { OutgoingMessageType, ToolUse } from "commons/types";

type Run = { text: string; sent: number; tools: ToolUse[]; startedAt: string; controller: AbortController; broadcast: (m: OutgoingMessageType) => void; timer?: ReturnType<typeof setTimeout>; replyId?: string };

// ponytail: in-memory, like runningSessions: one backend process
const runs = new Map<string, Run>();

export function startRun(sessionId: string, broadcast: Run["broadcast"], controller: AbortController) {
    runs.set(sessionId, { text: "", sent: 0, tools: [], startedAt: new Date().toISOString(), controller, broadcast });
}

// Sends what has gathered: before a tool row, an approval card and the end, so the order stays
export function flush(sessionId: string) {
    const r = runs.get(sessionId);
    if (!r) return;
    clearTimeout(r.timer);
    r.timer = undefined;
    if (r.text.length === r.sent) return;
    r.broadcast({ type: "text-delta", payload: { sessionId, text: r.text.slice(r.sent), at: r.sent } });
    r.sent = r.text.length;
}

export function addText(sessionId: string, text: string) {
    const r = runs.get(sessionId);
    if (!r) return;
    r.text += text;
    r.timer ??= setTimeout(() => flush(sessionId), 50);
}

export function addTool(sessionId: string, tool: ToolUse) {
    const r = runs.get(sessionId);
    if (!r) return;
    flush(sessionId);
    r.tools.push(tool);
    r.broadcast({ type: "tool-use", payload: { sessionId, tool } });
}

// The message the answer is saved as: a page that already holds it gets no live state
export function answering(sessionId: string, replyId: string) {
    const r = runs.get(sessionId);
    if (r) r.replyId = replyId;
}

export function endRun(sessionId: string) {
    flush(sessionId);
    runs.delete(sessionId);
}

export const isLive = (sessionId: string) => runs.has(sessionId);

// Flushes first, so every later piece starts where this text ends
export function liveState(sessionId: string) {
    const r = runs.get(sessionId);
    if (!r) return;
    flush(sessionId);
    return { replyId: r.replyId, text: r.text, tools: [...r.tools], stopping: r.controller.signal.aborted, startedAt: r.startedAt };
}
