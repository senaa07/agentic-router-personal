#!/usr/bin/env bun
// A stand-in for `codex app-server`: speaks the protocol the adapter uses. FAKE_SCENARIO picks what goes wrong (or not).
import { appendFileSync, writeFileSync } from "node:fs";

const scenario = process.env.FAKE_SCENARIO ?? "";
const log = (m: unknown) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(m) + "\n");
const out = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (method: string, params: object) => out({ method, params });
const item = (type: string, extra: object = {}) => ({ id: type + "1", type, ...extra });
const done = (status = "completed") => note("turn/completed", { threadId: "t1", turn: { id: "u1", status, items: [], error: status === "failed" ? { message: "the model failed" } : null } });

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
            case "initialize":
                reply({ userAgent: "fake" });
                break;
            case "thread/start":
            case "thread/resume":
                reply({ thread: { id: "t1" }, model: "fake-model" });
                break;
            case "review/start":
                if (scenario === "missing") {
                    out({ id: m.id, error: { code: -32601, message: "Method not found" } });
                    break;
                }
                reply({ turn: { id: "u1" }, reviewThreadId: "t1" });
                if (scenario === "crash") process.exit(3);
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
                done();
                break;
            case "turn/start":
                reply({ turn: { id: "u1" } });
                if (m.params.collaborationMode?.mode === "plan") note("item/completed", { item: item("plan", { text: "1. do it" }) });
                else note("item/completed", { item: item("agentMessage", { text: "skill ran" }) });
                done(scenario === "failed" ? "failed" : "completed");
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
