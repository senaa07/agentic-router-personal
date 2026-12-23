import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// The real send flow with a stand-in for Claude that asks checkTool before each tool and reports it after, as the adapter does
const sandbox = mkdtempSync("/tmp/ar-runs-");
const { SessionModel, WorkspaceModel } = await import("db/client");
const chat = await import("../src/services/chat/store");
const { sendMessage } = await import("../src/services/runs/sendMessage");
const { claudeAdapter } = await import("../src/adapters/claude");
const { stepOf, toolStart } = await import("../src/adapters/codex");
const { toSdkItem } = await import("../src/adapters/codexServer");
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
const unsure = async (session: string) => (await previewUndo(session, { n: 1 })).filter((f) => f.unsure).map((f) => f.path).sort();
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
    expect(await unsure(A)).toEqual(["a.out", "b.out"]);
    expect(await unsure(B)).toEqual(["b.out"]);
    expect((await undo(A, { n: 1 })).unsure.sort()).toEqual(["a.out", "b.out"]);
    expect([await read("a.out"), await read("b.out")]).toEqual(["A", "B"]);
});

test("a command cut off by an error can still be undone", async () => {
    const A = await newChat();
    claudeAdapter.run = async (ctx) => {
        await ctx.checkTool({ id: "cut", name: "Bash", kind: "command", paths: [], detail: "x" }, ctx.signal);
        await write("half.txt", "half");
        return { type: "error", message: "boom" } as never;
    };
    const answer = (m: any) => m.type === "permission-request" && queueMicrotask(() => pendingApproval(m.payload.request.requestId)?.answer(true));
    await sendMessage({ send: answer, broadcast: answer, broadcastOthers() {} } as never, { sessionId: A, message: "go", mode: "acceptEdits" } as never);
    expect((await chat.tasksOf(A))[0]!.status).toBe("interrupted");
    expect(await unsure(A)).toEqual(["half.txt"]);
    await undo(A, { n: 1 }, ["half.txt"]);
    expect(existsSync(join(project, "half.txt"))).toBe(false);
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

// Codex's items as its app server sends them (`codex exec` sends the same without `diff`)
const fileChange = (cwd: string, ...changes: [string, "add" | "delete" | "update", string?, string?][]) => ({
    id: crypto.randomUUID(),
    type: "fileChange",
    status: "completed",
    changes: changes.map(([path, type, diff, movedTo]) => ({ path: join(cwd, path), kind: { type, ...(type === "update" && { move_path: movedTo ? join(cwd, movedTo) : null }) }, ...(diff !== undefined && { diff }) })),
});
const shell = () => ({ id: crypto.randomUUID(), type: "commandExecution", command: "make", status: "completed", aggregatedOutput: "", exitCode: 0 });
const HUNK = "@@ -2,3 +2,3 @@\n line 1\n-line 2\n+A\n line 3\n";
// An item the way the adapter handles it; writes: what Codex does before the app hears of the start
async function codexItem(ctx: Ctx, raw: object, writes: () => unknown = () => {}, later: () => unknown = () => {}) {
    const item = toSdkItem(raw as never)!;
    await writes();
    await ctx.onToolStart!(item.id, toolStart(item)!.paths);
    await later();
    await ctx.onStep(stepOf(item)!);
}
const old = (path: string) => utimesSync(join(project, path), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

test("Codex, one chat, patch written before its start is heard: a plain undo, with or without the diff", async () => {
    await write("a.txt", lines());
    await write("b.txt", "b\n");
    const A = await newChat();
    await send(A, async (ctx) => {
        await codexItem(ctx, fileChange(ctx.cwd, ["a.txt", "update", HUNK]), () => write("a.txt", lines([2, "A"])));
        await codexItem(ctx, fileChange(ctx.cwd, ["b.txt", "update"]), () => write("b.txt", "B\n"));
    });
    expect(await actions(A)).toEqual({ "a.txt": "restore", "b.txt": "restore" });
    await undo(A, { n: 1 });
    expect([await read("a.txt"), await read("b.txt")]).toEqual([lines(), "b\n"]);
});

test("Codex, the user edited the file before the patch: only the patch goes", async () => {
    await write("a.txt", lines());
    await write("b.txt", lines());
    const A = await newChat();
    await send(A, async (ctx) => {
        // a.txt: patched before the start is heard, told apart by the diff. b.txt: no diff, patched after it
        await codexItem(ctx, fileChange(ctx.cwd, ["a.txt", "update", HUNK]), () => write("a.txt", lines([2, "A"], [10, "user"])));
        await write("b.txt", lines([10, "user"]));
        old("b.txt");
        await codexItem(ctx, fileChange(ctx.cwd, ["b.txt", "update"]), undefined, () => write("b.txt", lines([2, "A"], [10, "user"])));
    });
    await undo(A, { n: 1 });
    expect([await read("a.txt"), await read("b.txt")]).toEqual([lines([10, "user"]), lines([10, "user"])]);
});

test("Codex adds, deletes and moves are taken back from the patch", async () => {
    await write("gone.txt", "gone\n");
    await write("from.txt", "moved\n");
    const A = await newChat();
    await send(A, (ctx) =>
        codexItem(ctx, fileChange(ctx.cwd, ["new.txt", "add", "new\n"], ["gone.txt", "delete", "gone\n"], ["from.txt", "update", "", "to.txt"]), async () => {
            await write("new.txt", "new\n");
            await write("to.txt", "moved\n");
            rmSync(join(project, "gone.txt"));
            rmSync(join(project, "from.txt"));
        }),
    );
    await undo(A, { n: 1 });
    expect([existsSync(join(project, "new.txt")), existsSync(join(project, "to.txt")), await read("gone.txt"), await read("from.txt")]).toEqual([false, false, "gone\n", "moved\n"]);
});

test("Codex command: what it changed is left alone unless named", async () => {
    const A = await newChat();
    await send(A, (ctx) => codexItem(ctx, shell(), () => write("early.txt", "x"), () => write("late.txt", "y")));
    expect(await unsure(A)).toEqual(["early.txt", "late.txt"]);
    await undo(A, { n: 1 }, ["early.txt", "late.txt"]);
    expect([existsSync(join(project, "early.txt")), existsSync(join(project, "late.txt"))]).toEqual([false, false]);
});

test("Codex with another chat at work: without a diff its patch is in doubt, with one it isn't", async () => {
    await write("a.txt", lines());
    await write("b.txt", "b\n");
    const [A, B] = [await newChat(), await newChat()];
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const b = send(B, async () => (started.resolve(), await gate.promise));
    await started.promise;
    await send(A, async (ctx) => {
        await codexItem(ctx, fileChange(ctx.cwd, ["a.txt", "update", HUNK]), () => write("a.txt", lines([2, "A"])));
        await codexItem(ctx, fileChange(ctx.cwd, ["b.txt", "update"]), () => write("b.txt", "B\n"));
    });
    gate.resolve();
    await b;
    expect(await actions(A)).toEqual({ "a.txt": "restore", "b.txt": "conflict" });
});

test("the user's work during a command stays; a second undo finishes the job and redo gives it all back", async () => {
    const { redo } = await import("../src/services/runs/undo");
    const { MemoryModel } = await import("db/client");
    await write("a.txt", lines());
    await write("notes.txt", "n\n");
    const A = await newChat();
    await send(A, async (ctx) => {
        await tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A"])));
        await tool(ctx, "command", "make", async () => {
            await write("out.txt", "built\n");
            await write("notes.txt", "user\n"); // the user, meanwhile
            await write("mine.txt", "mine\n");
        });
    });
    const after = { "a.txt": lines([2, "A"]), "notes.txt": "user\n", "mine.txt": "mine\n", "out.txt": "built\n" };
    const all = async () => Object.fromEntries(await Promise.all(Object.keys(after).map(async (p) => [p, existsSync(join(project, p)) ? await read(p) : null])));
    await MemoryModel.create({ kind: "fact", scope: "session", scopeId: A, text: "it is built", saidBy: "agent", source: { sessionId: A, n: 1 } });
    const memory = async () => (await MemoryModel.findOne({ scopeId: A }))!.status;

    expect(await undo(A, { n: 1 })).toMatchObject({ unsure: ["mine.txt", "notes.txt", "out.txt"], conflicts: [] });
    expect(await all()).toEqual({ ...after, "a.txt": lines() });
    expect([(await chat.tasksOf(A))[0]!.status, await memory()]).toEqual(["done", "active"]); // not gone yet
    await redo(A);
    expect(await all()).toEqual(after);

    await undo(A, { n: 1 });
    await write("a.txt", lines([15, "later"])); // what was already put back isn't touched again
    expect((await previewUndo(A, { n: 1 })).map((f) => f.path).sort()).toEqual(["mine.txt", "notes.txt", "out.txt"]);
    await undo(A, { n: 1 }, ["out.txt"]);
    expect([(await chat.tasksOf(A))[0]!.status, existsSync(join(project, "out.txt"))]).toEqual(["done", false]);
    await undo(A, { n: 1 }, ["notes.txt", "mine.txt"]);
    expect(await all()).toEqual({ "a.txt": lines([15, "later"]), "notes.txt": "n\n", "mine.txt": null, "out.txt": null });
    expect([(await chat.tasksOf(A))[0]!.status, await memory()]).toEqual(["undone", "undone"]);
    await redo(A);
    expect(await all()).toEqual({ ...after, "a.txt": lines([2, "A"], [15, "later"]) });
    expect([(await chat.tasksOf(A))[0]!.status, await memory()]).toEqual(["done", "active"]);
});

test("undoing from a later step leaves the task's memory", async () => {
    const { MemoryModel } = await import("db/client");
    const A = await newChat();
    await send(A, async (ctx) => {
        await tool(ctx, "edit", "one.txt", () => write("one.txt", "1"));
        await tool(ctx, "edit", "two.txt", () => write("two.txt", "2"));
    });
    await MemoryModel.create({ kind: "fact", scope: "session", scopeId: A, text: "two files", saidBy: "agent", source: { sessionId: A, n: 1 } });
    await undo(A, { n: 1, step: 2 });
    expect([existsSync(join(project, "two.txt")), (await chat.tasksOf(A))[0]!.undoneFrom, (await MemoryModel.findOne({ scopeId: A }))!.status]).toEqual([false, 2, "active"]);
    await undo(A, { n: 1 });
    expect((await MemoryModel.findOne({ scopeId: A }))!.status).toBe("undone");
});

test("an ended task says how many files it changed", async () => {
    await write("a.txt", lines());
    const A = await newChat();
    await send(A, async (ctx) => {
        await tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A1"])));
        await tool(ctx, "edit", "a.txt", () => write("a.txt", lines([2, "A2"])));
        await tool(ctx, "command", "new", () => write("new.txt", "x"));
    });
    await send(A, (ctx) => tool(ctx, "command", "cat a.txt", () => read("a.txt")));
    expect((await chat.tasksOf(A)).map((t) => [t.status, t.changedFiles])).toEqual([["done", 2], ["done", 0]]);
});
