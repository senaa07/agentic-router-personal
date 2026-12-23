import type { OutgoingMessageType } from "commons/types";

// Says that a run ended or waits, but only while the page isn't looked at. Permission is asked for from Settings only
export const notificationState = () => (typeof Notification === "undefined" ? "unsupported" : Notification.permission);

// What to say about a message from the server, if anything
export function notice(data: OutgoingMessageType): { sessionId: string; title: string; body: string } | undefined {
    if (data.type === "permission-request") return { sessionId: data.payload.sessionId, title: "Waiting for your approval", body: data.payload.request.file ?? data.payload.request.name };
    if (data.type !== "assistant-message" || data.payload.message.role !== "assistant") return;
    const { type, message } = data.payload.message.payload;
    return { sessionId: data.payload.sessionId, title: type === "error" ? "The run failed" : type === "stopped" ? "The run stopped" : "The run finished", body: message.slice(0, 160) };
}

export function notify(data: OutgoingMessageType, label: (sessionId: string) => string, open: (sessionId: string) => void) {
    if (!document.hidden || notificationState() !== "granted") return;
    const n = notice(data);
    if (!n) return;
    const shown = new Notification(`${n.title}: ${label(n.sessionId)}`, { body: n.body, tag: n.sessionId });
    shown.onclick = () => {
        window.focus();
        open(n.sessionId);
        shown.close();
    };
}
