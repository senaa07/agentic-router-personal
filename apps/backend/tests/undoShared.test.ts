import { test, expect, beforeAll, afterAll, beforeEach, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";

// Two chats working in one real project; undo in one must leave the other's work alone
const sandbox = mkdtempSync("/tmp/ar-undo-");
const { SessionModel, WorkspaceModel } = await import("db/client");
const chat = await import("../src/services/chat/store");
const { openRepo, snapshot } = await import("../src/services/history/history");
const { recorder } = await import("../src/services/history/live");
const { appendStep, dirsFor } = await import("../src/services/memory/store");
const { previewUndo, undo, redo, taskDiff } = await import("../src/services/runs/undo");
const { realPath } = await import("../src/adapters/index");

beforeAll(() => mongoose.connect(`mongodb://127.0.0.1:27098/ar-undo-${process.pid}`));
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    rmSync(sandbox, { recursive: true, force: true });
});

let project = "", workspace: { id: string; name: string }, A = "", B = "";
let round = 0;
beforeEach(async () => {
    project = await realPath(sandbox) + `/p${++round}`;
    mkdirSync(project);
    const id = String((await WorkspaceModel.create({ path: project, name: "p", createdAt: new Date() }))._id);
    workspace = { id, name: "p" };
    const make = async (name: string) => String((await SessionModel.create({ workspace: id, agent: "claude", name }))._id);
    [A, B] = [await make("chat A"), await make("chat B")];
});

const write = (p: string, text: string | Uint8Array) => Bun.write(join(project, p), text);
const read = (p: string) => Bun.file(join(project, p)).text();
const exists = (p: string) => existsSync(join(project, p));
const lines = (...changed: [number, string][]) => {
    const all = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    for (const [i, text] of changed) all[i] = text;
    return all.join("\n") + "\n";
};

// A task as the app records one: a base snapshot, then a step after each tool call
async function start(session: string) {
    const dirs = dirsFor(workspace, session);
    mkdirSync(dirs.history, { recursive: true });
    const repo = await openRepo(dirs.history, project, session);
    const base = await snapshot(repo);
    const task = await chat.addTask(session, { agent: "claude", prompt: "p", messageId: crypto.randomUUID(), status: "running", todos: [], startedAt: new Date().toISOString(), base });
    const rec = recorder(repo, session, base);
    let n = 0;
    const step = async (id: string, paths?: string[]) => appendStep(dirs.session, task, { n: ++n, at: new Date().toISOString(), name: paths ? "Edit" : "Bash", kind: paths ? "edit" : "command", ok: true, ...(await rec.step(id, paths)) });
    return {
        n: task.n,
        async edit(path: string, text: string | Uint8Array) {
            const id = crypto.randomUUID();
            await rec.before(id);
            await write(path, text);
            await step(id, [join(project, path)]);
        },
        async command(fn: () => unknown) {
            const id = crypto.randomUUID();
            await rec.before(id);
            await fn();
            await step(id);
        },
        async done() {
            rec.end();
            await chat.setTask(session, task.n, { status: "done", endedAt: new Date().toISOString() });
        },
    };
}
async function edited(session: string, files: Record<string, string | Uint8Array>) {
    const t = await start(session);
    for (const [path, text] of Object.entries(files)) await t.edit(path, text);
    await t.done();
    return t.n;
}
const actions = async (session: string, n: number) => Object.fromEntries((await previewUndo(session, { n })).map((f) => [f.path, f.action]));
const statuses = async (session: string) => (await chat.tasksOf(session)).map((t) => t.status);

test("other lines: only this chat's go, the preview names the other, redo gives the same bytes", async () => {
    await write("a.txt", lines());
    const n = await edited(A, { "a.txt": lines([2, "A"]) });
    const m = await edited(B, { "a.txt": lines([2, "A"], [15, "B"]) });
    const [file] = await previewUndo(A, { n });
    expect(file).toMatchObject({ action: "merge", changedSince: true, others: [{ sessionId: B, label: "chat B", n: m }] });
    expect(await undo(A, { n })).toEqual({ left: [], conflicts: [], unsure: [] });
    expect(await read("a.txt")).toBe(lines([15, "B"]));
    // the other chat is told to read the file again
    expect((await SessionModel.findById(B))!.pendingNote).toContain("a.txt");
    expect(await redo(A)).toEqual({ left: [], conflicts: [] });
    expect(await read("a.txt")).toBe(lines([2, "A"], [15, "B"]));
    expect(await statuses(A)).toEqual(["done"]);
});

test("the same lines: a conflict is left alone, unless overwriting is chosen", async () => {
    await write("a.txt", lines());
    const n = await edited(A, { "a.txt": lines([2, "A"]) });
    await edited(B, { "a.txt": lines([2, "B"]) });
    expect(await actions(A, n)).toEqual({ "a.txt": "conflict" });
    expect((await undo(A, { n })).conflicts).toEqual(["a.txt"]);
    expect(await read("a.txt")).toBe(lines([2, "B"]));
    // nothing could be done, so nothing was written: no task is marked and there is nothing to redo
    expect(await statuses(A)).toEqual(["done"]);
    await expect(redo(A)).rejects.toThrow(/nothing to redo/);
    await undo(A, { n }, ["a.txt"]);
    expect(await read("a.txt")).toBe(lines());
    await redo(A);
    expect(await read("a.txt")).toBe(lines([2, "B"]));
});

test("a folder this chat created keeps the other chat's file; a file the other chat deleted stays deleted", async () => {
    await write("gone.txt", lines());
    const n = await edited(A, { "new/a.txt": "mine\n", "gone.txt": lines([1, "A"]) });
    const t = await start(B);
    await t.edit("new/b.txt", "theirs\n");
    await t.command(() => rmSync(join(project, "gone.txt")));
    await t.done();
    expect(await actions(A, n)).toEqual({ "new/a.txt": "restore", "gone.txt": "conflict" });
    await undo(A, { n });
    expect([exists("new/a.txt"), await read("new/b.txt"), exists("gone.txt")]).toEqual([false, "theirs\n", false]);
});

test("the user's later lines stay, with line endings, a missing final newline and the executable bit", async () => {
    const crlf = (first: string, last: string) => `${first}\r\nb\r\nc\r\nd\r\ne\r\nf\r\n${last}`;
    await write("run.sh", crlf("a", "g"));
    chmodSync(join(project, "run.sh"), 0o755);
    const n = await edited(A, { "run.sh": crlf("A", "g") });
    await write("run.sh", crlf("A", "user"));
    await undo(A, { n });
    expect(await read("run.sh")).toBe(crlf("a", "user"));
    expect(statSync(join(project, "run.sh")).mode & 0o111).not.toBe(0);
});

test("A, B, A on one file: undoing both A tasks, or only the later one, keeps B's lines", async () => {
    await write("a.txt", lines());
    const first = await edited(A, { "a.txt": lines([2, "A1"]) });
    await edited(B, { "a.txt": lines([2, "A1"], [10, "B"]) });
    const second = await edited(A, { "a.txt": lines([2, "A1"], [10, "B"], [17, "A2"]) });
    await undo(A, { n: second });
    expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "B"]));
    await redo(A);
    await undo(A, { n: first });
    expect(await read("a.txt")).toBe(lines([10, "B"]));
    await redo(A);
    expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "B"], [17, "A2"]));
});

test("B edits between two steps of one task of A: B's lines are not taken for A's", async () => {
    await write("a.txt", lines());
    const t = await start(A);
    await t.edit("a.txt", lines([2, "A1"]));
    await edited(B, { "a.txt": lines([2, "A1"], [10, "B"]) });
    await t.edit("a.txt", lines([2, "A1"], [10, "B"], [17, "A2"]));
    await t.done();
    await undo(A, { n: t.n });
    expect(await read("a.txt")).toBe(lines([10, "B"]));
});

test("a command while another chat works: its edits aren't recorded, other files are shared and left alone", async () => {
    await write("b.txt", "b\n");
    const a = await start(A);
    const b = await start(B);
    await a.command(async () => {
        await b.edit("b.txt", "B\n");
        await write("out.txt", "built\n");
    });
    await a.done();
    await b.done();
    expect((await previewUndo(A, { n: a.n })).map((f) => [f.path, f.unsure])).toEqual([["out.txt", true]]); // b.txt isn't A's at all
    expect(await undo(A, { n: a.n })).toMatchObject({ unsure: ["out.txt"], nothing: true });
    expect([await read("out.txt"), await read("b.txt")]).toEqual(["built\n", "B\n"]);
    // even alone, a command's file may hold the user's own work: it is only taken back when named
    const later = await start(A);
    await later.command(() => write("late.txt", "x"));
    await later.done();
    await undo(A, { n: later.n });
    expect(exists("late.txt")).toBe(true);
    await undo(A, { n: later.n }, ["late.txt"]);
    expect(exists("late.txt")).toBe(false);
});

test("a binary file another chat changed can't be merged; the task's diff shows only its own part", async () => {
    await write("img.bin", new Uint8Array([0, 1, 2]));
    await write("a.txt", lines());
    const n = await edited(A, { "img.bin": new Uint8Array([0, 9]), "a.txt": lines([2, "A"]) });
    await edited(B, { "img.bin": new Uint8Array([0, 7]), "a.txt": lines([2, "A"], [15, "B"]) });
    expect(await actions(A, n)).toEqual({ "a.txt": "merge", "img.bin": "conflict" });
    const { diff, files } = await taskDiff(A, n);
    expect(files).toEqual(["a.txt", "img.bin"]);
    expect(diff).toContain("+A");
    expect(diff).not.toContain("+B");
});

test("a crash after the files are restored: undo again finishes without taking anything out twice", async () => {
    const { ChatTaskModel } = await import("db/client");
    await write("a.txt", lines());
    const first = await edited(A, { "a.txt": lines([2, "A1"]) });
    await edited(B, { "a.txt": lines([2, "A1"], [10, "B"]) });
    await edited(A, { "a.txt": lines([2, "A1"], [10, "B"], [17, "A2"]) });
    const real = ChatTaskModel.updateOne.bind(ChatTaskModel);
    let calls = 0;
    // the first task is saved, the second isn't
    const crash = spyOn(ChatTaskModel, "updateOne").mockImplementation(((...args: Parameters<typeof real>) => {
        if (++calls === 2) throw new Error("boom");
        return real(...args);
    }) as never);
    await expect(undo(A, { n: first })).rejects.toThrow(/stopped partway/);
    crash.mockRestore();
    expect(await statuses(A)).toEqual(["undone", "done"]);
    await undo(A, { n: first });
    expect(await read("a.txt")).toBe(lines([10, "B"]));
    expect(await statuses(A)).toEqual(["undone", "undone"]);
    await redo(A);
    expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "B"], [17, "A2"]));
    expect(await statuses(A)).toEqual(["done", "done"]);
});

test("each provider of the chat is told once, and the other chat too", async () => {
    const { markDelivered } = await import("../src/services/runs/context");
    await SessionModel.updateOne({ _id: A }, { $set: { threads: { claude: "t", codex: "u" } } });
    await write("a.txt", lines());
    const n = await edited(A, { "a.txt": lines([2, "A"]) });
    await edited(B, { "a.txt": lines([2, "A"], [15, "B"]) });
    await undo(A, { n });
    const of = async (id: string) => (await SessionModel.findById(id))!;
    const note = (await of(A)).pendingNote!;
    expect((await of(B)).pendingNote).toContain("a.txt");
    await markDelivered(A, "claude", n, note);
    expect([(await of(A)).pendingNote, [...(await of(A)).noteSeenBy!]]).toEqual([note, ["claude"]]);
    await markDelivered(A, "codex", n, note);
    expect((await of(A)).pendingNote).toBeUndefined();
    expect((await of(B)).pendingNote).toContain("a.txt");
});

test("snapshots before the last 200 tasks are dropped; such a task says it is too old", async () => {
    const { dropBefore, diff } = await import("../src/services/history/history");
    const dirs = dirsFor(workspace, A);
    mkdirSync(dirs.history, { recursive: true });
    const repo = await openRepo(dirs.history, project, A);
    const take = async (text: string) => (await write("a.txt", text), snapshot(repo));
    const [old, cut, last] = [await take("1"), await take("2"), await take("3")];
    await dropBefore(dirs.history, [cut], "now");
    expect((await diff(repo, cut, last)).map((f) => f.path)).toEqual(["a.txt"]);
    await expect(diff(repo, old, last)).rejects.toThrow();
    for (let i = 0; i <= 200; i++) await chat.addTask(A, { agent: "claude", prompt: "p", messageId: `m${i}`, status: "done", todos: [], startedAt: "", base: last });
    await expect(previewUndo(A, { n: 1 })).rejects.toThrow(/too old/);
});

test("a crash during redo: redo again finishes, and both chats are told", async () => {
    const { ChatTaskModel } = await import("db/client");
    await write("a.txt", lines());
    const first = await edited(A, { "a.txt": lines([2, "A1"]) });
    await edited(B, { "a.txt": lines([2, "A1"], [10, "B"]) });
    await edited(A, { "a.txt": lines([2, "A1"], [10, "B"], [17, "A2"]) });
    await undo(A, { n: first });
    await SessionModel.updateOne({ _id: B }, { $unset: { pendingNote: "", pendingPaths: "" } });
    const real = ChatTaskModel.updateOne.bind(ChatTaskModel);
    let calls = 0;
    const crash = spyOn(ChatTaskModel, "updateOne").mockImplementation(((...args: Parameters<typeof real>) => {
        if (++calls === 2) throw new Error("boom");
        return real(...args);
    }) as never);
    await expect(redo(A)).rejects.toThrow(/stopped partway/);
    crash.mockRestore();
    await redo(A);
    expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "B"], [17, "A2"]));
    expect(await statuses(A)).toEqual(["done", "done"]);
    expect((await SessionModel.findById(B))!.pendingNote).toContain("restored these files: a.txt");
});

test("pruneSnapshots cuts a long chat's history at its oldest kept task", async () => {
    const { pruneSnapshots } = await import("../src/services/runs/undo");
    const dirs = dirsFor(workspace, A);
    mkdirSync(dirs.history, { recursive: true });
    const repo = await openRepo(dirs.history, project, A);
    const snaps = [];
    for (const text of ["1", "2", "3"]) snaps.push((await write("a.txt", text), await snapshot(repo)));
    for (let i = 0; i <= 200; i++) await chat.addTask(A, { agent: "claude", prompt: "p", messageId: `m${i}`, status: "done", todos: [], startedAt: "", base: snaps[i ? 1 : 0]! });
    await pruneSnapshots();
    expect((await Bun.file(join(dirs.history, "shallow")).text()).trim()).toBe(snaps[1]!);
});

// Task 2 edits a.txt and runs a command, so undoing it leaves the command's file and the task stays
async function partlyUndone() {
    await write("a.txt", lines());
    const first = await edited(A, { "a.txt": lines([2, "A1"]) });
    const t = await start(A);
    await t.edit("a.txt", lines([2, "A1"], [10, "A2"]));
    await t.command(() => write("out.txt", "built\n"));
    await t.done();
    await undo(A, { n: t.n });
    return first;
}

for (const who of ["the user", "another chat"]) {
    test(`redo after two undos keeps what ${who} changed between them`, async () => {
        const first = await partlyUndone();
        const theirs = lines([2, "A1"], [16, "between"]);
        if (who === "the user") await write("a.txt", theirs);
        else await edited(B, { "a.txt": theirs });
        await undo(A, { n: first });
        expect(await read("a.txt")).toBe(lines([16, "between"]));
        expect(await redo(A)).toEqual({ left: [], conflicts: [] });
        expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "A2"], [16, "between"]));
    });
}

test("an edit between two undos on the undone lines: redo only goes back over the second", async () => {
    const first = await partlyUndone();
    await write("a.txt", lines([2, "A1"], [10, "mine"]));
    expect((await undo(A, { n: first })).lost).toEqual(["a.txt"]);
    expect(await read("a.txt")).toBe(lines([10, "mine"]));
    await redo(A);
    expect(await read("a.txt")).toBe(lines([2, "A1"], [10, "mine"]));
});

test("one file that can't be redone doesn't take the others' redo with it", async () => {
    await write("a.txt", lines());
    await write("c.txt", "c\n");
    const first = await edited(A, { "a.txt": lines([2, "A1"]) });
    const t = await start(A);
    await t.edit("a.txt", lines([2, "A1"], [10, "A2"]));
    await t.edit("c.txt", "A\n");
    await t.command(() => write("out.txt", "built\n"));
    await t.done();
    await undo(A, { n: t.n });
    await write("a.txt", lines([2, "A1"], [10, "mine"]));
    expect((await undo(A, { n: first })).lost).toEqual(["a.txt"]);
    expect(await redo(A)).toEqual({ left: [], conflicts: [] });
    expect([await read("a.txt"), await read("c.txt")]).toEqual([lines([2, "A1"], [10, "mine"]), "A\n"]);
    expect(await statuses(A)).toEqual(["done", "done"]);
});
