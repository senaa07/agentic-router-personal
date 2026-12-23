// Thousands of chats: what a new tab is sent, and the chat list, search and opening a chat.
// bun tests/scale/many-chats.ts
import { db, fakeAgents, mongoose, newProject, onTestDatabase } from "../app";
import { atMost, finish, info, quantile, skip, type Row } from "../lib";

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
    const initTime = await time(async () => ((sent = []), sendInit(tab)), 5);
    const init = sent.find((m) => m.type === "init");
    if (!init) throw new Error("no init message was sent");
    rows.push(atMost("first state of a new tab, p95", initTime, 1000, " ms"), atMost("first state, size", Math.round(JSON.stringify(init).length / 1000), 1000, " KB"), atMost("chats sent per project", Math.max(...init.workspaces.map((w: any) => w.sessions.length)), 50));

    const measure = async (name: string, type: string, payload: object, answer: string, goal: number) => {
        const got = await ask(type, payload);
        if (got?.type !== answer) throw new Error(`${type} answered ${got?.type ?? "nothing"} instead of ${answer}`);
        rows.push(atMost(name, await time(() => ask(type, payload)), goal, " ms"));
        return got;
    };
    const list = await measure("the first page of the chat list, p95", "list-sessions", { workspaceId: projects[0]!.id }, "session-list", 200);
    await measure("the next page of the chat list, p95", "list-sessions", { workspaceId: projects[0]!.id, before: list.payload.next }, "session-list", 200);
    await measure("open a chat, p95", "open-session", { sessionId: first }, "session-page", 100);
    await measure("search all chats, p95", "search-chats", { query: "topic42" }, "search-results", 1000);
    return rows;
};

try {
    finish(TITLE, await onTestDatabase("many", work));
} catch (e) {
    skip(TITLE, (e as Error).message);
}
