import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import mongoose from "mongoose";
import type { OutgoingMessageType } from "commons/types";

const sandbox = mkdtempSync("/tmp/ar-live-");
const { ChatMessageModel, SessionModel, WorkspaceModel } = await import("db/client");
const { ROOT } = await import("../src/lib/paths");
const { sendMessage } = await import("../src/services/runs/sendMessage");
const { openSession, listSessions, searchChats } = await import("../src/services/chat/info");
const { recoverUnsaved } = await import("../src/services/chat/save");
const chat = await import("../src/services/chat/store");
const { claudeAdapter } = await import("../src/adapters/claude");

const seen: OutgoingMessageType[] = []; // what every tab gets
const client = { send() {}, broadcast: (m: OutgoingMessageType) => void seen.push(m), broadcastOthers() {} };
let workspaceId = "";
beforeAll(async () => {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-storage-live-${process.pid}`);
    await ChatMessageModel.init();
    mkdirSync(join(sandbox, "project"));
    workspaceId = String((await WorkspaceModel.create({ path: join(sandbox, "project"), name: "p", createdAt: new Date() }))._id);
    claudeAdapter.available = async () => ({ ok: true });
    claudeAdapter.listCommands = async () => [];
});
afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});
const newSession = async () => String((await SessionModel.create({ workspace: workspaceId, agent: "claude", storage: 2 }))._id);
const open = async (sessionId: string) => (await openSession({ sessionId })).payload;

test("a tab that joins in the middle of a run gets every character once, in order with the tool rows", async () => {
    const s = await newSession();
    let joined: Awaited<ReturnType<typeof open>> | undefined;
    let from = 0;
    let calls = 0;
    claudeAdapter.run = async (ctx) => {
        if (calls++) return { type: "result", message: "" }; // the rules follow-up
        ctx.onText("one ");
        ctx.onText("two ");
        await Bun.sleep(80);
        ctx.onText("three "); // not yet sent when the tab asks
        joined = await open(s);
        from = seen.length;
        ctx.onText("four ");
        ctx.onToolUse({ name: "Edit", file: "a.ts" });
        ctx.onText("five");
        return { type: "result", message: "one two three four five" };
    };
    await sendMessage(client, { sessionId: s, message: "count" });

    expect(joined!.live).toMatchObject({ text: "one two three ", tools: [], stopping: false });
    expect(joined!.messages.map((m) => m.role)).toEqual(["user"]);
    expect(joined!.session).toMatchObject({ running: true, count: 1, title: "count" });
    let text = joined!.live!.text;
    const order: string[] = [];
    for (const m of seen.slice(from)) {
        if (m.type === "text-delta") {
            expect(m.payload.at).toBe(text.length);
            text += m.payload.text;
            order.push(m.payload.text);
        }
        if (m.type === "tool-use") order.push(m.payload.tool.name);
    }
    expect(text).toBe("one two three four five");
    expect(order).toEqual(["four ", "Edit", "five"]);

    const after = await open(s);
    expect([after.live, after.session.running, after.messages.map((m) => m.seq), after.tasks.map((t) => t.status)]).toEqual([undefined, false, [1, 2], ["done"]]);
    const update = seen.findLast((m) => m.type === "session-updated")!;
    expect(update.type === "session-updated" && [update.payload.tasks.map((t) => t.n), update.payload.session?.count]).toEqual([[1], 2]);

    claudeAdapter.run = async () => ({ type: "result", message: "second answer" });
    await sendMessage(client, { sessionId: s, message: "again" });
    const dir = join(ROOT, "session", `p-${s}`);
    const md = readFileSync(join(dir, "conversation-0001.md"), "utf8");
    expect(md.match(/^## Task \d/gm)).toEqual(["## Task 1", "## Task 2"]);
    expect(md).toContain("**Assistant (claude):** second answer");
});

test("an answer the database refuses waits in a file and is saved at the next start", async () => {
    const s = await newSession();
    claudeAdapter.run = async () => ({ type: "result", message: "precious answer" });
    const create = ChatMessageModel.create;
    let tries = 0;
    (ChatMessageModel as any).create = (doc: any) => (doc.role === "assistant" ? (tries++, Promise.reject(new Error("disk full"))) : create.call(ChatMessageModel, doc));
    seen.length = 0;
    let answer;
    try {
        answer = await sendMessage(client, { sessionId: s, message: "keep this" });
    } finally {
        ChatMessageModel.create = create;
    }
    expect(tries).toBe(3);
    expect(answer).toMatchObject({ type: "assistant-message", payload: { message: { payload: { message: "precious answer" } } } });
    const file = join(ROOT, "session", `p-${s}`, "unsaved", `${(answer as any).payload.message.id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(seen.find((m) => m.type === "error")).toMatchObject({ payload: { message: expect.stringContaining(file) } });
    expect((await chat.tasksOf(s))[0]!.status).toBe("done"); // the task is closed all the same
    expect((await open(s)).session.count).toBe(1); // tries that failed are not counted

    expect(await recoverUnsaved()).toBe(1);
    expect(existsSync(file)).toBe(false);
    const after = await open(s);
    expect([after.session.count, after.messages.map((m) => [m.payload.message, m.n])]).toEqual([2, [["keep this", 1], ["precious answer", 1]]]);
    const md = readFileSync(join(ROOT, "session", `p-${s}`, "conversation-0001.md"), "utf8");
    expect([md.match(/keep this/g)!.length, md.match(/precious answer/g)!.length]).toEqual([1, 1]);
});

test("the list comes in pages, and search finds names and prompts", async () => {
    await SessionModel.deleteMany({});
    await SessionModel.collection.insertMany(Array.from({ length: 53 }, (_, i) => ({ workspace: new mongoose.Types.ObjectId(workspaceId), agent: "claude", storage: 2, name: `chat ${i}`, skills: [], updatedAt: new Date(1000 + Math.floor(i / 2)) })));
    const first = await listSessions(workspaceId);
    const rest = await listSessions(workspaceId, first.next);
    expect([first.sessions.length, rest.sessions.length, rest.next]).toEqual([50, 3, undefined]);
    expect(new Set([...first.sessions, ...rest.sessions].map((x) => x.id)).size).toBe(53);

    const s = first.sessions[0]!.id;
    await chat.addMessage(s, { id: "q", role: "user", payload: { message: "the walrus is (very) late" } });
    const hits = await searchChats("walrus late", workspaceId);
    expect(hits.map((h) => [h.sessionId, h.seq, h.label])).toEqual([[s, 1, first.sessions[0]!.name!]]);
    expect(await searchChats("zz(")).toHaveLength(0); // typed characters are not a pattern
    expect((await searchChats("chat 52")).map((h) => h.seq)).toEqual([undefined]);
});

test("a tab that doesn't keep up is closed, and a message that is too long is refused", async () => {
    const { Tab } = await import("../src/server/connection");
    const { addMessage } = await import("../src/api/chat");
    const sent: string[] = [];
    let closed = 0;
    const socket = { readyState: 1, bufferedAmount: 0, send: (m: string) => void sent.push(m), terminate: () => void closed++ };
    const tab = new Tab(socket as never);
    tab.release();
    const note = { type: "stop-requested", payload: { sessionId: "s" } } as const;
    await tab.send(note);
    socket.bufferedAmount = 9 * 1024 * 1024;
    await tab.send(note);
    expect([sent.length, closed]).toEqual([1, 1]);

    const long = await addMessage(client, { type: "add-message", payload: { sessionId: "s", message: "x".repeat(200_001) } } as never);
    expect(long).toMatchObject({ type: "error", payload: { message: expect.stringContaining("too long") } });
    expect("sessionId" in (long as any).payload).toBe(false);
});

// A real socket this time. The client is bare TCP: ws's own pause() does nothing under Bun
test("a client that stops reading is cut off once 8 MB wait for it", async () => {
    const { WebSocketServer } = await import("ws");
    const { connect } = await import("node:net");
    const { Tab } = await import("../src/server/connection");
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => server.on("listening", r));
    const accepted = new Promise<import("ws").WebSocket>((r) => server.on("connection", r));
    const client = connect((server.address() as { port: number }).port, "127.0.0.1", () => {
        client.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
        client.pause();
    });
    try {
        const socket = await accepted;
        let closed = false;
        socket.on("close", () => (closed = true));
        const tab = new Tab(socket);
        tab.release();
        const piece = { type: "notice", payload: { sessionId: "s", title: "t", text: "x".repeat(1024 * 1024) } } as const;
        let sent = 0;
        for (; sent < 64 && socket.readyState === 1; sent++) {
            await tab.send(piece);
            await Bun.sleep(5);
        }
        expect(sent).toBeLessThan(40); // 8 MB, and what the system itself takes
        for (let i = 0; i < 100 && !closed; i++) await Bun.sleep(10);
        expect(closed).toBe(true);
    } finally {
        client.destroy();
        server.close();
    }
}, 20_000);

test("Stop keeps what was said, once, and ends the live state in order", async () => {
    const { stopRun } = await import("../src/api/chat");
    const s = await newSession();
    let during: Awaited<ReturnType<typeof open>> | undefined;
    claudeAdapter.run = async (ctx) => {
        ctx.onText("half ");
        ctx.onToolUse({ name: "Edit", file: "a.ts" });
        ctx.onText("an answer");
        await stopRun({ type: "stop-run", payload: { sessionId: s } });
        ctx.onText(" that must not show"); // after Stop
        during = await open(s);
        return { type: "stopped", message: "" };
    };
    seen.length = 0;
    const answer = (await sendMessage(client, { sessionId: s, message: "stop me" })) as any;

    expect(during!.live).toMatchObject({ text: "half an answer", stopping: true, tools: [{ name: "Edit" }] });
    expect(answer.payload.message.payload).toMatchObject({ type: "stopped", message: "half an answer", tools: [{ name: "Edit" }] });
    const order = seen.flatMap((m) => (m.type === "text-delta" ? [m.payload.text] : m.type === "tool-use" ? ["tool"] : []));
    expect(order).toEqual(["half ", "tool", "an answer"]);
    const after = await open(s);
    expect([after.live, after.session.running, after.session.continuable]).toEqual([undefined, false, 1]);
    expect(after.messages.map((m) => m.payload.message)).toEqual(["stop me", "half an answer"]);
    expect(readFileSync(join(ROOT, "session", `p-${s}`, "conversation-0001.md"), "utf8").match(/half an answer/g)).toHaveLength(1);
});
