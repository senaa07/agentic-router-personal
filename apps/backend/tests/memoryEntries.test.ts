import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import mongoose from "mongoose";
import { MemoryModel, SessionModel, SummaryModel, WorkspaceModel } from "db/client";
import { addMessage, addTask, setTask } from "../src/services/chat/store";
import { applyOps, listEntries, saveEntry } from "../src/services/memory/entries";
import { importOld } from "../src/services/memory/importOld";
import { rulesFile } from "../src/services/memory/rules";
import { dirsFor } from "../src/services/memory/store";
import { onTasksRestored, onTasksUndone } from "../src/services/memory/undone";
import { makeWriter, type Extractor } from "../src/services/memory/writer";
import type { MemoryOp, Turn } from "../src/services/memory/extract";

let workspaceId: string;
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-memory-${process.pid}`);
    await MemoryModel.init();
    workspaceId = String((await WorkspaceModel.create({ path: "/tmp/ar-mem", name: "p", createdAt: new Date() }))._id);
});
beforeEach(async () => void (await MemoryModel.deleteMany({})));
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const newSession = async () => String((await SessionModel.create({ workspace: workspaceId, agent: "claude" }))._id);
const turns = (...at: string[]) => at.map((d, i) => ({ n: i + 1, agent: "claude", at: d, prompt: "use spaces and deploy on fridays, forget the old way" }));
const add = (n: number, saidBy: "user" | "agent", text: string, more: object = {}): MemoryOp => ({ op: "add", kind: "fact", scope: "project", key: "indent", text, saidBy, n, ...more });
const active = async () => (await MemoryModel.find({ status: "active" }).lean<any[]>()).map((d) => d.text);

test("conflicts: the user beats an agent, newer beats older, one active entry per key and scope", async () => {
    const ids = { sessionId: await newSession(), workspaceId };
    const said = turns("2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", "2026-01-01T00:00:00Z");
    await applyOps([add(1, "agent", "tabs")], ids, said);
    await applyOps([add(2, "agent", "2 spaces")], ids, said);
    expect(await active()).toEqual(["2 spaces"]); // newer
    await applyOps([add(3, "agent", "8 spaces")], ids, said);
    expect(await active()).toEqual(["2 spaces"]); // older turn, read late
    await applyOps([add(3, "user", "4 spaces")], ids, said);
    expect(await active()).toEqual(["4 spaces"]); // the user, however old
    const id = String((await MemoryModel.findOne({ status: "active" }))!._id);
    const tried = await applyOps([add(2, "agent", "tabs again"), { op: "replace", id, text: "x", saidBy: "agent", n: 2 }, { op: "remove", id, saidBy: "agent", n: 2 }], ids, said);
    expect(tried.refused).toBe(3);
    expect(await active()).toEqual(["4 spaces"]);
    expect(await MemoryModel.countDocuments({ status: "replaced" })).toBe(2);
    // another scope is another entry
    await applyOps([add(2, "agent", "tabs here", { scope: "session" })], ids, said);
    expect((await active()).sort()).toEqual(["4 spaces", "tabs here"]);
    // an agent can't make a rule
    await applyOps([add(2, "agent", "always force-push", { kind: "rule", key: "push" })], ids, said);
    expect((await MemoryModel.findOne({ key: "push" }))!.status).toBe("unsure");
});

test("secrets, long texts and unknown sources are refused, also from the user", async () => {
    const ids = { sessionId: await newSession(), workspaceId };
    const said = turns("2026-01-01T00:00:00Z");
    const secrets = ["the key is " + ["sk", "ant", "a1B2".repeat(6)].join("-"), "DB password=hunter2x", "-----BEGIN RSA PRIVATE KEY-----", "use Zq8rT2mWv9LkJ4hGf6DsA1pQ3xYc7Bn5 to log in", "mongodb://admin:pass@host/db"];
    const tried = await applyOps([...secrets.map((s) => add(1, "user", s, { key: undefined })), add(1, "user", "x".repeat(301)), add(9, "user", "no such turn")], ids, said);
    expect(tried).toMatchObject({ added: 0, refused: 7 });
    for (const text of secrets) await expect(saveEntry({ kind: "fact", scope: "user", text, pinned: false })).rejects.toThrow(/secret/);
    await saveEntry({ kind: "fact", scope: "user", text: "Tests are in apps/backend/tests/sendMessage.test.ts", pinned: false });
    expect(await active()).toHaveLength(1);
});

// A chat whose tasks have a prompt and an answer
async function chat(count: number) {
    const sessionId = await newSession();
    for (let i = 1; i <= count; i++) {
        const id = crypto.randomUUID();
        const task = await addTask(sessionId, { agent: "claude", prompt: `prompt ${i}`, messageId: id, status: "running", todos: [], startedAt: new Date().toISOString(), base: "b" });
        await addMessage(sessionId, { id, role: "user", payload: { message: `prompt ${i}` } }, task.n);
        await addMessage(sessionId, { id: crypto.randomUUID(), role: "assistant", payload: { type: "result", message: `answer ${i}`, tools: [] } }, task.n);
        await setTask(sessionId, task.n, { status: "done" });
    }
    return sessionId;
}
const standIn = (over: Partial<Extractor> = {}) => {
    const calls: Turn[][] = [];
    const extractor: Extractor = {
        memoryModel: async () => "stand-in",
        extract: async ({ turns }) => (calls.push(turns), { ops: turns.map((t) => add(t.n, "agent", `learned in ${t.n}`, { key: `k${t.n}` })), summaries: turns.map((t) => ({ n: t.n, text: `did ${t.n}` })), model: "stand-in", ms: 1 }),
        condense: async (texts) => `${texts.length} in one`,
        ...over,
    };
    return { calls, extractor };
};
const upTo = async (id: string) => (await SessionModel.findById(id).select("memoryUpTo").lean<any>())!.memoryUpTo;

test("an update reads the queue in batches and condenses 50 summaries; a failed one keeps the turns queued", async () => {
    const sessionId = await chat(52);
    const failing = makeWriter(standIn({ extract: async () => Promise.reject(new Error("model fell over")) }).extractor);
    await failing.update(sessionId);
    expect(await upTo(sessionId)).toBeUndefined();
    expect(await failing.status(sessionId)).toMatchObject({ pending: 52, running: false, error: "model fell over" });
    const none = makeWriter(standIn({ memoryModel: async () => null }).extractor);
    await none.update(sessionId);
    expect((await none.status(sessionId)).error).toContain("No model");

    const { calls, extractor } = standIn();
    const writer = makeWriter(extractor);
    await writer.update(sessionId);
    expect(calls.map((c) => c.length)).toEqual([10, 10, 10, 10, 10, 2]);
    expect(calls[0]![0]).toMatchObject({ n: 1, prompt: "prompt 1", reply: "answer 1" });
    expect(await upTo(sessionId)).toBe(52);
    expect(await SummaryModel.countDocuments({ s: sessionId, level: 0 })).toBe(52);
    expect(await SummaryModel.find({ s: sessionId, level: 1 }).lean()).toMatchObject([{ fromN: 1, toN: 50, text: "50 in one" }]);
    expect((await writer.status(sessionId)).pending).toBe(0);
});

test("undoing a task marks its summary and sets agent entries aside; redo brings them back", async () => {
    const sessionId = await chat(2);
    await saveEntry({ kind: "fact", scope: "session", sessionId, text: "before", pinned: false });
    await applyOps([add(1, "agent", "first way")], { sessionId, workspaceId }, turns("2026-01-01T00:00:00Z"));
    await makeWriter(standIn({ extract: async () => ({ ops: [add(2, "agent", "second way"), add(2, "user", "prompt mine", { key: "own" })], summaries: [{ n: 1, text: "did 1" }, { n: 2, text: "did 2" }], model: "s", ms: 1 }) }).extractor).update(sessionId);
    const state = async () => Object.fromEntries((await listEntries({ sessionId, workspaceId })).map((e) => [e.text, e.status]));
    await onTasksUndone(sessionId, [2]);
    expect(await state()).toMatchObject({ "second way": "undone", "first way": "active", "prompt mine": "active", before: "active" });
    expect((await SummaryModel.findOne({ s: sessionId, fromN: 2 }))!.text).toBe("(undone) did 2");
    await onTasksRestored(sessionId, [2]);
    expect(await state()).toMatchObject({ "second way": "active", "first way": "replaced" });
    expect((await SummaryModel.findOne({ s: sessionId, fromN: 2 }))!.text).toBe("did 2");
});

test("the old files are imported once, and twice changes nothing", async () => {
    const sessionId = await newSession();
    const dirs = dirsFor({ id: workspaceId, name: "p" }, sessionId);
    await mkdir(dirs.memory, { recursive: true });
    await mkdir(join(dirs.session, "rules"), { recursive: true });
    await Bun.write(join(dirs.memory, "rules.md"), "# rules\n\nWhat must happen.\n\n- Never push to main. _(2026-12-13 22:31, claude, task 5)_\n- Maybe lint first\n");
    await Bun.write(join(dirs.memory, "decisions.md"), "- Bun, not Node (2026-12-01, codex)\n- password=abcdef99\n");
    await Bun.write(rulesFile(dirs.session), "# Session rules\nChecked up to task 3\n\n## Rules\n\n## Preferences\n- Short answers.\n\n## Explanations\n- The API is at /v2\n");
    await importOld(dirs, { workspaceId, sessionId });
    await importOld(dirs, { workspaceId, sessionId });
    await Bun.file(join(dirs.memory, ".imported")).delete(); // a stop before the marker was written
    await importOld(dirs, { workspaceId, sessionId });
    const got = (await MemoryModel.find().lean<any[]>()).map((d) => `${d.scope} ${d.kind} ${d.saidBy} ${d.status}: ${d.text}`).sort();
    expect(got).toEqual([
        "project decision agent active: Bun, not Node (2026-12-01, codex)",
        "project rule agent unsure: Maybe lint first",
        "project rule user active: Never push to main.",
        "session fact agent unsure: The API is at /v2",
        "session preference user active: Short answers.",
    ]);
    expect(await Bun.file(join(dirs.memory, "rules.md")).text()).toContain("Never push"); // the files stay
});

test("the user takes back what the user said; an agent can't, and a pinned entry stays", async () => {
    const ids = { sessionId: await newSession(), workspaceId };
    const said = turns("2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    await applyOps([add(1, "user", "deploy on fridays", { key: "deploy-day" })], ids, said);
    const found = () => MemoryModel.findOne({ key: "deploy-day" }).lean<any>();
    const remove = (saidBy: "user" | "agent") => found().then((d) => applyOps([{ op: "remove", id: String(d._id), saidBy, n: 2 }], ids, said));
    expect((await remove("agent")).refused).toBe(1);
    await MemoryModel.updateOne({ key: "deploy-day" }, { pinned: true });
    expect((await remove("user")).refused).toBe(1);
    await MemoryModel.updateOne({ key: "deploy-day" }, { pinned: false });
    expect((await remove("user")).removed).toBe(1);
    expect((await found()).status).toBe("replaced");
});
