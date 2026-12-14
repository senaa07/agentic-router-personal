import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewTarget, runServer, toSdkItem, type ServerOptions } from "../src/adapters/codexServer";

const FAKE = join(import.meta.dir, "fixtures/fakeCodex.ts");
let dir: string;
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "codexsrv-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

// Runs the fake server; returns what happened and what the server was sent
async function run(scenario: string, command: ServerOptions["command"], extra: Partial<ServerOptions> = {}) {
    const items: any[] = [];
    const warnings: string[] = [];
    const threads: string[] = [];
    const log = join(dir, "log");
    const outcome = await runServer({
        bin: FAKE,
        env: { ...(process.env as Record<string, string>), FAKE_SCENARIO: scenario, FAKE_LOG: log, FAKE_PIDFILE: join(dir, "pid") },
        flags: [],
        cwd: dir,
        thread: "t1",
        sandbox: "read-only",
        config: {},
        command,
        signal: new AbortController().signal,
        onThread: (id) => threads.push(id),
        onItem: (item, phase) => void items.push([phase, item]),
        onWarning: (w) => warnings.push(w),
        ...extra,
    });
    const sent = (await Bun.file(log).text().catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return { outcome, items, sent, warnings, threads };
}
const review = { name: "code-review", args: "", route: "command" as const };

test("review: its items arrive in the SDK's shapes, the proof is both review items, requests are refused", async () => {
    const r = await run("request", review);
    expect(r.outcome).toEqual({ kind: "done", proof: "exitedReviewMode" });
    expect(r.items.map(([phase, i]) => `${phase}:${i.type}`)).toEqual(["started:command_execution", "completed:command_execution", "completed:agent_message"]);
    expect(r.items[1][1]).toMatchObject({ command: "git diff", aggregated_output: "diff", exit_code: 0, status: "completed" });
    expect(r.items[2][1].text).toBe("Found 1 problem in a.ts");
    expect(r.sent.find((m) => m.method === "review/start").params.target).toEqual({ type: "uncommittedChanges" });
    expect(r.sent.find((m) => m.method === "thread/resume").params).toMatchObject({ threadId: "t1", sandbox: "read-only", approvalPolicy: "never" });
    expect(r.sent.find((m) => m.id === 99).error).toBeDefined(); // the server's request was refused
    expect(r.sent.some((m) => String(m.method).startsWith("account/"))).toBe(false);
});

test("review without its closing item is done but has no proof", async () => {
    expect(await run("noexit", review).then((r) => r.outcome)).toEqual({ kind: "done", proof: undefined });
});

test("a thread that doesn't exist yet is started and reported", async () => {
    const r = await run("", review, { thread: undefined });
    expect(r.threads).toEqual(["t1"]);
    expect(r.sent.some((m) => m.method === "thread/start")).toBe(true);
});

test("review targets", () => {
    expect(reviewTarget("")).toEqual({ type: "uncommittedChanges" });
    expect(reviewTarget("base main")).toEqual({ type: "baseBranch", branch: "main" });
    expect(reviewTarget("commit abc123")).toMatchObject({ type: "commit", sha: "abc123" });
    expect(reviewTarget("only the auth code")).toEqual({ type: "custom", instructions: "only the auth code" });
});

test("plan mode sends the task as typed; the plan item is the proof and the reply", async () => {
    const r = await run("", { name: "plan", args: "add a median", route: "mode" });
    expect(r.outcome).toEqual({ kind: "done", proof: "plan item" });
    const turn = r.sent.find((m) => m.method === "turn/start").params;
    expect(turn.collaborationMode).toMatchObject({ mode: "plan", settings: { model: "fake-model" } });
    expect(turn.input[0].text).toBe("add a median");
    expect(r.items[0][1]).toMatchObject({ type: "agent_message", text: "1. do it" });
});

test("compact: the compaction item is the proof", async () => {
    expect((await run("", { name: "compact", args: "", route: "command" })).outcome).toEqual({ kind: "done", proof: "contextCompaction" });
});

test("a skill is sent as a skill input; an unknown one is unsupported", async () => {
    const ok = await run("", { name: "my-skill", args: "now", route: "command" });
    expect(ok.outcome).toEqual({ kind: "done", proof: "accepted" });
    expect(ok.sent.find((m) => m.method === "turn/start").params.input).toEqual([{ type: "skill", name: "my-skill", path: "/x/SKILL.md" }, { type: "text", text: "now", text_elements: [] }]);
    expect((await run("", { name: "other", args: "", route: "command" })).outcome.kind).toBe("unsupported");
});

test("a missing method or a server that doesn't start: unsupported", async () => {
    expect((await run("missing", review)).outcome).toMatchObject({ kind: "unsupported" });
    expect((await run("nostart", review)).outcome).toMatchObject({ kind: "unsupported" });
});

test("a crash mid-run, an invalid line and a failed turn end with a result", async () => {
    expect((await run("crash", review)).outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("ended before") });
    expect((await run("garbage", review)).outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("isn't JSON") });
    expect((await run("failed", { name: "plan", args: "x", route: "mode" })).outcome).toEqual({ kind: "failed", message: "the model failed" });
});

test("Stop ends the server and what it started", async () => {
    const stop = new AbortController();
    const pending = run("hang", review, { signal: stop.signal });
    const pidFile = join(dir, "pid");
    for (let i = 0; i < 100 && !(await Bun.file(pidFile).exists()); i++) await Bun.sleep(50);
    const child = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(child, 0)).not.toThrow(); // running
    stop.abort();
    expect((await pending).outcome).toEqual({ kind: "stopped" });
    await Bun.sleep(100);
    expect(() => process.kill(child, 0)).toThrow(); // gone
});

test("toSdkItem leaves out what the adapter has no use for", () => {
    expect(toSdkItem({ id: "a", type: "reasoning" })).toBeUndefined();
    expect(toSdkItem({ id: "a", type: "fileChange", status: "completed", changes: [{ path: "a.ts", kind: { type: "update", move_path: null } }] })).toMatchObject({ type: "file_change", changes: [{ path: "a.ts", kind: "update" }] });
});
