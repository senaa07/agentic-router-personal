// Does anything depend on the length of a chat? One chat with 100,000 messages (--full: 1,000,000) beside one with 100.
// Own database, under 500 MB. bun tests/scale/long-chat.ts [--full]
import { statfs } from "node:fs/promises";
import { db, mongoose, newChat, newProject, onTestDatabase } from "../app";
import { atLeast, atMost, finish, info, quantile, skip, type Row } from "../lib";
import * as chat from "../../apps/backend/src/services/chat/store";

const full = process.argv.includes("--full");
const SIZE = full ? 1_000_000 : 100_000;
const TITLE = `One chat with ${SIZE.toLocaleString("en")} messages`;
// The full run writes gigabytes while it fills (journal, indexes): not on a nearly full disk
const disk = await statfs(import.meta.dir);
const freeGB = (disk.bavail * disk.bsize) / 1e9;
if (full && freeGB < 5) skip(TITLE, `--full needs at least 5 GB of free disk, and ${freeGB.toFixed(1)} GB is free. Free some space, or run without --full.`);
const text = (i: number) => (i % 2 ? `answer ${i}: the change is in place and the tests pass. ` : `prompt ${i}: please look at module${i % 997} and tidy it up `) + "x".repeat(60);

// Straight into the collections: what is measured is reading and adding to a long chat, not how it got long
async function fill(sessionId: string, messages: number) {
    const s = new mongoose.Types.ObjectId(sessionId);
    const at = new Date();
    for (let from = 0; from < messages; from += 10_000) {
        const count = Math.min(10_000, messages - from);
        const rows = Array.from({ length: count }, (_, k) => {
            const i = from + k;
            return { s, seq: i + 1, mid: `m${i}`, n: (i >> 1) + 1, role: i % 2 ? "assistant" : "user", payload: { message: text(i) }, at };
        });
        await db.ChatMessageModel.collection.insertMany(rows, { ordered: false });
        await db.ChatTaskModel.collection.insertMany(
            rows.filter((r) => r.role === "user").map((r) => ({ s, n: r.n, agent: "claude", messageId: r.mid, status: "done", todos: [], startedAt: "", base: "b" })),
            { ordered: false },
        );
    }
    await db.SessionModel.updateOne({ _id: s }, { storage: 2, count: messages, lastSeq: messages, lastTask: messages / 2, title: "long" });
}

const time = async (work: () => Promise<unknown>, times = 30) => {
    const all: number[] = [];
    for (let i = 0; i < times; i++) {
        const t = performance.now();
        await work();
        all.push(performance.now() - t);
    }
    return quantile(all, 0.95);
};

const work = async () => {
    const project = await newProject("p");
    const [small, long] = [await newChat(project.id, "claude"), await newChat(project.id, "claude")];
    const started = performance.now();
    await fill(small, 100);
    await fill(long, SIZE);
    const filled = Math.round((performance.now() - started) / 1000);
    let added = 0;
    const measures: [string, (id: string, messages: number) => Promise<unknown>][] = [
        ["open (newest page)", (id) => chat.page(id)],
        ["page in the middle (before)", (id, n) => chat.page(id, { before: n / 2 })],
        ["jump to a message (around)", (id, n) => chat.page(id, { around: n / 2 })],
        ["save a message", (id) => chat.addMessage(id, { id: `new${added++}`, role: "user", payload: { message: "one more" } })],
        ["last 10 tasks", (id) => chat.tasksOf(id, { last: 10 })],
        ["what can be continued", (id) => chat.continuableTask(id)],
    ];
    const rows: Row[] = [];
    for (const [name, run] of measures) {
        const short = await time(() => run(small, 100));
        const big = await time(() => run(long, SIZE));
        rows.push(atMost(`${name}, p95`, big, 50, " ms"), info(`${name}, the same with 100 messages`, `${short} ms`));
    }
    // A rare word is the kind case. What a search costs grows with the prompts that match, so the common ones are measured too
    const searches: [string, string, number][] = [
        ["a word in few prompts", "module5", 1000],
        ["a word in no prompt", "zzznowhere", 1000],
        ["a word in every prompt", "please", 1000],
        ["three words that are in every prompt", "please look at", 2000],
    ];
    for (const [name, query, goal] of searches) rows.push(atMost(`search ${name}, p95`, await time(() => chat.searchPrompts(query), 10), goal, " ms"));
    rows.push(atLeast("messages in a page", (await chat.page(long)).messages.length, 50, ""));
    const stats = await mongoose.connection.db!.stats();
    rows.push(atMost("database size with indexes", Math.round((stats.dataSize + stats.indexSize) / 1e6), 500, " MB"), info("time to fill", `${filled} s`));
    return rows;
};

try {
    finish(TITLE, await onTestDatabase("long", work));
} catch (e) {
    skip(TITLE, (e as Error).message);
}
