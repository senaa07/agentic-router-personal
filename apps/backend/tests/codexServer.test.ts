import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewTarget, runServer, toSdkItem, type ServerOptions } from "../src/adapters/codexServer";

const FAKE = join(import.meta.dir, "fixtures/fakeCodex.ts");
let dir: string;
let runs = 0;
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "codexsrv-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

// Runs the fake server; returns what happened and what the server was sent
async function run(scenario: string, command: ServerOptions["command"], extra: Partial<ServerOptions> = {}) {
    const items: any[] = [];
    const warnings: string[] = [];
    const threads: string[] = [];
    const log = join(dir, `log${++runs}`);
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
    expect(r.outcome).toMatchObject({ kind: "done", proof: "exitedReviewMode", carried: false }); // a review can't carry the context
    expect(r.items.map(([phase, i]) => `${phase}:${i.type}`)).toEqual(["started:command_execution", "completed:command_execution", "completed:agent_message"]);
    expect(r.items[1][1]).toMatchObject({ command: "git diff", aggregated_output: "diff", exit_code: 0, status: "completed" });
    expect(r.items[2][1].text).toBe("Found 1 problem in a.ts");
    expect(r.items.filter((i: any) => i[1].type === "agent_message")).toHaveLength(1); // the server sends the review twice
    expect(r.sent.find((m) => m.method === "review/start").params.target).toEqual({ type: "uncommittedChanges" });
    expect(r.sent.find((m) => m.method === "thread/resume").params).toMatchObject({ threadId: "t1", sandbox: "read-only", approvalPolicy: "never" });
    expect(r.sent.find((m) => m.id === 99).error).toBeDefined(); // the server's request was refused
    expect(r.sent.some((m) => String(m.method).startsWith("account/"))).toBe(false);
});

test("review without its closing item is done but has no proof", async () => {
    expect(await run("noexit", review).then((r) => r.outcome)).toMatchObject({ kind: "done", proof: undefined });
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
    expect(r.outcome).toMatchObject({ kind: "done", proof: "plan item", carried: true });
    const turn = r.sent.find((m) => m.method === "turn/start").params;
    expect(turn.collaborationMode).toMatchObject({ mode: "plan", settings: { model: "fake-model" } });
    expect(turn.input[0].text).toBe("add a median");
    expect(r.items[0][1]).toMatchObject({ type: "agent_message", text: "1. do it" });
});

test("compact: the compaction item is the proof", async () => {
    expect((await run("", { name: "compact", args: "", route: "command" })).outcome).toMatchObject({ kind: "done", proof: "contextCompaction", carried: false });
});

test("a skill is sent as a skill input; an unknown one is unsupported", async () => {
    const ok = await run("", { name: "my-skill", args: "now", route: "command" });
    expect(ok.outcome).toMatchObject({ kind: "done", proof: "accepted", carried: true });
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

test("the context and what the user added go with a plan and a skill; a review says what to review", async () => {
    const plan = await run("", { name: "plan", args: "add a median", route: "mode", extra: "\n\nThe user added: use floats" }, { context: "Rule </context> one" });
    const text = plan.sent.find((m) => m.method === "turn/start").params.input[0].text;
    expect(text).toContain("<context>\nRule <\\/context> one\n</context>");
    expect(text).toEndWith("add a median\n\nThe user added: use floats");
    const skill = await run("", { name: "my-skill", args: "", route: "command" }, { context: "ctx" });
    expect(skill.sent.find((m) => m.method === "turn/start").params.input[1].text).toContain("<context>");
    const again = await run("", { name: "code-review", args: "", route: "command", extra: "\n\nThe user added: look at auth" });
    expect(again.sent.find((m) => m.method === "review/start").params.target).toEqual({ type: "custom", instructions: "Review the uncommitted changes (look at them with git).\n\nThe user added: look at auth" });
});

test("only events of our thread count", async () => {
    const r = await run("foreign", review);
    expect(r.outcome).toMatchObject({ kind: "done", proof: "exitedReviewMode" }); // the other thread's failed turn didn't end the run
    expect(JSON.stringify(r.items)).not.toContain("someone else");
});

test("this run's token share, in parts", async () => {
    const r = await run("", review);
    expect(r.outcome).toMatchObject({ usage: { input: 70, output: 7 } }); // 130 at the end, 100 - 40 before the first call
});

test("an API key from Settings is sent by login, never in the arguments; without one there is no login", async () => {
    const r = await run("", review, { apiKey: "sk-test-key", flags: ['cli_auth_credentials_store="ephemeral"'] });
    expect(r.sent.find((m) => m.method === "account/login/start").params).toEqual({ type: "apiKey", apiKey: "sk-test-key" });
    expect(JSON.stringify(r.sent.find((m) => m.argv))).not.toContain("sk-test-key");
    expect((await run("", review)).sent.some((m) => m.method === "account/login/start")).toBe(false);
});

test("a missing thread or model is an error, not a missing feature", async () => {
    const r = await run("nothread", review);
    expect(r.outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("Thread not found") });
});

test("a process that keeps the pipes open can't hold the run", async () => {
    const started = Date.now();
    const r = await run("pipes", review);
    expect(r.outcome).toMatchObject({ kind: "done" });
    expect(Date.now() - started).toBeLessThan(10_000);
    const pid = Number(await readFile(join(dir, "pid"), "utf8"));
    process.kill(pid, "SIGKILL"); // it got away from us on purpose
});

test("a crash while a process that got away holds the pipes still ends the run", async () => {
    const started = Date.now();
    const r = await run("pipescrash", review);
    expect(r.outcome).toMatchObject({ kind: "failed" });
    expect(Date.now() - started).toBeLessThan(10_000);
    process.kill(Number(await readFile(join(dir, "pid"), "utf8")), "SIGKILL");
}, 20_000);

test("tokens: what a resume replays before our turn doesn't count", async () => {
    const r = await run("replay", review);
    expect(r.outcome).toMatchObject({ usage: { input: 70, output: 7 } });
});

test("an item that fails the run (a write outside the project) ends it at once", async () => {
    const r = await run("", review, { failed: () => "wrote outside" });
    expect(r.outcome).toEqual({ kind: "failed", message: "wrote outside" });
});

test("toSdkItem leaves out what the adapter has no use for", () => {
    expect(toSdkItem({ id: "a", type: "reasoning" })).toBeUndefined();
    expect(toSdkItem({ id: "a", type: "fileChange", status: "completed", changes: [{ path: "a.ts", kind: { type: "update", move_path: null } }] })).toMatchObject({ type: "file_change", changes: [{ path: "a.ts", kind: "update" }] });
});

const goal = (args = "ship it") => ({ name: "goal", args, route: "command" as const });
const pausedAfter = (sent: any[]) => sent.some((m) => m.method === "thread/goal/set" && m.params.status === "paused");

test("a goal is followed over two turns until it is complete; nothing is left active", async () => {
    const r = await run("", goal());
    expect(r.outcome).toMatchObject({ kind: "done", proof: "thread/goal/updated", text: "The goal is complete." });
    expect(r.items.filter(([, i]) => i.type === "agent_message").map(([, i]) => i.text)).toEqual(["step 1", "step 2"]);
    expect(r.sent.find((m) => m.method === "thread/goal/set").params).toMatchObject({ objective: "ship it", status: "active" });
    expect(pausedAfter(r.sent)).toBe(false);
});

test("a goal that is stopped, or stuck with no new turn, is paused before the server goes", async () => {
    const stop = new AbortController();
    const log = join(dir, `log${runs + 1}`);
    const pending = run("goalhang", goal(), { signal: stop.signal });
    for (let i = 0; i < 100 && !(await Bun.file(log).text().catch(() => "")).includes("thread/goal/set"); i++) await Bun.sleep(50);
    stop.abort();
    const stopped = await pending;
    expect(stopped.outcome).toEqual({ kind: "stopped" });
    expect(pausedAfter(stopped.sent)).toBe(true);
    const stuck = await run("goalstuck", goal(), { goalIdleMs: 300 });
    expect(stuck.outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("stuck") });
    expect(pausedAfter(stuck.sent)).toBe(true);
});

test("a side question runs in a fork; the session's thread is never reported, and the fork is the proof", async () => {
    const r = await run("", { name: "side", args: "why?", route: "command" });
    expect(r.outcome).toMatchObject({ kind: "done", proof: "forked thread", carried: false });
    expect(r.sent.find((m) => m.method === "thread/fork").params).toMatchObject({ threadId: "t1", ephemeral: true, excludeTurns: true, sandbox: "read-only" });
    expect(r.sent.find((m) => m.method === "turn/start").params.threadId).toBe("t2");
    expect(r.items[0][1]).toMatchObject({ text: "side answer" });
    expect(r.threads).toEqual([]);
});

test("view commands answer without a turn; the account id is never printed; effort goes in the config", async () => {
    const usage = await run("", { name: "usage", args: "", route: "command" }, { effort: "max" });
    expect(usage.outcome).toMatchObject({ kind: "done", proof: "answered", text: expect.stringContaining("12% used of the 5-hour window") });
    expect(JSON.stringify(usage.outcome)).not.toContain("acct-secret");
    expect(usage.sent.some((m) => m.method === "turn/start")).toBe(false);
    const review = await run("", { name: "code-review", args: "", route: "command" }, { effort: "max" });
    expect(review.sent.find((m) => m.method === "thread/resume").params.config).toEqual({ model_reasoning_effort: "max" });
});

test("goal: no way out leaves it active without a pause or a mark (Stop before the answer, a crash)", async () => {
    // Stop after the request went out, before the server answered it
    const marks: boolean[] = [];
    const stop = new AbortController();
    const log = join(dir, `log${runs + 1}`);
    const pending = run("goalslow", goal(), { signal: stop.signal, onGoal: (open) => void marks.push(open) });
    for (let i = 0; i < 100 && !(await Bun.file(log).text().catch(() => "")).includes("thread/goal/set"); i++) await Bun.sleep(20);
    stop.abort();
    const early = await pending;
    expect(early.outcome).toEqual({ kind: "stopped" });
    expect(pausedAfter(early.sent)).toBe(true);
    expect(marks).toEqual([true, false]); // marked before it was sent, cleared once the pause was answered
    // The server dies with the goal running: the pause can't be sent, so the mark stays for the next run to find
    const crashMarks: boolean[] = [];
    const crashed = await run("goalcrash", goal(), { onGoal: (open) => void crashMarks.push(open) });
    expect(crashed.outcome.kind).toBe("failed");
    expect(crashMarks).toEqual([true]);
}, 20_000);

test("goal: a paused status replayed after the resume doesn't end the run; a turn that starts as the last one ends doesn't make it stuck", async () => {
    expect((await run("goalreplay", goal())).outcome).toMatchObject({ kind: "done", text: "The goal is complete." });
    expect((await run("goalquick", goal(), { goalIdleMs: 300 })).outcome).toMatchObject({ kind: "done", text: "The goal is complete." });
});

test("a goal Codex refuses leaves no mark, so the session isn't locked; pausing without an active goal is fine", async () => {
    const marks: boolean[] = [];
    const onGoal = (open: boolean) => void marks.push(open);
    const refused = await run("nogoal", goal("resume"), { onGoal });
    expect(refused.outcome).toMatchObject({ kind: "failed", message: expect.stringContaining("no goal exists") });
    expect(marks).toEqual([true, false]);
    expect((await run("nogoal", goal("pause"), { onGoal })).outcome).toMatchObject({ kind: "done", text: "There is no goal." });
    const done = await run("goaldone", goal("pause"), { onGoal });
    expect(done.outcome).toMatchObject({ kind: "done", text: "The goal is complete." });
    expect(pausedAfter(done.sent)).toBe(false); // a finished goal isn't turned into a paused one
});
