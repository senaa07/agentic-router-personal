// Times and sizes with one chat of 100,000 messages and 2,000 chats. Its own database and data folder, both removed after.
//   bun run apps/backend/scripts/measure-chat.ts   (MONGO=mongodb://127.0.0.1:27098 by default)
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const sandbox = mkdtempSync("/tmp/ar-measure-");
process.env.AGENTICROUTER_ROOT = join(sandbox, "root");
process.env.OLLAMA_HOST = "127.0.0.1:9";
const { default: mongoose } = await import("mongoose");
const { ChatMessageModel, ChatTaskModel, SessionModel, WorkspaceModel } = await import("db/client");
const { migrateChats } = await import("../src/services/chat/migrate");
const { openSession, listSessions, searchChats } = await import("../src/services/chat/info");
const { sendMessage } = await import("../src/services/runs/sendMessage");
const { recoverTasks } = await import("../src/services/runs/tasks");
const { claudeAdapter } = await import("../src/adapters/claude");
const { metrics } = await import("../src/lib/metrics");

const size = (x: unknown) => `${(Buffer.byteLength(JSON.stringify(x)) / 1024).toFixed(1)} KB`;
async function measure(what: string, work: () => Promise<unknown>, times = 5) {
    const ms: number[] = [];
    let result: unknown;
    for (let i = 0; i < times; i++) {
        const t = performance.now();
        result = await work();
        ms.push(performance.now() - t);
    }
    ms.sort((a, b) => a - b);
    console.log(`${what}: ${ms[Math.floor(times / 2)]!.toFixed(1)} ms (worst ${ms[times - 1]!.toFixed(1)})${result === undefined ? "" : `, ${size(result)}`}`);
}

await mongoose.connect(`${process.env.MONGO ?? "mongodb://127.0.0.1:27098"}/ar-storage-measure-${process.pid}`);
try {
    await migrateChats(); // builds the indexes
    mkdirSync(join(sandbox, "project"));
    const workspaces = await WorkspaceModel.insertMany(Array.from({ length: 40 }, (_, i) => ({ path: join(sandbox, i ? `p${i}` : "project"), name: `p${i}`, createdAt: new Date() })));
    const skeleton = { agent: "claude", storage: 2, skills: [], threads: {} };
    await SessionModel.collection.insertMany(Array.from({ length: 1999 }, (_, i) => ({ ...skeleton, workspace: workspaces[i % 40]!._id, title: `chat number ${i}`, count: 2, updatedAt: new Date(Date.now() - i * 1000) })));

    const N = Number(process.env.MESSAGES ?? 100_000);
    const s = new mongoose.Types.ObjectId();
    await SessionModel.collection.insertOne({ ...skeleton, _id: s, workspace: workspaces[0]!._id, title: "the long chat", count: N, lastSeq: N, lastTask: N / 2, updatedAt: new Date() });
    const answer = "A plausible answer with some words in it. ".repeat(20);
    const at = new Date();
    for (let from = 0; from < N; from += 10_000) {
        const rows = Array.from({ length: Math.min(10_000, N - from) }, (_, i) => from + i + 1);
        await ChatMessageModel.collection.insertMany(rows.map((seq) => ({ s, seq, mid: `m${seq}`, n: Math.ceil(seq / 2), role: seq % 2 ? "user" : "assistant", at, payload: seq % 2 ? { message: `prompt ${seq} about the parser${seq === 101 ? " and a walrus" : ""}` } : { type: "result", message: answer, tools: [{ name: "Edit", file: "a.ts" }] } })));
        await ChatTaskModel.collection.insertMany(rows.filter((seq) => seq % 2).map((seq) => ({ s, n: Math.ceil(seq / 2), agent: "claude", prompt: `prompt ${seq}`, messageId: `m${seq}`, status: seq === 1 ? "interrupted" : "done", todos: [], startedAt: at.toISOString(), base: "b" })));
    }
    const sessionId = String(s);
    console.log(`Filled: ${N} messages, ${N / 2} tasks, 2000 chats in 40 projects\n`);

    await measure("open the newest page", () => openSession({ sessionId }));
    await measure("page back (before the middle)", () => openSession({ sessionId, before: N / 2 }));
    await measure("jump to a message (around)", () => openSession({ sessionId, around: 101 }));
    await measure("search prompts and names", () => searchChats("walrus parser"));

    claudeAdapter.available = async () => ({ ok: true });
    claudeAdapter.listCommands = async () => [];
    claudeAdapter.run = async (ctx) => (ctx.onText("fine"), { type: "result", message: "fine" });
    const sent: unknown[] = [];
    const client = { send() {}, broadcast: (m: unknown) => void sent.push(m), broadcastOthers() {} };
    const send = async () => void (await sendMessage(client, { sessionId, message: "hello" }));
    await measure("first send (writes the chat's newest Markdown file)", send, 1);
    // The older parts are written in the background: wait for them, so they don't count against the sends
    const t = performance.now();
    const parts = Math.ceil((N / 2) / 500);
    while ([...new Glob("session/*/conversation-*.md").scanSync(process.env.AGENTICROUTER_ROOT!)].length < parts) await Bun.sleep(100);
    console.log(`  the ${parts} parts were all there ${((performance.now() - t) / 1000).toFixed(1)} s later`);
    sent.length = 0;
    await measure("send with a stand-in adapter", send);
    console.log(`  bytes to a tab per send: ${(Buffer.byteLength(JSON.stringify(sent)) / 5 / 1024).toFixed(1)} KB`);
    for (const m of metrics()) console.log(`  ${m.name}: p50 ${m.p50} ms, max ${m.max} ms`);

    console.log("");
    await measure("start: conversion check and recovery, 2,000 chats", async () => void (await migrateChats(), await recoverTasks(new Date())), 3);
    await measure("start: what init lists (50 chats of each project)", async () => Promise.all((await WorkspaceModel.find()).map((w) => listSessions(String(w._id)))), 3);
} finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    rmSync(sandbox, { recursive: true, force: true });
}
