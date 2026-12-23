#!/usr/bin/env bun
// A stand-in for `codex app-server`: speaks the protocol the adapter uses. FAKE_SCENARIO picks what goes wrong (or not).
import { appendFileSync, writeFileSync } from "node:fs";

const scenario = process.env.FAKE_SCENARIO ?? "";
const log = (m: unknown) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(m) + "\n");
const out = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (method: string, params: object, threadId = "t1") => out({ method, params: { threadId, ...params } });
const item = (type: string, extra: object = {}) => ({ id: type + "1", type, ...extra });
const done = (status = "completed", threadId = "t1") => note("turn/completed", { threadId, turn: { id: "u1", status, items: [], error: status === "failed" ? { message: "the model failed" } : null } });

log({ argv: process.argv.slice(2) });
if (scenario === "nostart") process.exit(1);
if (scenario === "garbage") out({ id: 1, result: {} }), process.stdout.write("this is not json\n");

let buf = "";
for await (const chunk of process.stdin) {
    buf += chunk;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        const m = JSON.parse(buf.slice(0, i));
        log(m);
        if (m.id === undefined) continue;
        const reply = (result: object = {}) => out({ id: m.id, result });
        switch (m.method) {
            case "account/login/start":
                reply({ type: "apiKey" });
                break;
            case "initialize":
                reply({ userAgent: "fake" });
                break;
            case "thread/start":
            case "thread/resume":
                if (scenario === "replay") note("thread/tokenUsage/updated", { turnId: "old", tokenUsage: { total: { inputTokens: 5000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 500, reasoningOutputTokens: 0, totalTokens: 5000 }, last: { inputTokens: 5000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 500, reasoningOutputTokens: 0, totalTokens: 5000 }, modelContextWindow: 1000 } });
                if (scenario === "nothread") {
                    out({ id: m.id, error: { code: -32600, message: "Thread not found: t1" } });
                    break;
                }
                reply({ thread: { id: "t1" }, model: "fake-model" });
                // a goal paused earlier is replayed after the resume
                if (scenario === "goalreplay") note("thread/goal/updated", { turnId: null, goal: { threadId: "t1", objective: "old", status: "paused" } });
                break;
            case "review/start":
                if (scenario === "missing") {
                    out({ id: m.id, error: { code: -32601, message: "Method not found" } });
                    break;
                }
                reply({ turn: { id: "u1" }, reviewThreadId: "t1" });
                if (scenario === "crash") process.exit(3);
                if (scenario === "pipescrash") {
                    Bun.spawn(["sh", "-c", "sleep 300 & echo $! > \"$FAKE_PIDFILE\""], { stdio: ["ignore", "inherit", "inherit"], detached: true } as never);
                    await Bun.sleep(300);
                    process.exit(3);
                }
                if (scenario === "pipes") {
                    // a process in a session of its own, left behind by a shell that exits: no parent and no group to find it by, and our pipes stay open
                    Bun.spawn(["sh", "-c", "sleep 300 & echo $! > \"$FAKE_PIDFILE\""], { stdio: ["ignore", "inherit", "inherit"], detached: true } as never);
                    await Bun.sleep(300);
                }
                if (scenario === "foreign") {
                    note("turn/completed", { turn: { id: "x", status: "failed", items: [], error: { message: "someone else's turn" } } }, "other");
                    note("item/completed", { item: item("agentMessage", { text: "someone else's text" }) }, "other");
                }
                const usage = (total: number, last: number) => ({ total: { inputTokens: total, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: total / 10, reasoningOutputTokens: 0, totalTokens: total }, last: { inputTokens: last, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: last / 10, reasoningOutputTokens: 0, totalTokens: last }, modelContextWindow: 1000 });
                note("thread/tokenUsage/updated", { turnId: "u1", tokenUsage: usage(100, 40) });
                note("thread/tokenUsage/updated", { turnId: "u1", tokenUsage: usage(130, 30) });
                if (scenario === "hang") {
                    // a child that must not outlive the server
                    const child = Bun.spawn(["sleep", "300"]);
                    writeFileSync(process.env.FAKE_PIDFILE!, String(child.pid));
                    break;
                }
                note("item/started", { item: item("enteredReviewMode", { review: "uncommitted changes" }) });
                if (scenario === "request") out({ id: 99, method: "item/commandExecution/requestApproval", params: {} });
                note("item/started", { item: item("commandExecution", { command: "git diff", status: "inProgress", aggregatedOutput: null, exitCode: null }) });
                note("item/completed", { item: item("commandExecution", { command: "git diff", status: "completed", aggregatedOutput: "diff", exitCode: 0 }) });
                if (scenario !== "noexit") note("item/completed", { item: item("exitedReviewMode", { review: "Found 1 problem in a.ts" }) });
                if (scenario !== "noexit") note("item/completed", { item: item("agentMessage", { text: "Found 1 problem in a.ts" }) }); // as the real server does
                done();
                break;
            case "turn/start": {
                const tid = m.params.threadId; // a side question runs in the fork
                reply({ turn: { id: "u1" } });
                if (m.params.collaborationMode?.mode === "plan") note("item/completed", { item: item("plan", { text: "1. do it" }) }, tid);
                else note("item/completed", { item: item("agentMessage", { text: tid === "t1" ? "skill ran" : "side answer" }) }, tid);
                done(scenario === "failed" ? "failed" : "completed", tid);
                break;
            }
            case "thread/fork":
                reply({ thread: { id: "t2" } });
                break;
            case "thread/goal/get":
                reply({ goal: scenario === "nogoal" ? null : { threadId: "t1", objective: "x", status: scenario === "goaldone" ? "complete" : "active" } });
                break;
            case "thread/goal/set": {
                if (scenario === "nogoal") {
                    out({ id: m.id, error: { code: -32600, message: "cannot update goal for thread t1: no goal exists" } });
                    break;
                }
                const goal = (status: string) => ({ threadId: "t1", objective: m.params.objective ?? "x", status });
                if (m.params.status === "paused") {
                    reply({ goal: goal("paused") });
                    break;
                }
                // active: the server starts the turns by itself; the goal ends with the second one
                if (scenario === "goalslow") await Bun.sleep(600); // Stop comes before the answer
                reply({ goal: goal("active") });
                note("thread/goal/updated", { turnId: null, goal: goal("active") });
                note("turn/started", { turn: { id: "g1" } });
                note("item/completed", { item: item("agentMessage", { id: "m1", text: "step 1" }) });
                if (scenario === "goalhang") break; // the turn never ends
                done();
                if (scenario === "goalstuck") break; // active, and no new turn
                if (scenario === "goalcrash") process.exit(3);
                await Bun.sleep(scenario === "goalquick" ? 0 : 100);
                note("turn/started", { turn: { id: "g2" } });
                if (scenario === "goalquick") await Bun.sleep(800); // the next turn runs longer than the idle limit
                note("item/completed", { item: item("agentMessage", { id: "m2", text: "step 2" }) });
                note("thread/goal/updated", { turnId: "g2", goal: goal("complete") });
                done();
                break;
            }
            case "account/rateLimits/read":
                reply({ rateLimits: {}, rateLimitsByLimitId: { codex: { limitId: "codex", limitName: "Codex", primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: null } }, accountId: "acct-secret" });
                break;
            case "account/usage/read":
                reply({ summary: { lifetimeTokens: 1234567 }, dailyUsageBuckets: null });
                break;
            case "thread/compact/start":
                reply({});
                note("item/completed", { item: item("contextCompaction") });
                done();
                break;
            case "skills/list":
                reply({ data: [{ cwd: ".", skills: [{ name: "my-skill", description: "d", path: "/x/SKILL.md", enabled: true }], errors: [] }] });
                break;
            default:
                out({ id: m.id, error: { code: -32601, message: "Method not found" } });
        }
    }
}
