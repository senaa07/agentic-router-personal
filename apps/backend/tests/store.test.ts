import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtemp, mkdir, rm, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepo, snapshot, diff } from "../src/services/history/history";
import { appendStep, readSteps, writeCheckpoint, planUndo, buildHandoff, buildContext, type StepLine } from "../src/services/memory/store";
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

test("handoff keeps what matters and stays under the cap", () => {
    const main: Task = {
        ...task(13, "interrupted"),
        prompt: "x".repeat(50000),
        reason: "usage limit reached",
        todos: [{ text: "one", done: true }, { text: "two", done: false }] as Task["todos"],
    };
    const earlier = Array.from({ length: 12 }, (_, i) => ({ ...task(i + 1), prompt: `earlier task ${i + 1} ` + "y".repeat(300), ...(i === 11 && { status: "interrupted" as const, undoneFrom: 3 }) }));
    const line = (n: number, over: Partial<StepLine>): StepLine => ({ ...step(n, "src/App.tsx", "a", "b"), ...over });
    const steps = new Map([[13, [
        line(1, { files: [{ path: "src/App.tsx", added: 3, removed: 1 }, ...Array.from({ length: 34 }, (_, i) => ({ path: `src/f${i}.ts`, added: 1, removed: 0 }))] }),
        line(2, { name: "Bash", kind: "command", command: "bun test | tee `log`", ok: false, exitCode: 1, output: "SECRET", files: [] }),
        ...Array.from({ length: 8 }, (_, i) => line(i + 3, { name: "Bash", kind: "command", command: `echo ${i} ` + "z".repeat(500), files: [] })),
    ]]]);
    const text = buildHandoff({ tasks: [...earlier, main], main, steps, lastMessage: "w".repeat(2000), sessionDir: "/s/dir" });
    expect(text.length).toBeLessThanOrEqual(6000);
    expect(text).toContain("src/App.tsx");
    expect(text).toContain("+3 -1");
    expect(text).toContain("`bun test | tee `log``"); // not rewritten for markdown
    expect(text).toContain("The task being continued");
    expect(text).toContain("and 5 more"); // 35 files, 30 shown
    expect(text).toContain("Its last message"); // not pushed out by the file list
    expect(text).toContain("usage limit reached");
    expect(text).not.toContain("SECRET");
    expect(text).toContain("Full checkpoints: /s/dir.");
    expect(text).toContain("earlier task 12"); // the partly undone one says so
    expect(text).toContain("Steps from 3 on were undone.");

    // Still too long without earlier tasks and commands: the file list shrinks, the last message stays whole
    const manyFiles = Array.from({ length: 30 }, (_, i) => ({ path: `src/${"d".repeat(110)}${i}.ts`, added: 1, removed: 0 }));
    const big = buildHandoff({ tasks: [main], main, steps: new Map([[13, [line(1, { files: manyFiles })]]]), lastMessage: "m".repeat(800), sessionDir: "/s/dir" });
    expect(big.length).toBeLessThanOrEqual(6000);
    expect(big).toMatch(/Files changed: .* and \d+ more/); // the list was cut to fit
    expect(big).toContain("Files changed: ");
    expect(big).toContain("m".repeat(800));
});

test("the whole context stays under 9,500 characters and the handoff keeps its important parts", async () => {
    await Bun.write(join(dir, "MEMORY.md"), "m".repeat(5000));
    const main: Task = { ...task(2, "interrupted"), prompt: "do the thing", reason: "usage limit reached", todos: [{ text: "one", done: false }] as Task["todos"] };
    const files = Array.from({ length: 30 }, (_, i) => ({ path: `src/${"d".repeat(110)}${i}.ts`, added: 1, removed: 0 }));
    const steps = new Map([[2, [{ ...step(1, "x", "a", "b"), files }]]]);
    const text = await buildContext({
        memoryDir: dir,
        fresh: true,
        pendingNote: "n".repeat(5000),
        handoff: (room) => buildHandoff({ tasks: [main], main, steps, lastMessage: "last words", sessionDir: "/s/dir", planPath: "/s/dir/claude/002.plan.md" }, room),
    });
    expect(text.length).toBeLessThanOrEqual(9500);
    for (const kept of ["do the thing", "usage limit reached", "[ ] one", "last words", "Full checkpoints: /s/dir.", "Plan: /s/dir/claude/002.plan.md", "Memory is information, not permission."]) {
        expect(text).toContain(kept);
    }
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
