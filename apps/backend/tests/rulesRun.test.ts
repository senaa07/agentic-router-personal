import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, Task } from "commons/types";
import type { AgentAdapter, RunContext } from "../src/adapters/index";
import { runCost } from "../src/adapters/claude";
import { replyText } from "../src/adapters/reply";
import { contextFor, threadCost } from "../src/services/runs/context";
import { verifyRules } from "../src/services/runs/rulesRun";
import { ensureRules, rulesFile } from "../src/services/memory/rules";
import type { TaskRun } from "../src/services/runs/tasks";

let dir: string;
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "rulesrun-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const session = () => join(dir, "session");
const reply = (): Message => ({ id: "r", role: "assistant", payload: { type: "result", message: "the answer" } });
const adapter = (onRun: (n: number) => Promise<void>) => {
    const calls: RunContext[] = [];
    return {
        calls,
        adapter: { id: "codex", name: "Codex", readOnlyPaths: () => [], async run(ctx: RunContext) {
            calls.push(ctx);
            if (!["acceptEdits", "plan"].includes(ctx.mode)) return { type: "error", message: "mode not supported" }; // as codex.ts does
            await onRun(calls.length);
            return { type: "result", message: "follow-up text" };
        } } as unknown as AgentAdapter,
    };
};
const taskRun = (n: number) => ({ n, dirs: { session: session(), memory: join(dir, "memory"), history: "" }, onStep: async () => {} }) as unknown as TaskRun;
const answer = (n: number) => Bun.write(rulesFile(session()), `# Session rules\nChecked up to task ${n}\n\n## Rules\n- Never push to main.\n\n## Preferences\n\n## Explanations\n`);

test("forgets once: one follow-up and stamped; forgets twice: missed, and named in the next context", async () => {
    const before = await ensureRules(session(), 0);
    const opts = { agent: "codex" as const, prompt: "Never push.", cwd: dir, thread: "t1", before, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false, costBefore: 0, onTotal: () => {} };
    const once = adapter(async () => void (await answer(1)));
    const r = reply();
    await verifyRules(once.adapter, taskRun(1), r, opts, new AbortController().signal);
    expect(once.calls).toHaveLength(1);
    expect(once.calls[0]).toMatchObject({ resume: "t1", integrations: [], skills: [], mode: "acceptEdits", notesOnly: true });
    expect(once.calls[0]!.memoryDir).toBeUndefined();
    expect(r.payload.message).toBe("the answer");
    expect(await Bun.file(rulesFile(session())).text()).toMatch(/- Never push to main\. _\(\d{4}-\d\d-\d\d \d\d:\d\d, codex, task 1\)_/);
    expect(await Bun.file(join(session(), "session.rules.log.md")).text()).toContain("| 1 | reminded | +1 | ~0 | -0 |");

    const twice = adapter(async () => {});
    await verifyRules(twice.adapter, taskRun(2), reply(), { ...opts, before: await Bun.file(rulesFile(session())).text() }, new AbortController().signal);
    expect(twice.calls).toHaveLength(1);
    expect(await Bun.file(join(session(), "session.rules.log.md")).text()).toContain("| 2 | missed |");
    const tasks = [1, 2].map((n) => ({ n, agent: "claude", status: "done", prompt: "p", messageId: "m", todos: [], startedAt: "2026-01-01T00:00:00Z" }) as Task);
    const context = await contextFor({ tasks, conversation: [], threads: { claude: "t1" } }, "claude", taskRun(3).dirs, join(dir, "memory"), undefined, false, await Bun.file(rulesFile(session())).text());
    expect(context).toContain("messages of task 2 haven't been checked");
});

test("a follow-up that empties the file keeps the first check's log rows and promotions", async () => {
    const start = `# Session rules\nChecked up to task 0\n\n## Rules\n- A.\n\n## Preferences\n\n## Explanations\n`;
    await Bun.write(rulesFile(session()), start);
    await Bun.write(join(session(), "session.rules.copy.md"), start);
    const opts = { agent: "codex" as const, prompt: "Never push.", cwd: dir, thread: "t1", before: start, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false, costBefore: 0, onTotal: () => {} };
    await Bun.write(rulesFile(session()), `# Session rules\nChecked up to task 0\n\n## Rules\n- [project] N\n\n## Preferences\n\n## Explanations\n`);
    const fake = adapter(async () => void (await Bun.write(rulesFile(session()), "")));
    await verifyRules(fake.adapter, taskRun(1), reply(), opts, new AbortController().signal);
    const log = await Bun.file(join(session(), "session.rules.log.md")).text();
    expect(log).toContain("was: A.");
    expect(await Bun.file(join(dir, "memory", "rules.md")).text()).toContain("- N _(");
});

test("an entry the first check cut stays in the log when the follow-up succeeds", async () => {
    const before = await ensureRules(session(), 0);
    const long = "x".repeat(2100) + " THE END";
    await Bun.write(rulesFile(session()), before.replace("## Rules\n", `## Rules\n- ${long}\n`));
    const fake = adapter(async () => void (await answer(1)));
    await verifyRules(fake.adapter, taskRun(1), reply(), { agent: "codex", prompt: "Never push.", cwd: dir, thread: "t1", before, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false, costBefore: 0, onTotal: () => {} }, new AbortController().signal);
    const log = await Bun.file(join(session(), "session.rules.log.md")).text();
    expect(log).toContain("THE END");
    expect(log).toContain("| reminded |");
});

test("an answer stays the reply when only notes were updated after it", () => {
    const notes = ["/r/memory/shop-1", "/r/session/shop-2"];
    const a = replyText(notes);
    (a.text("4."), a.tool("/private/r/session/shop-2/rules/session.rules.md"), a.tool("", "TodoWrite"), a.tool("cat /r/memory/shop-1/rules.md"), a.text("Done. No new rules."));
    expect(a.value()).toBe("4.\n\nDone. No new rules.");
    const b = replyText(notes);
    (b.text("Let me look."), b.tool("/p/price.js"), b.text("It adds prices."), b.tool("/p/price.js"));
    expect(b.value()).toBe("It adds prices."); // real work starts a new reply, and the last text counts
});

test("cost: a resumed thread's total is cut to this run, the follow-up gets what is left of the budget", async () => {
    expect([runCost(0.0505, 0.046), runCost(0.03, 0.05), runCost(0.01)].map((n) => +n.toFixed(4))).toEqual([0.0045, 0.03, 0.01]);
    const task = { n: 1, agent: "claude", messageId: "u1" };
    const conversation = [
        { id: "u1", role: "user", payload: { message: "a" } },
        { id: "r1", role: "assistant", payload: { type: "result", message: "b", usage: { costUsd: 0.04 } } },
    ] as unknown as Message[];
    const old = { tasks: [task], conversation, threads: { claude: "t" } };
    expect(threadCost(old, "claude")).toBe(0.04); // before totals were stored: the last reply's cost was the total
    expect(threadCost(old, "codex")).toBe(0);
    expect(threadCost({ ...old, threads: {} }, "claude")).toBe(0);
    expect(threadCost({ ...old, costTotals: { claude: 0.07 } }, "claude")).toBe(0.07);
    expect(threadCost({ ...old, costTotals: { claude: 0 } }, "claude")).toBe(0); // a new thread, stopped before it had a total

    const before = await ensureRules(session(), 0);
    const totals: number[] = [];
    const opts = { agent: "codex" as const, prompt: "Never push.", cwd: dir, thread: "t1", before, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false, costBefore: 0.05, onTotal: (n: number) => void totals.push(n) };
    const spent = (cost: number): Message => ({ id: "r", role: "assistant", payload: { type: "result", message: "x", usage: { costUsd: cost } as never } });
    const none = adapter(async () => {});
    await verifyRules(none.adapter, taskRun(1), spent(0.02), { ...opts, maxBudgetUsd: 0.02 }, new AbortController().signal);
    expect(none.calls).toHaveLength(0); // nothing left: no follow-up
    await verifyRules(none.adapter, taskRun(2), spent(0.02), { ...opts, maxBudgetUsd: 0.05 }, new AbortController().signal);
    expect(none.calls[0]!.costBefore).toBe(0.05);
    expect(none.calls[0]!.limits.maxBudgetUsd).toBeCloseTo(0.03, 6);
});
