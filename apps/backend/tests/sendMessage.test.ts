import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// The whole send flow with a stand-in for each agent's run: what the agent is given, and what is recorded
const sandbox = mkdtempSync("/tmp/ar-send-"); // unsafeWorkspace accepts /tmp, not macOS's per-user temp folder
const { SessionModel, WorkspaceModel } = await import("db/client");
const { ROOT } = await import("../src/lib/paths");
const { sendMessage } = await import("../src/services/runs/sendMessage");
const chat = await import("../src/services/chat/store");
const { claudeAdapter } = await import("../src/adapters/claude");
const { codexAdapter } = await import("../src/adapters/codex");
type Ctx = Parameters<typeof claudeAdapter.run>[0];

const client = { send() {}, broadcast() {}, broadcastOthers() {} };
const project = join(sandbox, "project");
let workspaceId: any;
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-send-${process.pid}`);
    mkdirSync(project);
    workspaceId = (await WorkspaceModel.create({ path: project, name: "p", createdAt: new Date() }))._id;
    for (const a of [claudeAdapter, codexAdapter]) a.available = async () => ({ ok: true });
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const newSession = async (agent: "claude" | "codex", fields: object = {}): Promise<{ _id: any }> => (await SessionModel.create({ workspace: workspaceId, agent, storage: 2, ...fields })) as any;
const fake = (adapter: typeof claudeAdapter, result: (ctx: Ctx) => object, list: object[] = []) => {
    const calls: Ctx[] = [];
    adapter.run = async (ctx) => (calls.push(ctx), result(ctx)) as never;
    adapter.listCommands = async () => list as never;
    return calls;
};
const send = (sessionId: unknown, message: string, extra: object = {}) => sendMessage(client, { sessionId: String(sessionId), message, ...extra } as never);
// the id of what was just created; a cast keeps mongoose's types out of the tests
const reload = async (id: unknown) => ({ ...(await SessionModel.findById(id))!.toObject(), tasks: await chat.tasksOf(String(id)) }) as any;

test("A1: Claude's review result is kept by the run that made it, handed to the next run once", async () => {
    const calls = fake(claudeAdapter, (ctx) => ({ type: "result", message: ctx.command ? "REVIEW: one problem in a.ts" : "ok", proof: ctx.command ? "UserPromptExpansion" : undefined }));
    const s = await newSession("claude");
    await send(s._id, "/code-review", { command: "code-review" });
    expect((await reload(s._id)).pendingReview.text).toContain("one problem"); // not cleared by the run that saved it
    expect(calls[0]!.mode).toBe("plan");
    expect(calls[0]!.prompt).toBe("/code-review");
    await send(s._id, "what was wrong?");
    expect(calls[1]!.context).toContain("REVIEW: one problem in a.ts");
    expect((await reload(s._id)).pendingReview).toBeUndefined(); // that run carried it
});

test("A2: a Codex review can't carry the context, so nothing counts as told", async () => {
    const calls = fake(codexAdapter, () => ({ type: "result", message: "review text", proof: "exitedReviewMode", delivered: false }));
    const s = await newSession("codex", { pendingNote: "an undo note" });
    await send(s._id, "/code-review", { command: "code-review" });
    const after = await reload(s._id);
    expect(after.seen?.codex).toBeUndefined();
    expect(after.pendingNote).toBe("an undo note");
    expect(after.tasks[0].commandRun).toMatchObject({ name: "code-review", provider: "codex", route: "command", confirmed: true });
    expect(calls[0]!.command).toMatchObject({ name: "code-review", route: "command" });
    // an ordinary message does mark it
    fake(codexAdapter, () => ({ type: "result", message: "fine" }));
    await send(s._id, "hello", { mode: "acceptEdits" });
    expect((await reload(s._id)).seen.codex).toBe(2);
});

test("A3: what the user adds on Continue reaches every route, and the command still runs", async () => {
    const first = fake(codexAdapter, () => ({ type: "error", message: "stopped half way" }));
    const s = await newSession("codex");
    await send(s._id, "/plan add a median", { command: "plan" });
    expect(first[0]!.command).toMatchObject({ name: "plan", args: "add a median", route: "mode", extra: "" });
    const again = fake(codexAdapter, () => ({ type: "result", message: "plan" }));
    await send(s._id, "use floats", { continues: 1 });
    expect(again[0]!.command).toMatchObject({ name: "plan", args: "add a median", extra: "\n\nThe user added: use floats" });
    expect(again[0]!.command!.fallback).toContain("Task: add a median");
    expect(again[0]!.command!.fallback).toEndWith("The user added: use floats");
    expect(again[0]!.mode).toBe("plan");
});

test("C3: a typed /compact takes the compact flow, no task", async () => {
    const calls = fake(claudeAdapter, () => ({ type: "result", message: "done", proof: "compact_boundary" }));
    const s = await newSession("claude", { threads: { claude: "thread-1" } });
    const answer = (await send(s._id, "/compact keep the plan")) as any;
    expect(answer.type).toBe("notice");
    expect(calls[0]!.prompt).toBe("/compact keep the plan");
    const after = await reload(s._id);
    expect(after.tasks).toHaveLength(0);
    expect(after.compacted).toEqual(["claude"]);
});

test("C1/C4: a command typed without `command` is resolved here; an editing one runs in the session's mode", async () => {
    const calls = fake(claudeAdapter, () => ({ type: "result", message: "simplified", proof: "UserPromptExpansion" }), [{ name: "simplify", description: "d", builtin: true }]);
    const s = await newSession("claude");
    await send(s._id, "/simplify src", { mode: "acceptEdits" });
    expect(calls[0]!.mode).toBe("acceptEdits");
    expect(calls[0]!.command).toMatchObject({ name: "simplify", route: "command" });
    const task = (await reload(s._id)).tasks[0];
    expect(task.commandRun).toMatchObject({ name: "simplify", confirmed: true });
    const log = readFileSync(join(ROOT, "session", `p-${s._id}`, "commands.log.md"), "utf8");
    expect(log).toContain("/simplify");
});

test("a refused command is logged and sends nothing; a prompt has no confirmation", async () => {
    const calls = fake(claudeAdapter, () => ({ type: "result", message: "reviewed" }));
    const s = await newSession("claude");
    await expect(send(s._id, "/settings")).rejects.toThrow(/isn't run here/);
    expect(calls).toHaveLength(0);
    expect(readFileSync(join(ROOT, "session", `p-${s._id}`, "commands.log.md"), "utf8")).toContain("| refused |");
    const codex = fake(codexAdapter, () => ({ type: "result", message: "x", route: "prompt" }));
    const t = await newSession("codex");
    await send(t._id, "/security-review", { mode: "acceptEdits" });
    const run = (await reload(t._id)).tasks[0].commandRun;
    expect(run.route).toBe("prompt");
    expect("confirmed" in run).toBe(false);
    expect(codex[0]!.command).toBeUndefined(); // a prompt route runs as an ordinary message
});

test("B1: /side is read-only, keeps the session's thread, and needs one", async () => {
    const calls = fake(claudeAdapter, () => ({ type: "result", message: "side answer", proof: "forked thread", delivered: false }));
    const none = await newSession("claude");
    expect(await send(none._id, "/side why?", { command: "side" })).toMatchObject({ type: "error", payload: { message: expect.stringContaining("nothing to ask about") } });
    expect(calls).toHaveLength(0);
    const s = await newSession("claude", { threads: { claude: "main-thread" } });
    await send(s._id, "/btw why?", { command: "btw" }); // an alias
    expect(calls[0]).toMatchObject({ mode: "plan", resume: "main-thread", command: { name: "side", args: "why?" } });
    const after = await reload(s._id);
    expect(after.threads.claude).toBe("main-thread");
    expect(after.tasks[0].commandRun).toMatchObject({ name: "side", confirmed: true, proof: "forked thread" });
    expect(after.seen?.claude).toBeUndefined(); // the fork was told the context, not the thread
});

test("B2: /effort set on the session reaches both adapters; auto clears it", async () => {
    const { setEffort } = await import("../src/api/sessions");
    const claudeCalls = fake(claudeAdapter, () => ({ type: "result", message: "ok" }));
    const codexCalls = fake(codexAdapter, () => ({ type: "result", message: "ok" }));
    const s = await newSession("claude");
    const set = (effort?: string) => setEffort({ type: "set-effort", payload: { sessionId: String(s._id), effort } } as never);
    expect(await set("max")).toMatchObject({ type: "notice" });
    await send(s._id, "hi");
    expect(claudeCalls[0]!.effort).toBe("max");
    await SessionModel.updateOne({ _id: s._id }, { agent: "codex" });
    await send(s._id, "hi", { mode: "acceptEdits" });
    expect(codexCalls[0]!.effort).toBe("max");
    expect(await set()).toMatchObject({ payload: { text: expect.stringContaining("Effort is max") } });
    await set("auto");
    expect((await reload(s._id)).effort).toBeUndefined();
});

test("B3: /fork copies the chat, the thread and the cost, not the tasks; it takes the session's lock", async () => {
    const { forkSessionMessage } = await import("../src/api/sessions");
    const { runningSessions } = await import("../src/lib/running");
    claudeAdapter.fork = async ({ thread }) => `${thread}-copy`;
    const hello = { id: "m1", role: "user" as const, payload: { message: "hello" } };
    const s = await newSession("claude", { name: "Work", threads: { claude: "t" }, costTotals: { claude: 1.5 } });
    await chat.addTask(String(s._id), { agent: "claude", prompt: "hello", messageId: "m1", status: "done", todos: [], startedAt: "", base: "b" });
    await chat.addMessage(String(s._id), hello, 1);
    const fork = (id: unknown) => forkSessionMessage({ type: "fork-session", payload: { sessionId: String(id) } } as never);
    runningSessions.set(String(s._id), new AbortController());
    expect(await fork(s._id)).toMatchObject({ type: "error", payload: { message: expect.stringContaining("Stop the running task") } });
    runningSessions.delete(String(s._id));
    const made: any = await fork(s._id);
    expect(made).toMatchObject({ type: "session-created", payload: { name: "Work (fork)", session: { count: 1, title: "hello" } } });
    expect(runningSessions.has(String(s._id))).toBe(false); // released
    const copy = await reload(made.payload.id);
    expect((await chat.page(made.payload.id)).messages).toMatchObject([{ ...hello, seq: 1 }]); // the same message id in both chats
    expect(copy).toMatchObject({ threads: { claude: "t-copy" }, costTotals: { claude: 1.5 }, tasks: [], name: "Work (fork)" });
    expect(String(copy.workspace)).toBe(String(workspaceId));
    const bare = await newSession("claude");
    expect(await fork(bare._id)).toMatchObject({ type: "error", payload: { message: expect.stringContaining("nothing to copy") } });
});

test("C1: a goal the last run left open is paused first; if that fails nothing resumes", async () => {
    const calls = fake(codexAdapter, () => ({ type: "result", message: "ok" }));
    const s = await newSession("codex", { goalOpen: true, threads: { codex: "t1" } });
    let tries = 0;
    codexAdapter.pauseGoal = async () => {
        if (!tries++) throw new Error("no server");
    };
    expect(await send(s._id, "hello", { mode: "acceptEdits", command: "x" })).toMatchObject({ type: "error", payload: { message: expect.stringContaining("couldn't be paused") } });
    expect(calls).toHaveLength(0);
    expect((await reload(s._id)).goalOpen).toBe(true);
    await send(s._id, "hello", { mode: "acceptEdits" });
    expect(calls[0]!.prompt).toBe("hello");
    expect((await reload(s._id)).goalOpen).toBeUndefined();
});

test("D2: a fork carries what the thread was told, and the chat's own memory", async () => {
    const { forkSessionMessage } = await import("../src/api/sessions");
    const { listEntries, saveEntry } = await import("../src/services/memory/entries");
    claudeAdapter.fork = async ({ thread }) => `${thread}-copy`;
    const s = await newSession("claude", { threads: { claude: "t" }, pendingNote: "undo note", noteSeenBy: ["claude"], compacted: ["claude"] });
    await saveEntry({ kind: "rule", scope: "session", sessionId: String(s._id), text: "Only touch the docs here.", pinned: false });
    const made: any = await forkSessionMessage({ type: "fork-session", payload: { sessionId: String(s._id) } } as never);
    expect(await reload(made.payload.id)).toMatchObject({ pendingNote: "undo note", noteSeenBy: ["claude"], compacted: ["claude"] });
    expect((await listEntries({ sessionId: made.payload.id })).map((e) => e.text)).toContain("Only touch the docs here.");
});

test("a provider that compacted its own thread is given the memory again", async () => {
    const { saveEntry } = await import("../src/services/memory/entries");
    await saveEntry({ kind: "rule", scope: "user", text: "Keep answers short.", pinned: false });
    let compact = false;
    const calls = fake(claudeAdapter, (ctx) => (ctx.onSession("t"), { type: "result", message: "ok", ...(compact && { compacted: true }) }));
    const s = await newSession("claude");
    await send(s._id, "one");
    expect(calls[0]!.context).toContain("Keep answers short.");
    compact = true;
    await send(s._id, "two");
    expect(calls[1]!.context ?? "").not.toContain("Keep answers short."); // told already
    expect((await reload(s._id)).compacted).toEqual(["claude"]);
    compact = false;
    await send(s._id, "three");
    expect(calls[2]!.context).toContain("Keep answers short.");
});

test("the context meter shows only numbers of the chat's current provider", async () => {
    const { switchAgent } = await import("../src/api/sessions");
    const { sessionInfo } = await import("../src/services/chat/info");
    const usage = { durationMs: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, contextWindow: 200_000 };
    let context: number | undefined = 31_800;
    fake(claudeAdapter, () => ({ type: "result", message: "ok", ...(context && { usage: { ...usage, contextTokens: context } }) }));
    fake(codexAdapter, () => ({ type: "result", message: "ok", usage }));
    const s = await newSession("claude");
    const meter = async () => (({ contextTokens, contextWindow }) => [contextTokens, contextWindow])((await sessionInfo(String(s._id))).totals);
    const to = (agent: string) => switchAgent({ type: "switch-agent", payload: { sessionId: String(s._id), agent } } as never) as Promise<any>;
    await send(s._id, "one");
    expect(await meter()).toEqual([31_800, 200_000]);
    context = undefined; // stopped early: no usage
    await send(s._id, "two");
    expect(await meter()).toEqual([31_800, 200_000]);
    expect((await to("codex")).payload.session.totals.contextTokens).toBeUndefined();
    await send(s._id, "three", { mode: "acceptEdits" });
    expect(await meter()).toEqual([undefined, undefined]);
    expect((await to("claude")).payload.session.totals.contextTokens).toBeUndefined();
    context = 40_000;
    await send(s._id, "four");
    expect(await meter()).toEqual([40_000, 200_000]);
    // stored before the provider was recorded: not shown
    await SessionModel.updateOne({ _id: s._id }, { $unset: { "totals.contextAgent": "" } });
    expect(await meter()).toEqual([undefined, undefined]);
});
