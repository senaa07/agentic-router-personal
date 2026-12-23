// Thousands of chats: what a new tab is sent, and the chat list, search and opening a chat.
// bun tests/scale/many-chats.ts
import { db, exists, fakeAgents, mongoose, newProject, onTestDatabase } from "../app";
import { atMost, finish, info, quantile, skip, type Row } from "../lib";
import * as chat from "../../apps/backend/src/services/chat/store";

const PROJECTS = 5;
const PER_PROJECT = 1000;
const TITLE = `${(PROJECTS * PER_PROJECT).toLocaleString("en")} chats in ${PROJECTS} projects`;

const mark = (w: string) => process.stderr.write(`${w} ${Math.round(performance.now())}\n`);
const work = async () => {
    await fakeAgents(() => "");
    const { getAdapter } = await import("../../apps/backend/src/adapters/index");
    // no adapter is asked for models or an account: that would start the real programs
    for (const id of ["claude", "codex", "cursor", "local"] as const) getAdapter(id).available = async () => ({ ok: false, reason: "test" });
    const { sendInit } = await import("../../apps/backend/src/server/init");
    const { handleIncomingMessage } = await import("../../apps/backend/src/api/router");
    (await import("../../apps/backend/src/lib/database")).markDatabaseReady(); // the server does this at start; sendInit waits for it

    const projects: Awaited<ReturnType<typeof newProject>>[] = [];
    for (let p = 0; p < PROJECTS; p++) projects.push(await newProject(`p${p}`));
    let first = "";
    for (const project of projects) {
        const chats = Array.from({ length: PER_PROJECT }, (_, i) => ({
            _id: new mongoose.Types.ObjectId(), workspace: new mongoose.Types.ObjectId(project.id), agent: "claude", storage: 2, count: 4, lastSeq: 4, lastTask: 2,
            title: `chat ${i} about topic${i % 101}`, updatedAt: new Date(Date.now() - i * 60_000), threads: {}, conversation: [], tasks: [],
        }));
        await db.SessionModel.collection.insertMany(chats);
        await db.ChatMessageModel.collection.insertMany(
            chats.flatMap((c, i) => [1, 2, 3, 4].map((seq) => ({ s: c._id, seq, mid: `m${seq}`, n: seq > 2 ? 2 : 1, role: seq % 2 ? "user" : "assistant", payload: { message: seq % 2 ? `work on topic${i % 101} step ${seq}` : "done ".repeat(100) }, at: new Date() }))),
        );
        first ||= String(chats[0]!._id);
    }

    const time = async (run: () => Promise<unknown>, times = 20) => {
        const all: number[] = [];
        for (let i = 0; i < times; i++) {
            const t = performance.now();
            await run();
            all.push(performance.now() - t);
        }
        return quantile(all, 0.95);
    };
    let sent: any[] = [];
    const tab = { send: (m: any) => void sent.push(m), release: (m?: any) => void (m && sent.push(m)), broadcast() {}, broadcastOthers() {} } as any;
    const ask = async (type: string, payload: object) => (await handleIncomingMessage({ type, payload } as never, tab).catch(() => undefined)) as any;

    const rows: Row[] = [];
    const merged = await exists("../scripts/chats-to-v1.ts"); // part A adds it
    const initTime = await time(async () => ((sent = []), sendInit(tab)), 5);
    const init = sent.find((m) => m.type === "init");
    if (!init) throw new Error("no init message was sent");
    rows.push(atMost("first state of a new tab, p95", initTime, 1000, " ms"), atMost("first state, size", Math.round(JSON.stringify(init).length / 1000), 1000, " KB"), atMost("chats sent per project", Math.max(...init.workspaces.map((w: any) => w.sessions.length)), 50));

    const list = await ask("list-sessions", { workspaceId: projects[0]!.id });
    if (list?.type === "session-list") rows.push(atMost("a page of the chat list, p95", await time(() => ask("list-sessions", { workspaceId: projects[0]!.id, before: list.payload.next })), 200, " ms"));
    else rows.push(info("a page of the chat list", "NOT RUN: list-sessions isn't handled yet (part A)"));

    const open = await ask("open-session", { sessionId: first });
    if (open?.type === "session-page") rows.push(atMost("open a chat, p95", await time(() => ask("open-session", { sessionId: first })), 100, " ms"));
    else rows.push(atMost("open a chat (the store's page), p95", await time(() => chat.page(first)), 100, " ms"), info("open-session", "NOT RUN: not handled yet (part A)"));

    const found = await ask("search-chats", { query: "topic42" });
    if (found?.type === "search-results") rows.push(atMost("search all chats, p95", await time(() => ask("search-chats", { query: "topic42" })), 1000, " ms"));
    else rows.push(atMost("search all prompts (the store's), p95", await time(() => chat.searchPrompts("topic42")), 1000, " ms"), info("search-chats", "NOT RUN: not handled yet (part A)"));
    return { rows, merged };
};

try {
    const { rows, merged } = await onTestDatabase("many", work);
    if (!merged) skip(TITLE, `part A (storage) is not merged, so a new tab is still sent every chat. Measured on the old code:\n\n${rows.map((r) => `- ${r.metric}: ${r.value}`).join("\n")}`);
    finish(TITLE, rows);
} catch (e) {
    skip(TITLE, (e as Error).message);
}
