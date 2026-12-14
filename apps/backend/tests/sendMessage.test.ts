import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// The whole send flow with a stand-in for each agent's run: what the agent is given, and what is recorded
const sandbox = mkdtempSync("/tmp/ar-send-"); // unsafeWorkspace accepts /tmp, not macOS's per-user temp folder
process.env.AGENTICROUTER_ROOT = join(sandbox, "app");
const { SessionModel, WorkspaceModel } = await import("db/client");
const { ROOT } = await import("../src/lib/paths"); // the env above only counts if no other test file loaded it first
const { sendMessage } = await import("../src/services/runs/sendMessage");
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

const newSession = async (agent: "claude" | "codex", fields: object = {}): Promise<{ _id: any }> => (await SessionModel.create({ workspace: workspaceId, agent, conversation: [], ...fields })) as any;
const fake = (adapter: typeof claudeAdapter, result: (ctx: Ctx) => object, list: object[] = []) => {
    const calls: Ctx[] = [];
    adapter.run = async (ctx) => (calls.push(ctx), result(ctx)) as never;
    adapter.listCommands = async () => list as never;
    return calls;
};
const send = (sessionId: unknown, message: string, extra: object = {}) => sendMessage(client, { sessionId: String(sessionId), message, ...extra } as never);
// the id of what was just created; a cast keeps mongoose's types out of the tests
const reload = async (id: unknown) => (await SessionModel.findById(id))!.toObject() as any;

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
