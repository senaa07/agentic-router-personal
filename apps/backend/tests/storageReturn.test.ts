import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// The older version ran again on a converted chat: it saw no messages and no tasks, so it counted from 1 again
const sandbox = mkdtempSync("/tmp/ar-return-");
const { SessionModel, WorkspaceModel } = await import("db/client");
const { migrateChats } = await import("../src/services/chat/migrate");
const chat = await import("../src/services/chat/store");
const { moveSteps } = await import("../src/services/chat/splitLogs");
const { appendStep, dirsFor, readSteps } = await import("../src/services/memory/store");
const { openRepo, snapshot } = await import("../src/services/history/history");
const { undo } = await import("../src/services/runs/undo");

beforeAll(() => mongoose.connect(`mongodb://127.0.0.1:27098/ar-storage-return-${process.pid}`));
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

test("what the older version added gets new numbers, its step logs move with it, and each task undoes its own", async () => {
    const project = join(sandbox, "project");
    mkdirSync(project);
    const workspace = await WorkspaceModel.create({ path: project, name: "p", createdAt: new Date() });
    const _id = new mongoose.Types.ObjectId();
    const id = String(_id);
    const dirs = dirsFor({ id: String(workspace._id), name: "p" }, id);
    mkdirSync(dirs.history, { recursive: true });
    const repo = await openRepo(dirs.history, project, id);

    // One task's worth of the older version: the file it wrote, its log line and its arrays
    const work = async (file: string, at: string) => {
        const before = await snapshot(repo);
        writeFileSync(join(project, file), "written\n");
        const after = await snapshot(repo);
        const task = { n: 1, agent: "claude" as const, prompt: file, messageId: `u-${file}`, status: "done" as const, todos: [], startedAt: at, endedAt: at, base: before };
        await appendStep(dirs.session, task, { n: 1, name: "Write", kind: "edit", ok: true, at, files: [{ path: file, added: 1, removed: 0 }], before, after });
        const messages = [{ id: `u-${file}`, role: "user", payload: { message: file } }, { id: `a-${file}`, role: "assistant", payload: { type: "result", message: "done", usage: { costUsd: 0.01, inputTokens: 3 } } }];
        await SessionModel.collection.updateOne({ _id }, { $push: { conversation: { $each: messages }, tasks: task } as never });
    };
    await SessionModel.collection.insertOne({ _id, workspace: workspace._id, agent: "claude", threads: {}, skills: [] });
    await work("one.txt", "2026-01-01T10:00:00.000Z");
    expect(await migrateChats()).toEqual({ converted: 1, failed: [] });
    await work("two.txt", "2026-01-02T10:00:00.000Z"); // arrays again, task 1 again, in the same log file
    const arrays = (await SessionModel.collection.findOne({ _id }))!;

    // The last write fails: what was added is taken back, and nothing may be written until it is finished
    const sessions = SessionModel.collection;
    const write = sessions.updateOne;
    (sessions as any).updateOne = (filter: any, update: any) => (update.$set?.lastSeq ? Promise.reject(new Error("disk full")) : write.call(sessions, filter, update));
    try {
        expect(await migrateChats()).toEqual({ converted: 0, failed: [id] });
    } finally {
        sessions.updateOne = write;
    }
    expect((await chat.page(id)).messages.map((m) => m.id)).toEqual(["u-one.txt", "a-one.txt"]);
    expect((await chat.tasksOf(id)).map((t) => t.n)).toEqual([1]);
    const { _id: _, ...next } = (await chat.tasksOf(id))[0] as any;
    await expect(chat.addTask(id, next)).rejects.toThrow(/Restart AgenticRouter/);
    await expect(chat.addMessage(id, { id: "new", role: "user", payload: { message: "m" } })).rejects.toThrow(/Restart AgenticRouter/);
    expect(await migrateChats()).toEqual({ converted: 1, failed: [] });

    const after = (await SessionModel.collection.findOne({ _id }))!;
    expect([after.count, after.lastSeq, after.lastTask, after.totals.inputTokens, "conversation" in after, "tasks" in after]).toEqual([4, 4, 2, 6, false, false]);
    expect((await chat.page(id)).messages.map((m) => [m.seq, m.id, m.n])).toEqual([[1, "u-one.txt", 1], [2, "a-one.txt", 1], [3, "u-two.txt", 2], [4, "a-two.txt", 2]]);
    const tasks = await chat.tasksOf(id);
    expect(tasks.map((t) => [t.n, t.prompt])).toEqual([[1, "one.txt"], [2, "two.txt"]]);
    const files = async (n: number) => (await readSteps(dirs.session, tasks[n - 1]!)).flatMap((s) => s.files.map((f) => f.path));
    expect([await files(1), await files(2)]).toEqual([["one.txt"], ["two.txt"]]);
    const md = readFileSync(join(dirs.session, "conversation-0001.md"), "utf8");
    expect(md.match(/^## Task \d/gm)).toEqual(["## Task 1", "## Task 2"]);

    // A stop before the switch: the arrays are still there, everything else already done. Run again, nothing doubles
    await SessionModel.collection.updateOne({ _id }, { $set: { conversation: arrays.conversation, tasks: arrays.tasks, count: 2, lastSeq: 2, lastTask: 1, totals: arrays.totals } });
    expect(await migrateChats()).toEqual({ converted: 1, failed: [] });
    const again = (await SessionModel.collection.findOne({ _id }))!;
    expect([again.count, again.lastSeq, again.lastTask, again.totals.inputTokens]).toEqual([4, 4, 2, 6]);
    expect([(await chat.page(id)).messages.length, (await chat.tasksOf(id)).length, await files(1), await files(2)]).toEqual([4, 2, ["one.txt"], ["two.txt"]]);

    await undo(id, { n: 2 });
    expect([readFileSync(join(project, "one.txt"), "utf8"), await Bun.file(join(project, "two.txt")).exists()]).toEqual(["written\n", false]);
    expect((await chat.tasksOf(id)).map((t) => t.status)).toEqual(["done", "undone"]);
});

test("plan files move with their tasks, and doing it again overwrites none", async () => {
    const dir = join(sandbox, "plans");
    mkdirSync(join(dir, "claude"), { recursive: true });
    const file = (n: number) => join(dir, "claude", `00${n}.plan.md`);
    writeFileSync(file(1), "first");
    writeFileSync(file(2), "second");
    const task = { agent: "claude", command: "plan", startedAt: "2026-01-01T00:00:00.000Z" };
    for (let run = 0; run < 2; run++) {
        await moveSteps(dir, task, 2, 3, true);
        await moveSteps(dir, task, 1, 2, true);
    }
    expect([await Bun.file(file(1)).exists(), readFileSync(file(2), "utf8"), readFileSync(file(3), "utf8")]).toEqual([false, "first", "second"]);
});
