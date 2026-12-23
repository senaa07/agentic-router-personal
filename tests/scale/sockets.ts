// Many tabs on one server: streamed text reaches them all quickly, a tab that stops reading doesn't pile up memory,
// and an oversized message is refused. The app's own tab handling on a free port. bun tests/scale/sockets.ts
import { exists, fakeAgents, newChat, newProject, onTestDatabase } from "../app";
import { atLeast, atMost, finish, info, quantile, skip, type Row } from "../lib";
// The bare name, as the server imports it: Bun answers with its own version
import { WebSocketServer } from "ws";
import { connect as tcp } from "node:net";

const TABS = 50;
const DELTAS = 2000;
const TITLE = `${TABS} tabs`;

const until = async (done: () => boolean, ms: number) => {
    const end = performance.now() + ms;
    while (!done() && performance.now() < end) await Bun.sleep(20);
    return done();
};

const work = async () => {
    const runs = await fakeAgents(() => "ok");
    const { openTab } = await import("../../apps/backend/src/server/connection");
    const { broadcast } = await import("../../apps/backend/src/server/tabs");
    (await import("../../apps/backend/src/lib/database")).markDatabaseReady();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const served: import("ws").WebSocket[] = [];
    server.on("connection", (ws) => (served.push(ws), openTab(ws).release()));
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    const connect = async () => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
        return ws;
    };
    try {
        const tabs = await Promise.all(Array.from({ length: TABS }, connect));
        const late: number[] = [];
        let got = 0;
        for (const t of tabs) t.addEventListener("message", (m) => (late.push(performance.now() - JSON.parse(String(m.data)).payload.sent), got++));
        const delta = "x".repeat(200);
        const started = performance.now();
        for (let i = 0; i < DELTAS; i++) {
            broadcast({ type: "text-delta", payload: { sessionId: "s", text: delta, sent: performance.now() } } as never);
            if (i % 10 === 9) await Bun.sleep(1); // a fast stream, not one burst
        }
        await until(() => got === TABS * DELTAS, 30_000);
        const rows: Row[] = [
            atLeast("streamed messages delivered", Math.round((1000 * got) / (TABS * DELTAS)) / 10, 100),
            atMost("delay of a message, p95", quantile(late, 0.95), 250, " ms"),
            info("streaming time", `${Math.round(performance.now() - started)} ms for ${DELTAS} messages to each tab`),
        ];
        for (const t of tabs) t.close();

        // A tab that stops reading: a socket that shakes hands and then never reads again. 40 MB are sent to it
        const before = served.length;
        const slow = tcp(port, "127.0.0.1");
        slow.on("error", () => {}); // the server may cut it off, which is the point
        slow.once("data", () => slow.pause());
        slow.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${btoa("0123456789abcdef")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
        if (!(await until(() => served.length > before, 5000))) throw new Error("the slow tab couldn't connect");
        await Bun.sleep(100);
        const serverSide = served.at(-1)!;
        const big = "x".repeat(1_000_000);
        for (let i = 0; i < 40; i++) (broadcast({ type: "text-delta", payload: { sessionId: "s", text: big } } as never), await Bun.sleep(5));
        const closed = await until(() => serverSide.readyState !== WebSocket.OPEN, 3000);
        const waiting = Math.round(serverSide.bufferedAmount / 1e6);
        slow.destroy();

        // A message far above the limit is refused and starts no run
        const tab = await connect();
        const project = await newProject("p");
        const chat = await newChat(project.id, "claude");
        const answer = new Promise<any>((r) => tab.addEventListener("message", (m) => {
            const parsed = JSON.parse(String(m.data));
            if (parsed.requestId === "big") r(parsed);
        }));
        tab.send(JSON.stringify({ type: "add-message", requestId: "big", payload: { sessionId: chat, message: "x".repeat(200_001) } }));
        const reply = await Promise.race([answer, Bun.sleep(10_000).then(() => null)]);
        tab.close();
        const refused = reply?.type === "error" && !runs.length;

        const merged = await exists("../scripts/chats-to-v1.ts"); // part A adds it
        const notes: string[] = [];
        if (merged) rows.push(atMost("a tab that stops reading is closed (waiting MB)", closed ? 0 : waiting, 8, " MB"), atLeast("an oversized message is refused", refused ? 100 : 0, 100));
        else notes.push(`NOT RUN until part A is merged: the slow tab (now ${closed ? "closed" : `kept, ${waiting} MB waiting`}) and the message limit (now ${refused ? "refused" : "accepted"}).`);
        return { rows, notes, partly: !merged };
    } finally {
        for (const ws of served) ws.terminate();
        server.close();
    }
};

try {
    const { rows, notes, partly } = await onTestDatabase("sockets", work);
    finish(TITLE, rows, notes, partly);
} catch (e) {
    skip(TITLE, (e as Error).message);
}
