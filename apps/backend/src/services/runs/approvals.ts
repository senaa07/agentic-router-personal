import type { OutgoingMessageType, PermissionRequest } from "commons/types";
import type { ToolCall } from "../../adapters/index";
import type { Client } from "../../lib/client";
import { flush } from "../chat/live";

// How many tabs are open; the server tells us (tabOpened, tabClosed), we never import from server/
let openTabs = 0;

// A tab connected: a reload keeps its cards
export function tabOpened(count: number) {
    openTabs = count;
    clearTimeout(graceTimer);
}

// A tab closed; `count` are left
export function tabClosed(count: number) {
    openTabs = count;
    if (!openTabs) startGrace();
}

// With no tab left nobody can answer a card, so deny them rather than leave runs paused forever.
// ponytail: after a grace period, so a reload (old socket closes, new one connects) keeps its cards: 30 seconds
let graceTimer: ReturnType<typeof setTimeout> | undefined;
function startGrace() {
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
        if (!openTabs) for (const p of [...pendingApprovals.values()]) p.answer(false);
    }, 30_000);
    graceTimer.unref();
}

// Tool calls waiting for the user's approve/deny, by requestId. Any tab can answer.
const pendingApprovals = new Map<
    string,
    { sessionId: string; request: PermissionRequest; answer: (allow: boolean) => void }
>();

// For a tab that connects while a run waits: the cards it missed
export const pendingRequests = (): OutgoingMessageType[] =>
    [...pendingApprovals.values()].map(({ sessionId, request }) => ({ type: "permission-request", payload: { sessionId, request } }));

// One card, for the tab that answers it
export const pendingApproval = (requestId: string) => pendingApprovals.get(requestId);

// Pauses the run until the user approves or denies this tool call (an approval card).
// Stop, or the agent cancelling the call, denies it so the run can end.
export function askUser(
    client: Client,
    sessionId: string,
    call: ToolCall,
    signal: AbortSignal,
    stop: AbortSignal,
): Promise<boolean> {
    if (signal.aborted || stop.aborted) return Promise.resolve(false); // no card for a dead run
    const requestId = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
        const request = { requestId, name: call.name, file: call.file, detail: call.detail };
        const answer = (allow: boolean) => {
            if (!pendingApprovals.delete(requestId)) return; // already answered
            resolve(allow);
            // The card goes away in every tab, whoever answered or whatever ended the run
            client.broadcast({ type: "permission-resolved", payload: { sessionId, requestId } });
        };
        flush(sessionId); // the words before the card are there before it
        pendingApprovals.set(requestId, { sessionId, request, answer });
        signal.addEventListener("abort", () => answer(false), {
            once: true,
        });
        stop.addEventListener("abort", () => answer(false), { once: true });
        client.broadcast({ type: "permission-request", payload: { sessionId, request } });
        if (!openTabs) startGrace(); // no tab to show the card
    });
}
