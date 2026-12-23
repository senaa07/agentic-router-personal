import { expect, test } from "bun:test";
import type { ChatMessage, OutgoingMessageType, SessionInfo, Task } from "commons/types";
import { addDelta, emptyState, loadDraft, MAX_CHATS, MAX_LOADED, NEW_RUN, reduce, saveDraft, type ChatState } from "../src/chatState";

const info = (id: string): SessionInfo => ({ id, agent: "claude", canRedo: false, count: 0, totals: { responses: 0, durationMs: 0, inputTokens: 0, outputTokens: 0 }, updatedAt: "2026-12-22T00:00:00Z", running: false, waiting: false });
const msg = (seq: number, role: "user" | "assistant" = seq % 2 ? "user" : "assistant"): ChatMessage => ({ id: `m${seq}`, seq, role, payload: { message: `text ${seq}` }, at: "2026-12-22T00:00:00Z" });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const task = (n: number, status: Task["status"] = "done"): Task => ({ n, agent: "claude", prompt: "p", messageId: `m${n}`, status, todos: [], startedAt: "" });
const server = (s: ChatState, data: OutgoingMessageType) => reduce(s, { type: "server", data });
type Page = Extract<OutgoingMessageType, { type: "session-page" }>["payload"];
const page = (s: ChatState, p: Partial<Page> & { id?: string }) =>
    server(s, { type: "session-page", payload: { session: info(p.id ?? "a"), messages: [], tasks: [], hasOlder: false, hasNewer: false, at: "latest", ...p } });
const start = () => server(emptyState(), { type: "init", workspaces: [{ id: "w", name: "w", path: "/w", integrations: [], sessions: ["a", "b"].map(info) }] });
const ids = (s: ChatState, id = "a") => s.chats[id]!.messages.map((m) => m.id);
const added = (s: ChatState, mid: string, text = "hi", sessionId = "a") => server(s, { type: "message-added", payload: { sessionId, message: { id: mid, role: "user", payload: { message: text } } } });
const answered = (s: ChatState, mid: string, type: "result" | "error" = "result") =>
    server(s, { type: "assistant-message", payload: { sessionId: "a", message: { id: mid, role: "assistant", payload: { type, message: "done" } } } });
const delta = (s: ChatState, text: string, at: number) => server(s, { type: "text-delta", payload: { sessionId: "a", text, at } });

test("pages before and after add no message twice, and tasks merge by n", () => {
    let s = page(start(), { messages: range(51, 60), tasks: [task(3), task(4)], hasOlder: true });
    s = page(s, { at: "before", messages: range(41, 52), tasks: [task(2), task(3, "undone")], hasOlder: false });
    expect(ids(s)).toEqual(range(41, 60).map((m) => m.id));
    expect(s.chats.a!.tasks.map((t) => [t.n, t.status])).toEqual([[2, "done"], [3, "undone"], [4, "done"]]);
    expect(s.chats.a!.hasOlder).toBe(false);
    s = page(s, { at: "after", messages: range(59, 63) });
    expect(ids(s)).toEqual(range(41, 63).map((m) => m.id));
});

test("a repeated piece is dropped and a gap asks for the page again", () => {
    expect(addDelta({ ...NEW_RUN, text: "Hello" }, "lo, you", 3).text).toBe("Hello, you");
    expect(addDelta({ ...NEW_RUN, text: "Hello" }, "Hel", 0).text).toBe("Hello");
    let s = delta(added(start(), "m1"), "Hello", 0);
    s = delta(s, "later", 9);
    expect(s.runs.a).toMatchObject({ text: "Hello", gap: true });
    s = page(reduce(s, { type: "opening", sessionId: "a" }), { messages: [msg(1)], live: { text: "Hello, all of it", tools: [], approvals: [], stopping: false, startedAt: "" } });
    expect(delta(s, "!", 16).runs.a!.text).toBe("Hello, all of it!");
});

test("a run that ends while its page is loading stays ended, with its answer", () => {
    let s = reduce(start(), { type: "opening", sessionId: "a" });
    s = answered(s, "m2");
    s = page(s, { messages: [msg(1)], live: { text: "do", tools: [], approvals: [], stopping: false, startedAt: "" } });
    expect(s.runs.a).toBeUndefined();
    expect(ids(s)).toEqual(["m1", "m2"]);
});

test("after a reconnect the run comes back and what was scrolled up to stays", () => {
    let s = page(start(), { messages: range(51, 60), hasOlder: true });
    s = page(s, { at: "before", messages: range(31, 50), hasOlder: true });
    s = delta(added(s, "m61"), "abc", 0);
    s = server(s, { type: "init", workspaces: [{ id: "w", name: "w", path: "/w", integrations: [], sessions: [info("a")] }] });
    expect(s.runs.a).toBeUndefined();
    expect(s.chats.a!.stale).toBe(true);
    s = page(reduce(s, { type: "opening", sessionId: "a" }), { messages: [...range(55, 60), msg(61)], hasOlder: true, live: { text: "abcdef", tools: [], approvals: [], stopping: false, startedAt: "" } });
    expect(ids(s)).toEqual(range(31, 61).map((m) => m.id));
    expect(s.runs.a!.text).toBe("abcdef");
    expect(s.chats.a!.stale).toBeUndefined();
});

test("a page that is refused leaves a marked chat, so it isn't asked for in a loop", () => {
    let s = reduce(start(), { type: "opening", sessionId: "a" });
    s = server(s, { type: "error", requestId: "pg1", payload: { sessionId: "a", message: "Session not found" } });
    expect(s.chats.a).toMatchObject({ failed: "Session not found", messages: [] });
    expect(s.loading.a).toBeUndefined();
    expect(page(s, { messages: [msg(1)] }).chats.a!.failed).toBeUndefined();
});

test("new messages aren't glued to an old page", () => {
    let s = page(start(), { at: "around", messages: range(10, 20), tasks: [task(1)], hasOlder: true, hasNewer: true });
    s = answered(added(s, "new"), "reply");
    s = server(s, { type: "session-updated", payload: { id: "a", agent: "claude", canRedo: false, tasks: [task(9)] } });
    expect(ids(s)).toEqual(range(10, 20).map((m) => m.id));
    expect(s.chats.a!.tasks.map((t) => t.n)).toEqual([1]);
});

test("a queued message is ready only when the run ends well", () => {
    const payload = { sessionId: "a", message: "next" };
    const queued = reduce(added(start(), "m1"), { type: "queue", sessionId: "a", payload });
    expect(answered(queued, "m2", "error").queue.a).toEqual({ payload });
    expect(answered(queued, "m2").queue.a).toEqual({ payload, ready: true });
    expect(reduce(queued, { type: "queue", sessionId: "a" }).queue.a).toBeUndefined();
});

test("a send stays with its reason until the server confirms it", () => {
    let s = reduce(start(), { type: "sending", requestId: "am1", payload: { sessionId: "a", message: "hi" } });
    const failed = server(s, { type: "error", requestId: "am1", payload: { sessionId: "a", message: "Too long" } });
    expect(failed.sends.am1!.failed).toBe("Too long");
    expect(added(s, "m1").sends).toEqual({});
});

test("memory stays bounded: messages per chat and chats kept", () => {
    let s = page(start(), { messages: range(951, 1000), hasOlder: true });
    for (let to = 950; to > 400; to -= 50) s = page(s, { at: "before", messages: range(to - 49, to), hasOlder: true });
    expect(s.chats.a!.messages.length).toBe(MAX_LOADED);
    expect(s.chats.a!.hasNewer).toBe(true);
    for (let i = 0; i < 8; i++) s = page(s, { id: `c${i}`, messages: [msg(1)] });
    expect(Object.keys(s.chats).sort()).toEqual(["c3", "c4", "c5", "c6", "c7"]);
    expect(s.recent.length).toBe(MAX_CHATS);
});

test("a draft is kept per chat and forgotten when empty", () => {
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    saveDraft("a", "half a thought", store);
    expect([loadDraft("a", store), loadDraft("b", store)]).toEqual(["half a thought", ""]);
    saveDraft("a", "", store);
    expect(map.size).toBe(0);
});
