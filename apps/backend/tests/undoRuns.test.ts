import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// The real send flow with a stand-in for Claude that asks checkTool before each tool and reports it after, as the adapter does
const sandbox = mkdtempSync("/tmp/ar-runs-");
const { SessionModel, WorkspaceModel } = await import("db/client");
const chat = await import("../src/services/chat/store");
const { sendMessage } = await import("../src/services/runs/sendMessage");
const { claudeAdapter } = await import("../src/adapters/claude");
const { pendingApproval } = await import("../src/services/runs/approvals");
const { previewUndo, undo } = await import("../src/services/runs/undo");
type Ctx = Parameters<typeof claudeAdapter.run>[0];

beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-runs-${process.pid}`);
    claudeAdapter.available = async () => ({ ok: true });
    claudeAdapter.listCommands = async () => [];
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    rmSync(sandbox, { recursive: true, force: true });
});

let project = "", workspace: unknown, round = 0;
beforeEach(async () => {
    project = join(sandbox, `p${++round}`);
    mkdirSync(project);
    workspace = (await WorkspaceModel.create({ path: project, name: "p", createdAt: new Date() }))._id;
});
const newChat = async () => String((await SessionModel.create({ workspace: workspace as string, agent: "claude" }))._id);
const write = (p: string, text: string) => Bun.write(join(project, p), text);
const read = (p: string) => Bun.file(join(project, p)).text();
const lines = (...changed: [number, string][]) => {
    const all = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    for (const [i, text] of changed) all[i] = text;
    return all.join("\n") + "\n";
};

async function tool(ctx: Ctx, kind: "edit" | "command", path: string, fn: () => unknown) {
    const id = crypto.randomUUID();
    const paths = kind === "edit" ? [join(ctx.cwd, path)] : [];
    const decision = await ctx.checkTool({ id, name: kind, kind, paths, detail: path }, ctx.signal);
    if (decision.decision === "deny") throw new Error(decision.reason);
    await fn();
    await ctx.onStep({ id, name: kind, kind, ok: true, ...(kind === "edit" && { paths }) });
}
// One send per script; the client says what the page is asked
function send(sessionId: string, script: (ctx: Ctx) => Promise<unknown>, onAsk?: () => Promise<unknown>, mode = "acceptEdits") {
    claudeAdapter.run = async (ctx) => (await script(ctx), { type: "result", message: "ok" }) as never;
    const answer = (m: any) => {
        if (m.type !== "permission-request") return;
        void (async () => {
            await onAsk?.();
            pendingApproval(m.payload.request.requestId)?.answer(true);
        })();
    };
    return sendMessage({ send: answer, broadcast: answer, broadcastOthers() {} } as never, { sessionId, message: "go", mode } as never);
}
const actions = async (session: string) => Object.fromEntries((await previewUndo(session, { n: 1 })).map((f) => [f.path, f.action]));

test("the user edits between two steps: undo leaves the user's line", async () => {
    await write("a.txt", lines());
    const A = await newChat();
    await send(A, async (ctx) => {
        await tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A1"])));
        await write("a.txt", lines([2, "A1"], [10, "user"]));
        await tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A1"], [10, "user"], [17, "A2"])));
    });
    expect(await actions(A)).toEqual({ "a.txt": "merge" });
    await undo(A, { n: 1 });
    expect(await read("a.txt")).toBe(lines([10, "user"]));
});

test("the user edits while the approval card is open: that isn't the agent's change", async () => {
    await write("a.txt", lines());
    const A = await newChat();
    let asked = 0;
    await send(
        A,
        (ctx) => tool(ctx, "edit", "a.txt", async () => write("a.txt", (await read("a.txt")).replace("line 2\n", "A\n"))),
        async () => (asked++, write("a.txt", lines([10, "user"]))),
        "default",
    );
    expect([asked, await read("a.txt")]).toEqual([1, lines([2, "A"], [10, "user"])]);
    await undo(A, { n: 1 });
    expect(await read("a.txt")).toBe(lines([10, "user"]));
});

test("two chats run commands at once: neither undo removes a file without saying so", async () => {
    const [A, B] = [await newChat(), await newChat()];
    const gate = () => Promise.withResolvers<void>();
    const [aStarted, bDone] = [gate(), gate()];
    const a = send(A, (ctx) => tool(ctx, "command", "a", async () => {
        await write("a.out", "A");
        aStarted.resolve();
        await bDone.promise;
    }));
    await aStarted.promise;
    await send(B, (ctx) => tool(ctx, "command", "b", () => write("b.out", "B")));
    bDone.resolve();
    await a;
    // A's command ran over B's file; B started after A's file was there
    expect(await actions(A)).toEqual({ "a.out": "conflict", "b.out": "conflict" });
    expect(await actions(B)).toEqual({ "b.out": "conflict" });
    expect((await undo(A, { n: 1 })).conflicts.sort()).toEqual(["a.out", "b.out"]);
    expect([await read("a.out"), await read("b.out")]).toEqual(["A", "B"]);
});

test("a tool already writing when it is first seen (Codex) leaves a conflict; one not yet writing is exact", async () => {
    await write("a.txt", "a\n");
    const A = await newChat();
    await send(A, async (ctx) => {
        const step = (id: string) => ctx.onStep({ id, name: "Shell", kind: "command", ok: true });
        await write("early.txt", "x"); // before the start is noticed
        await ctx.onToolStart!("one");
        await write("late.txt", "y");
        await step("one");
        await write("unseen.txt", "z");
        await step("never started");
    });
    expect(await actions(A)).toEqual({ "early.txt": "conflict", "late.txt": "restore", "unseen.txt": "conflict" });
});

test("a command cut off by an error is still undoable", async () => {
    const A = await newChat();
    claudeAdapter.run = async (ctx) => {
        await ctx.checkTool({ id: "cut", name: "Bash", kind: "command", paths: [], detail: "x" }, ctx.signal);
        await write("half.txt", "half");
        return { type: "error", message: "boom" } as never;
    };
    const answer = (m: any) => m.type === "permission-request" && queueMicrotask(() => pendingApproval(m.payload.request.requestId)?.answer(true));
    await sendMessage({ send: answer, broadcast: answer, broadcastOthers() {} } as never, { sessionId: A, message: "go", mode: "acceptEdits" } as never);
    expect((await chat.tasksOf(A))[0]!.status).toBe("interrupted");
    expect(await actions(A)).toEqual({ "half.txt": "restore" });
});

test("the answer to an undo names the files left in conflict", async () => {
    const { undoMessage } = await import("../src/api/undo");
    await write("a.txt", lines());
    const A = await newChat();
    await send(A, (ctx) => tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A"]))));
    await write("a.txt", lines([2, "user"]));
    const sent: any[] = [];
    const reply = await undoMessage({ send: (m: unknown) => sent.push(m), broadcast() {}, broadcastOthers() {} } as never, { type: "undo", payload: { sessionId: A, n: 1 } });
    expect(reply.type).toBe("session-updated");
    expect(sent).toEqual([{ type: "error", payload: { message: expect.stringContaining("a.txt") } }]);
});
