import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import mongoose from "mongoose";
import { MemoryModel, SessionModel, SummaryModel, WorkspaceModel } from "db/client";
import { addMessage, addTask, setTask } from "../src/services/chat/store";
import { saveEntry } from "../src/services/memory/entries";
import { dirsFor } from "../src/services/memory/store";
import { contextFor, markCompacted, markDelivered } from "../src/services/runs/context";

let here: string;
let there: string;
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-memory-recall-${process.pid}`);
    const project = async (name: string) => String((await WorkspaceModel.create({ path: `/tmp/ar-${name}`, name, createdAt: new Date() }))._id);
    [here, there] = [await project("here"), await project("there")];
});
beforeEach(async () => {
    await Promise.all([MemoryModel.deleteMany({}), SessionModel.deleteMany({}), SummaryModel.deleteMany({})]);
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const chat = async (workspace: string, fields: object = {}) => String((await SessionModel.create({ workspace, agent: "claude", ...fields }))._id);
async function did(sessionId: string, summary: string, status: "done" | "undone" = "done", agent: "claude" | "codex" = "claude") {
    const id = crypto.randomUUID();
    const made = await addTask(sessionId, { agent, prompt: summary, messageId: id, status: "running", todos: [], startedAt: new Date().toISOString(), base: "b" });
    await addMessage(sessionId, { id, role: "user", payload: { message: summary } }, made.n);
    await setTask(sessionId, made.n, { status });
    await SummaryModel.create({ s: sessionId, level: 0, fromN: made.n, toN: made.n, text: summary });
}
const tell = async (sessionId: string, prompt: string) => {
    const session = (await SessionModel.findById(sessionId).lean<any>())!;
    return contextFor(session, "claude", prompt, 200_000, { dirs: dirsFor({ id: String(session.workspace), name: "p" }, sessionId) });
};

test("related work is this project's, not undone, and given once per thread", async () => {
    const mine = await chat(here, { name: "Payments" });
    await did(mine, "Added the Stripe webhook handler in src/pay/webhook.ts.");
    await did(mine, "Tried a Stripe webhook retry queue.", "undone");
    await did(await chat(there, { name: "Other" }), "Stripe webhook secrets of the other project.");
    const id = await chat(here);
    const first = await tell(id, "why does the stripe webhook fail?");
    expect(first).toContain('Chat "Payments", task 1 (claude, ');
    expect(first).not.toContain("retry queue");
    expect(first).not.toContain("other project");

    // A thread that has it isn't told again; after a compaction it is
    await SessionModel.updateOne({ _id: id }, { $set: { "threads.claude": "t" } });
    await markDelivered(id, "claude", 0);
    expect(await tell(id, "why does the stripe webhook fail?")).toBe("");
    await markCompacted(id, "claude");
    expect(await tell(id, "why does the stripe webhook fail?")).toContain("webhook handler");
});

test("a caught-up provider gets what now fits and it never had; a run that fails doesn't count", async () => {
    await saveEntry({ kind: "fact", scope: "user", text: "The staging database is on port 5439.", pinned: false });
    await Bun.sleep(5);
    const id = await chat(here, { threads: { claude: "t" }, told: { claude: new Date() } });
    expect(await tell(id, "hello")).not.toContain("5439");
    await markDelivered(id, "claude", 0);
    await Bun.sleep(5);
    expect(await tell(id, "connect to the staging database")).toContain("5439");
    expect(await tell(id, "connect to the staging database")).toContain("that fits this message"); // nothing was recorded
    await markDelivered(id, "claude", 0);
    expect(await tell(id, "connect to the staging database")).toBe("");
});

test("preferences that don't all fit: pinned, then newest, and the rest is counted", async () => {
    const add = (text: string, pinned = false) => saveEntry({ kind: "preference", scope: "user", text: `${text} ${"x".repeat(380)}`, pinned });
    await add("pinned-old", true);
    for (let i = 0; i < 9; i++) await add(`pref-${i}`);
    const text = await tell(await chat(here), "hello");
    expect(text).toContain("pinned-old");
    expect(text).toContain("pref-8");
    expect(text).not.toContain("pref-0 ");
    expect(text).toMatch(/\d+ more preferences and rules are not shown/);
});

test("a summary of the provider's own tasks isn't told back; the others' tasks in a mixed one are", async () => {
    const id = await chat(here, { threads: { codex: "t" }, seen: { codex: 0 } });
    for (let i = 1; i <= 6; i++) await did(id, `step-${i}`, "done", i === 2 || i > 4 ? "claude" : "codex");
    await SummaryModel.create({ s: id, level: 1, fromN: 1, toN: 4, text: "group-of-four" });
    const session = (await SessionModel.findById(id).lean<any>())!;
    const ask = () => contextFor(session, "codex", "go on", 200_000, { dirs: dirsFor({ id: here, name: "p" }, id) });
    const mixed = await ask();
    expect(mixed).toContain("step-2");
    expect(mixed).not.toContain("group-of-four");
    await mongoose.connection.collection("tasks").updateMany({ s: new mongoose.Types.ObjectId(id), n: 2 }, { $set: { agent: "codex" } });
    expect(await ask()).not.toContain("group-of-four");
});

test("after a switch, \"continue\" finds the facts and the earlier work about what was being done", async () => {
    await saveEntry({ kind: "fact", scope: "user", text: "Stripe webhooks need the raw request body.", pinned: false });
    for (let i = 0; i < 9; i++) await saveEntry({ kind: "fact", scope: "user", text: `Unrelated ${i} ${"z".repeat(300)}`, pinned: false });
    await did(await chat(here, { name: "Payments" }), "Fixed the Stripe webhook signature check.");
    const id = await chat(here, { threads: { claude: "t" } });
    await did(id, "add a retry to the stripe webhook handler");
    const session = (await SessionModel.findById(id).lean<any>())!;
    const text = await contextFor(session, "codex", "continue", 200_000, { dirs: dirsFor({ id: here, name: "p" }, id) });
    expect(text).toContain("raw request body"); // first, though it is the oldest
    expect(text).toContain('Chat "Payments"');
    // Of the others only the newest, up to 800 characters
    expect(text).toContain("Unrelated 8");
    expect(text).not.toContain("Unrelated 0");
});

test("a caught-up provider is given only what fits", async () => {
    const id = await chat(here, { threads: { claude: "t" }, told: { claude: new Date(Date.now() + 60_000) } });
    await saveEntry({ kind: "fact", scope: "user", text: "The office is on the third floor.", pinned: true });
    expect(await tell(id, "continue")).toBe("");
});

test("earlier work is found by what was asked too, and thanks bring nothing", async () => {
    const other = await chat(here, { name: "Old" });
    await did(other, "Changed the rounding; tests pass.");
    await SummaryModel.updateMany({}, { asked: "the invoice amounts are off by a cent" });
    const id = await chat(here, { threads: { claude: "t" }, told: { claude: new Date() } });
    expect(await tell(id, "why are the invoice amounts wrong?")).toContain("Changed the rounding");
    expect(await tell(id, "thanks!")).toBe("");
});

test("work older than the newest 5,000 is still found by an exact name", async () => {
    await SummaryModel.init();
    const old = await chat(here, { name: "Long ago" });
    await did(old, "Split creditNotes.ts into two files.");
    await SummaryModel.updateMany({ s: old }, { at: new Date("2020-01-01"), w: here });
    await SummaryModel.insertMany(Array.from({ length: 5000 }, (_, i) => ({ s: new mongoose.Types.ObjectId(), w: here, level: 0, fromN: 1, toN: 1, text: `Restyled row ${i}.` })));
    expect(await tell(await chat(here), "what happened in creditNotes.ts?")).toContain("Split creditNotes.ts");
}, 30_000);
