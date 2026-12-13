import type { OutgoingMessageType } from "commons/types";

// The dialog's request bookkeeping as pure functions: every answer or error is matched on its requestId,
// so an old answer, a broadcast, or one for a closed dialog changes nothing.

export type Browse<T> = {
    items: T[];
    next?: string;
    status: "idle" | "loading" | "ok" | "error";
    more: boolean; // Load more is running
    error: string;
    flight: { id: string; more: boolean } | null; // the one request whose answer counts
};
export const emptyBrowse = <T>(): Browse<T> => ({ items: [], status: "idle", more: false, error: "", flight: null });

export const browseSent = <T>(b: Browse<T>, id: string, more: boolean): Browse<T> => ({ ...b, flight: { id, more }, error: "", more, status: more ? b.status : "loading" });
export const browseFailed = <T>(b: Browse<T>, error: string): Browse<T> => ({ ...b, flight: null, more: false, error, status: "error" });
// Dialog closed: nothing in flight counts any more
export const browseClosed = <T>(b: Browse<T>): Browse<T> => (b.flight ? { ...b, flight: null, more: false, status: b.status === "loading" ? "idle" : b.status } : b);

export function browseHeard<T extends { name: string }>(b: Browse<T>, m: OutgoingMessageType, tab: "mcp" | "plugins"): Browse<T> {
    const f = b.flight;
    if (!f || m.requestId !== f.id) return b;
    if (m.type === "error") return browseFailed(b, m.payload.message);
    if (m.type !== "marketplace" || m.payload.tab !== tab) return b;
    const got = (m.payload.tab === "mcp" ? m.payload.servers : m.payload.plugins) as unknown as T[];
    const items = f.more ? [...b.items, ...got.filter((g) => !b.items.some((o) => o.name === g.name))] : got;
    return { items, next: m.payload.tab === "mcp" ? m.payload.next : undefined, status: "ok", more: false, error: "", flight: null };
}

// The one change in flight (a control is off from the click until this says it is done)
export type Op = { id: string; key: string };
export function opHeard(op: Op | null, m: OutgoingMessageType): { done: boolean; error?: string } {
    if (!op || m.requestId !== op.id) return { done: false };
    return m.type === "error" ? { done: true, error: m.payload.message } : { done: true };
}
export const LOST = "The connection was lost. Check the state once it is back, then try again.";
