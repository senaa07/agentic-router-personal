import { useCallback, useEffect, useReducer, useRef } from "react";
import type { OutgoingMessageType } from "commons/types";
import { emptyState, findRow, reduce, type AddMessage, type ChatState, type Queued } from "./chatState";
import { send } from "./shared";

// A request id that starts with "pg" marks a page or list: its error says nothing about a run
let asked = 0;
const nextId = (prefix: string) => `${prefix}${Date.now().toString(36)}-${++asked}`;

// The queued messages survive a reload of this tab
function storedQueue(): Record<string, Queued> {
    try {
        return JSON.parse(sessionStorage.getItem("queue") ?? "{}");
    } catch {
        return {};
    }
}

export function useChats(socket: WebSocket | null, open: boolean, activeId: string | null) {
    const [state, dispatch] = useReducer(reduce, undefined, () => emptyState(storedQueue()));
    // For callbacks that must not change on every delta
    const latest = useRef<ChatState>(state);
    latest.current = state;
    const sock = useRef(socket);
    sock.current = socket;

    const heard = useCallback((data: OutgoingMessageType) => dispatch({ type: "server", data }), []);

    const openNewest = useCallback((sessionId: string) => {
        if (send(sock.current, { type: "open-session", requestId: nextId("pg"), payload: { sessionId } })) dispatch({ type: "opening", sessionId });
    }, []);

    const chat = activeId ? state.chats[activeId] : undefined;
    const gap = !!(activeId && state.runs[activeId]?.gap);
    const loading = !!(activeId && state.loading[activeId]);
    const ready = state.projects.length > 0; // init has arrived
    useEffect(() => {
        if (!activeId) return;
        dispatch({ type: "seen", sessionId: activeId });
        // An old page being read stays: "Jump to latest" reads the newest
        if (open && ready && !loading && (!chat || ((chat.stale || gap) && !chat.hasNewer && !chat.failed))) openNewest(activeId);
    }, [activeId, open, ready, loading, !chat, chat?.stale, gap]);

    // The page before the first loaded message, or after the last one
    const more = useCallback((sessionId: string, side: "before" | "after") => {
        const c = latest.current.chats[sessionId];
        if (!c || c.fetching || !(side === "before" ? c.hasOlder : c.hasNewer)) return;
        const seq = side === "before" ? c.messages.find((m) => m.seq !== undefined)?.seq : c.messages.findLast((m) => m.seq !== undefined)?.seq;
        if (seq === undefined) return;
        if (send(sock.current, { type: "open-session", requestId: nextId("pg"), payload: { sessionId, [side]: seq } })) dispatch({ type: "fetching", sessionId });
    }, []);

    // To a message found by search or named by a memory
    const jump = useCallback((sessionId: string, seq?: number) => {
        if (seq === undefined) return;
        if (send(sock.current, { type: "open-session", requestId: nextId("pg"), payload: { sessionId, around: seq } })) dispatch({ type: "jump", sessionId });
    }, []);

    // add-message with a request id, so a refusal keeps the text with "Try again"
    const sendMessage = useCallback((payload: AddMessage) => {
        const requestId = nextId("am");
        if (!send(sock.current, { type: "add-message", requestId, payload })) return false;
        dispatch({ type: "sending", requestId, payload });
        // Sent while an old page is shown: go to where it will appear
        if (latest.current.chats[payload.sessionId]?.hasNewer) openNewest(payload.sessionId);
        return true;
    }, []);

    // A queued message goes once its run ended well
    useEffect(() => {
        if (!open) return;
        for (const [sessionId, q] of Object.entries(state.queue)) {
            if (!q.ready || !findRow(state, sessionId)) continue;
            // The provider may have been switched since it was queued
            if (sendMessage({ ...q.payload, agent: findRow(state, sessionId)!.agent })) dispatch({ type: "queue", sessionId });
        }
    }, [state.queue, open]);
    useEffect(() => {
        try {
            sessionStorage.setItem("queue", JSON.stringify(Object.fromEntries(Object.entries(state.queue).map(([k, q]) => [k, { payload: q.payload }]))));
        } catch {}
    }, [state.queue]);

    return { state, dispatch, heard, openNewest, more, jump, sendMessage };
}
export type Chats = ReturnType<typeof useChats>;
