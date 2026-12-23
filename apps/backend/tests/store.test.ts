import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtemp, mkdir, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepo, snapshot, diff } from "../src/services/history/history";
import { appendStep, readSteps, writeCheckpoint, planUndo, type StepLine } from "../src/services/memory/store";
import { continuable, parseCommand, type Task } from "commons/types";
import { originAllowed } from "../src/middleware/origin";

let dir: string;
beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "store-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const task = (n: number, status: Task["status"] = "done"): Task => ({
    n,
    agent: "claude",
    prompt: "p",
    messageId: "m",
    status,
    todos: [],
    startedAt: "2026-01-01T00:00:00Z",
});
const step = (n: number, path: string, before: string, after: string): StepLine => ({
    n,
    at: "2026-01-01T00:00:00Z",
    name: "Edit",
    kind: "edit",
    ok: true,
    files: [{ path, added: 1, removed: 0 }],
    before,
    after,
});

test("skips a half-written last line", async () => {
    const t = task(1);
    await appendStep(dir, t, step(1, "a.txt", "s0", "s1"));
    await appendStep(dir, t, step(2, "a.txt", "s1", "s2"));
    await appendFile(join(dir, "claude/001.jsonl"), '{"n":3,"na');
    expect((await readSteps(dir, t)).map((s) => s.n)).toEqual([1, 2]);
    // steps appended after the partial line must not be joined to it and lost
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    await appendStep(dir, t, step(3, "a.txt", "s2", "s3"));
    await appendStep(dir, t, step(4, "a.txt", "s3", "s4"));
    expect((await readSteps(dir, t)).map((s) => s.n)).toEqual([1, 2, 3, 4]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
});

test("checkpoint shows a failed command that also changed a file", async () => {
    const t = task(1);
    await appendStep(dir, t, { ...step(1, "a.txt", "s0", "s1"), name: "Bash", kind: "command", command: "bun test", ok: false, exitCode: 1 });
    await writeCheckpoint(dir, t);
    expect(await Bun.file(join(dir, "claude/001.md")).text()).toContain("`bun test`   exit 1, +1 -0");
});

test("undo restores each file to just before we first touched it", () => {
    const tasks = [task(1), task(2)];
    const steps = new Map([
        [1, [step(1, "a.txt", "s0", "s1"), step(2, "b.txt", "s1", "s2")]],
        [2, [step(1, "a.txt", "s3", "s4")]],
    ]);
    expect(planUndo(tasks, steps, { n: 1, step: 2 })).toEqual({
        items: [
            { path: "b.txt", from: "s1", last: "s2", changes: [{ before: "s1", after: "s2" }] },
            { path: "a.txt", from: "s3", last: "s4", changes: [{ before: "s3", after: "s4" }] },
        ],
        tasks: [
            { n: 1, status: "interrupted", undoneFrom: 2 },
            { n: 2, status: "undone", undoneFrom: 1 },
        ],
    });
    // a step past an earlier undoneFrom must not bring undone steps back
    const earlier = [{ ...task(1, "interrupted"), undoneFrom: 2 }];
    expect(planUndo(earlier, steps, { n: 1, step: 3 }).tasks).toEqual([{ n: 1, status: "interrupted", undoneFrom: 2 }]);
});

test("a file the user edited after us differs from `last`", async () => {
    const project = join(dir, "project");
    await mkdir(project);
    const repo = await openRepo(join(dir, "h.git"), project, "s1");
    await Bun.write(join(project, "a.txt"), "one");
    const before = await snapshot(repo);
    await Bun.write(join(project, "a.txt"), "two"); // our step
    const after = await snapshot(repo);
    const item = planUndo([task(1)], new Map([[1, [step(1, "a.txt", before, after)]]]), { n: 1 }).items[0]!;
    expect(await diff(repo, item.last, await snapshot(repo))).toEqual([]);
    await Bun.write(join(project, "a.txt"), "three"); // the user
    const changed = await diff(repo, item.last, await snapshot(repo));
    expect(changed.map((f) => f.path)).toContain("a.txt");
});

test("continuable is the latest interrupted task nobody continues", () => {
    const t = (n: number, status: Task["status"], continues?: number): Task => ({ ...task(n, status), continues });
    expect(continuable([t(1, "done")])).toBeUndefined();
    expect(continuable([t(1, "interrupted")])?.n).toBe(1);
    expect(continuable([t(1, "interrupted"), t(2, "interrupted", 1)])?.n).toBe(2);
    expect(continuable([t(1, "interrupted"), t(2, "done", 1)])).toBeUndefined();
    expect(continuable([t(1, "interrupted"), t(2, "undone", 1)])?.n).toBe(1); // the continuation was undone
});

test("parseCommand matches only our commands", () => {
    expect(parseCommand("/code-review auth only")).toEqual({ name: "code-review", arg: "auth only" });
    expect(parseCommand("  /undo ")).toEqual({ name: "undo", arg: "" });
    expect(parseCommand("/plan a\nb")).toEqual({ name: "plan", arg: "a\nb" });
    expect(parseCommand("/planning")).toBeNull();
    expect(parseCommand("/init")).toBeNull();
    expect(parseCommand("say /stop")).toBeNull();
});

test("originAllowed accepts only whole app origins", () => {
    const ok = (o?: string, env?: string) => originAllowed(o, env ?? "");
    expect(ok("http://localhost:3000")).toBe(true);
    expect(ok("http://127.0.0.1:3000")).toBe(true);
    expect(ok(undefined)).toBe(false);
    expect(ok("http://localhost:3000.evil.com")).toBe(false);
    expect(ok("https://localhost:3000")).toBe(false);
    expect(ok("http://localhost:3001")).toBe(false);
    expect(ok("null")).toBe(false);
    // APP_ORIGINS replaces the defaults
    expect(ok("http://app.test", "http://app.test, http://b.test")).toBe(true);
    expect(ok("http://localhost:3000", "http://app.test")).toBe(false);
});
