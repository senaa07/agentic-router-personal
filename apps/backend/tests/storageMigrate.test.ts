import { test, expect, beforeAll, afterAll } from "bun:test";
import mongoose from "mongoose";
import { ChatMessageModel, ChatTaskModel, SessionModel } from "db/client";
import { chatsToV1, migrateChats } from "../src/services/chat/migrate";
import * as chat from "../src/services/chat/store";
import { openSession } from "../src/services/chat/info";

beforeAll(() => mongoose.connect(`mongodb://127.0.0.1:27098/ar-storage-migrate-${process.pid}`));
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const id = () => new mongoose.Types.ObjectId();
const raw = async (_id: unknown) => (await SessionModel.collection.findOne({ _id: _id as never }))!;
const talk = [
    { id: "old", role: "user", payload: { message: "before tasks" } },
    { id: "u1", role: "user", payload: { message: "add a median" } },
    { id: "a1", role: "assistant", payload: { type: "result", message: "done", tools: [{ name: "Edit", file: "a.ts" }], usage: { costUsd: 0.04, inputTokens: 5, cacheReadTokens: 2 } } },
];
const task = { n: 1, agent: "claude", prompt: "add a median", messageId: "u1", status: "done", todos: [{ text: "t", done: true }], startedAt: "2026-01-02T00:00:00.000Z", base: "abc" };
const old = (fields: object = {}) => ({ _id: id(), workspace: id(), agent: "claude", threads: { claude: "t" }, skills: [], conversation: talk, tasks: [task], ...fields });

test("chats move to their own collections, one unreadable chat doesn't stop the others, and all of it comes back", async () => {
    const good = old();
    const fork = old({ name: "Work (fork)" }); // the same message ids
    const damaged = old({ conversation: "not a list" });
    const half = old();
    await SessionModel.collection.insertMany([good, damaged, fork, half] as never);
    // As a stop half way leaves a chat: copied, part of its messages there, not switched over
    await mongoose.connection.collection("sessions_v1").insertOne(structuredClone({ ...half, _id: half._id, workspace: half.workspace }) as never);
    await ChatMessageModel.collection.insertOne({ s: half._id, seq: 1, mid: "old", role: "user", payload: talk[0]!.payload, at: new Date() });

    const first = await migrateChats();
    expect(first).toEqual({ converted: 3, failed: [String(damaged._id)] });
    expect(await raw(damaged._id)).toEqual({ ...damaged, convertError: "its messages are not a list" } as never);
    await expect(chat.addMessage(String(damaged._id), { id: "x", role: "user", payload: { message: "m" } })).rejects.toThrow(/messages are not a list/);
    await expect(openSession({ sessionId: String(damaged._id) })).rejects.toThrow(/messages are not a list.*delete/);

    for (const s of [good, fork, half]) {
        const now = await raw(s._id);
        expect([now.storage, now.count, now.lastSeq, now.lastTask, now.title, now.costTotals, "conversation" in now, "tasks" in now]).toEqual([2, 3, 3, 1, "before tasks", { claude: 0.04 }, false, false]);
        expect(now.totals).toMatchObject({ responses: 1, inputTokens: 7, costUsd: 0.04 });
        expect((await chat.page(String(s._id))).messages.map((m) => [m.id, m.seq, m.n])).toEqual([["old", 1, undefined], ["u1", 2, 1], ["a1", 3, 1]]);
        expect(await chat.tasksOf(String(s._id))).toEqual([task] as never);
    }
    expect(await mongoose.connection.collection("sessions_v1").findOne({ _id: good._id })).toEqual(good as never);
    expect(await migrateChats()).toEqual({ converted: 0, failed: [String(damaged._id)] });
    await chat.deleteChat(String(damaged._id));
    await SessionModel.deleteOne({ _id: damaged._id });

    expect(await chatsToV1()).toEqual({ restored: 3, refused: [] });
    for (const s of [good, fork, half]) expect(await raw(s._id)).toEqual({ ...s, costTotals: { claude: 0.04 } } as never);
    expect(await ChatMessageModel.countDocuments()).toBe(0);
    expect(await ChatTaskModel.countDocuments()).toBe(0);
});

test("a chat that no longer fits one document is not put back", async () => {
    await SessionModel.collection.deleteMany({});
    const big = String((await SessionModel.create({ workspace: id(), agent: "claude", storage: 2 }))._id);
    for (let i = 0; i < 17; i++) await chat.addMessage(big, { id: `b${i}`, role: "user", payload: { message: "x".repeat(1024 * 1024) } });
    const r = await chatsToV1();
    expect(r).toMatchObject({ restored: 0, refused: [{ id: big, reason: "it no longer fits one 16 MB document" }] });
    expect((await raw(new mongoose.Types.ObjectId(big))).storage).toBe(2);
    expect(await ChatMessageModel.countDocuments()).toBe(17);
});

test("damaged items are repaired instead of closing the chat", async () => {
    await SessionModel.collection.deleteMany({});
    const s = old({
        conversation: [{ role: "user", payload: { message: "no id" } }, null, { id: "u1", role: "user", payload: { message: "a" }, note: "kept" }, { id: "a1", role: "assistant", payload: null }, { id: "u1", role: "user", payload: { message: "b" } }],
        tasks: [task, { ...task, messageId: "repaired-1" }],
    });
    await SessionModel.collection.insertOne({ ...s } as never);
    expect(await migrateChats()).toEqual({ converted: 1, failed: [] });
    const { messages } = await chat.page(String(s._id));
    expect(messages.map((m) => [m.id, m.role, m.n])).toEqual([["repaired-1", "user", 2], ["repaired-2", "assistant", 2], ["u1", "user", 1], ["a1", "assistant", 1], ["u1-5", "user", undefined]]);
    expect(messages[3]!.payload.message).toContain("damaged");
    expect((await chat.tasksOf(String(s._id))).map((t) => [t.n, t.messageId])).toEqual([[1, "u1"], [2, "repaired-1"]]);
    expect((await ChatMessageModel.collection.findOne({ s: s._id, mid: "u1" }))!.extra).toEqual({ note: "kept" });
    expect((await mongoose.connection.collection("sessions_v1").findOne({ _id: s._id }))!.conversation).toEqual(s.conversation);
});
