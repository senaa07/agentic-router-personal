import { test, expect, beforeAll, afterAll } from "bun:test";
import mongoose from "mongoose";
import type { AgentId } from "commons/types";
import { MemoryModel, SessionModel, SummaryModel, WorkspaceModel } from "db/client";
import { addMessage, addTask, setTask } from "../src/services/chat/store";
import { saveEntry } from "../src/services/memory/entries";
import { dirsFor } from "../src/services/memory/store";
import { makeWriter } from "../src/services/memory/writer";
import { contextFor, markCompacted, markDelivered } from "../src/services/runs/context";

let workspaceId: string;
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-memory-handoff-${process.pid}`);
    await Promise.all([MemoryModel.init(), SummaryModel.init(), mongoose.model("ChatMessage").init(), mongoose.model("ChatTask").init()]);
    workspaceId = String((await WorkspaceModel.create({ path: "/tmp/ar-hand", name: "p", createdAt: new Date() }))._id);
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const writer = makeWriter({
    memoryModel: async () => "stand-in",
    extract: async ({ turns }) => ({ ops: [], summaries: turns.map((t) => ({ n: t.n, text: `did<${t.n}>: the parser skips empty lines, with a test` })), model: "s", ms: 1 }),
    condense: async (texts) => `condensed ${texts.length}`,
});
const newSession = async () => String((await SessionModel.create({ workspace: workspaceId, agent: "claude" }))._id);

const ASK = "please change the parser so that empty lines are skipped, and cover it";
const REPLY = "I changed the parser and ran its tests, all pass. ".repeat(16).trim();
// One finished task of a provider, which was told everything up to it
async function turn(sessionId: string, agent: AgentId, fields: object = {}) {
    const id = crypto.randomUUID();
    const task = await addTask(sessionId, { agent, prompt: "", messageId: id, status: "running", todos: [], startedAt: new Date().toISOString(), base: "b" });
    await setTask(sessionId, task.n, { prompt: `ask<${task.n}> ${ASK}` });
    await addMessage(sessionId, { id, role: "user", payload: { message: `ask<${task.n}> ${ASK}` } }, task.n);
    await addMessage(sessionId, { id: crypto.randomUUID(), role: "assistant", payload: { type: "result", message: `reply<${task.n}> ${REPLY}`, tools: [] } }, task.n);
    await setTask(sessionId, task.n, { status: "done", ...fields });
    await SessionModel.updateOne({ _id: sessionId }, { $set: { [`threads.${agent}`]: "t" } });
    await markDelivered(sessionId, agent, task.n);
}
const turns = async (sessionId: string, agent: AgentId, count: number) => {
    for (let i = 0; i < count; i++) await turn(sessionId, agent);
};
const tell = async (sessionId: string, agent: AgentId, window = 200_000, prompt = "go on") =>
    contextFor((await SessionModel.findById(sessionId).lean<any>())!, agent, prompt, window, { dirs: dirsFor({ id: workspaceId, name: "p" }, sessionId) });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// The tasks a text speaks of, one by one, and nothing twice
function told(text: string) {
    text = text.replace(/# Related earlier work[\s\S]*?(\n\n(?=# )|$)/, ""); // other chats' tasks have the same markers
    const lines = [...text.matchAll(/^(?:- )?Task (\d+) \(/gm)].map((m) => Number(m[1]));
    expect(new Set(lines).size).toBe(lines.length);
    for (const marker of ["ask", "reply", "did"]) {
        const found = [...text.matchAll(new RegExp(`${marker}<(\\d+)>`, "g"))].map((m) => m[1]);
        expect(found).toEqual([...new Set(found)]);
    }
    return lines.sort((a, b) => a - b);
}
const report = (name: string, text: string) => console.log(`${name}: ${text.length} characters`);

test("one provider did nearly everything: the other gets summaries, then the last two exchanges in full", async () => {
    const id = await newSession();
    await turns(id, "claude", 60);
    await writer.update(id);
    const text = await tell(id, "codex");
    report("one did everything, 60 tasks", text);
    expect(text).toContain("Tasks 1-50: condensed 50");
    expect(told(text)).toEqual(range(51, 60));
    expect(text).toContain("did<51>");
    expect(text).not.toContain("did<50>");
    expect(text).toContain("Answer: reply<60>");
    expect(text).toContain("Answer: reply<59>");
    expect(text).not.toContain("reply<58>");
});

test("both did half: each gets only the other's half", async () => {
    const id = await newSession();
    await turns(id, "claude", 6);
    await turns(id, "codex", 6); // queued, no summaries: short form
    const text = await tell(id, "claude");
    report("both did half, 12 tasks, no model", text);
    expect(told(text)).toEqual(range(7, 12));
    expect(text).toContain('Task 8 (codex, done): asked "ask<8> please');
    expect(await tell(id, "codex")).not.toContain("Earlier work"); // it saw it all
});

test("taking turns: only what the other did since, nothing of its own", async () => {
    const id = await newSession();
    for (let i = 0; i < 5; i++) (await turn(id, "claude"), await turn(id, "codex"));
    const text = await tell(id, "claude");
    report("took turns, 10 tasks", text);
    expect(told(text)).toEqual([10]);
    await turn(id, "claude", { status: "interrupted", reason: "stopped by you", todos: [{ text: "write tests", done: false }] });
    const other = await tell(id, "codex");
    expect(told(other)).toEqual([11]);
    expect(other).toContain("Open todos (0 of 1 done): write tests");
    expect(other).toContain("Interrupted: Task 11");
});

test("back after a long absence: a bounded text with the newest in most detail", async () => {
    const id = await newSession();
    await turns(id, "codex", 2);
    await turns(id, "claude", 118);
    await writer.update(id);
    await turns(id, "claude", 3);
    const text = await tell(id, "codex");
    report("long absence, 121 unseen tasks", text);
    expect(text.length).toBeLessThanOrEqual(9500);
    expect(text).toContain("Tasks 1-50: condensed 50");
    expect(text).toContain("Tasks 51-100: condensed 50");
    expect(told(text)).toEqual(range(101, 123));
}, 30_000);

test("the memory and the handoff stay within the budget of an 8k, 32k and 200k window", async () => {
    await MemoryModel.deleteMany({});
    for (let i = 0; i < 60; i++) await saveEntry({ kind: i % 10 ? "fact" : "rule", scope: "user", text: `entry ${i} ${"long ".repeat(50)}`, pinned: false });
    await saveEntry({ kind: "fact", scope: "user", text: "the gateway listens on zebra port", pinned: false });
    const id = await newSession();
    await turns(id, "claude", 8);
    for (const [window, total, memory] of [[8192, 4300, 2800] /* rules keep up to 2,500 */, [32_768, 9500, 5700], [200_000, 9500, 5700]] as const) {
        const text = await tell(id, "codex", window, "where does the zebra gateway listen?");
        const block = text.slice(0, text.indexOf("# Earlier work"));
        report(`window ${window}: memory ${block.length}, all`, text);
        expect(text.length).toBeLessThanOrEqual(total);
        expect(block.length).toBeLessThanOrEqual(memory + 2);
        expect(text).toContain("User: ask<8>");
        expect(text).toContain("all pass."); // a cut answer keeps its end
        expect(block).toContain("not permission");
        if (window > 8192) expect(block).toContain("zebra"); // the prompt's words choose among the facts
    }
    // A new thread is given the other facts too, when there is room
    await MemoryModel.deleteMany({ text: /^entry/ });
    expect(await tell(id, "codex", 8192)).toContain("zebra");
});

test("memory is sent once per thread, then only what changed, and all of it after a compaction", async () => {
    await MemoryModel.deleteMany({});
    await saveEntry({ kind: "rule", scope: "user", text: "Never push to main.", pinned: false });
    const id = await newSession();
    await turns(id, "claude", 1);
    await SessionModel.updateOne({ _id: id }, { $unset: { told: "" } });
    expect(await tell(id, "claude")).toContain("Never push to main.");
    await markDelivered(id, "claude", 1);
    expect(await tell(id, "claude")).toBe("");
    await Bun.sleep(5);
    await saveEntry({ kind: "rule", scope: "user", text: "Use tabs.", pinned: false });
    const delta = await tell(id, "claude");
    expect(delta).toContain("Use tabs.");
    expect(delta).not.toContain("Never push");
    await markDelivered(id, "claude", 1);
    await markCompacted(id, "claude");
    const again = await tell(id, "claude");
    expect(again).toContain("Never push");
    expect(again).toContain("Use tabs.");
});

test("a chat of 5,000 tasks needs no more reads than one of 50", async () => {
    // Written directly: the store would take minutes. Same documents as addTask and addMessage make
    const bulk = async (count: number) => {
        const id = await newSession();
        const s = new mongoose.Types.ObjectId(id);
        const at = new Date();
        await mongoose.model("ChatTask").collection.insertMany(range(1, count).map((n) => ({ s, n, agent: "claude", prompt: `ask<${n}>`, messageId: `u${n}`, status: "done", todos: [], startedAt: at.toISOString(), base: "b" })));
        await mongoose.model("ChatMessage").collection.insertMany(range(1, count).flatMap((n) => ["user", "assistant"].map((role, i) => ({ s, seq: n * 2 - 1 + i, mid: i ? `a${n}` : `u${n}`, n, role, payload: { message: `${i ? "reply" : "ask"}<${n}>` }, at }))));
        await SessionModel.updateOne({ _id: id }, { lastTask: count, lastSeq: count * 2, count: count * 2 });
        return id;
    };
    const reads = async (count: number) => {
        const id = await bulk(count);
        let n = 0;
        mongoose.set("debug", () => void n++);
        const text = await tell(id, "codex");
        mongoose.set("debug", false);
        expect(text).toContain(`reply<${count}>`);
        return n;
    };
    const small = await reads(50);
    const large = await reads(5000);
    console.log(`reads: ${small} at 50 tasks, ${large} at 5000`);
    expect(large).toBeLessThanOrEqual(small);
}, 30_000);
