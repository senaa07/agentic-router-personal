import { test, expect, beforeAll, afterAll } from "bun:test";
import mongoose from "mongoose";
import { ChatMessageModel, ChatTaskModel, SessionModel } from "db/client";
import * as chat from "../src/services/chat/store";

let id = "";
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-chat-${process.pid}`);
    await Promise.all([ChatMessageModel.init(), ChatTaskModel.init()]);
    id = String((await SessionModel.create({ workspace: new mongoose.Types.ObjectId(), agent: "claude" }))._id);
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});
const user = (k: string, message: string) => ({ id: k, role: "user" as const, payload: { message } });

test("messages keep their order, are saved once, and come in pages", async () => {
    for (let i = 1; i <= 7; i++) await chat.addMessage(id, user(`m${i}`, `prompt ${i} ${i === 3 ? "zebra crossing" : ""}`), i);
    expect((await chat.addMessage(id, user("m2", "again"))).seq).toBe(2);
    const seqs = (p: chat.Page) => [p.messages.map((m) => m.seq), p.hasOlder, p.hasNewer];
    expect(seqs(await chat.page(id, {}, 3))).toEqual([[5, 6, 7], true, false]);
    expect(seqs(await chat.page(id, { before: 5 }, 3))).toEqual([[2, 3, 4], true, true]);
    expect(seqs(await chat.page(id, { before: 2 }, 3))).toEqual([[1], false, true]);
    expect(seqs(await chat.page(id, { after: 5 }, 3))).toEqual([[6, 7], true, false]);
    expect(seqs(await chat.page(id, { around: 4 }, 4))).toEqual([[2, 3, 4, 5], true, true]);
    const s = (await SessionModel.findById(id).lean())!;
    expect([s.count, s.lastSeq, s.title]).toEqual([7, 7, "prompt 1"]);
    expect((await chat.searchPrompts("zebra crossing")).map((h) => h.seq)).toEqual([3]);
});

test("two writers at once never share a number", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => chat.addMessage(id, user(`p${i}`, "x"))));
    expect((await chat.page(id, {}, 100)).messages.map((m) => m.seq)).toEqual(Array.from({ length: 37 }, (_, i) => i + 1));
});

test("tasks: numbering, conditional change, what can be continued, delete", async () => {
    const t = { agent: "claude" as const, prompt: "p", messageId: "m1", status: "interrupted" as const, todos: [], startedAt: "", base: "b" };
    const a = await chat.addTask(id, t);
    const b = await chat.addTask(id, { ...t, status: "running", continues: a.n });
    expect([a.n, b.n]).toEqual([1, 2]);
    expect(await chat.continuableTask(id)).toBeUndefined();
    expect(await chat.setTask(id, 2, { status: "undone", undoneFrom: 1 }, "running")).toBe(true);
    expect(await chat.setTask(id, 2, { status: "done" }, "running")).toBe(false);
    expect((await chat.continuableTask(id))?.n).toBe(1);
    await chat.setTask(id, 2, { undoneFrom: null });
    expect((await chat.taskOf(id, 2))?.undoneFrom).toBeUndefined();
    await chat.deleteChat(id);
    expect([(await chat.page(id)).messages, await chat.tasksOf(id)]).toEqual([[], []]);
});
