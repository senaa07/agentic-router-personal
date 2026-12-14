import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, Task } from "commons/types";
import type { AgentAdapter, RunContext } from "../src/adapters/index";
import { contextFor } from "../src/services/runs/context";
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
    const opts = { agent: "codex" as const, cwd: dir, thread: "t1", before, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false };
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
    const opts = { agent: "codex" as const, cwd: dir, thread: "t1", before: start, memoryDir: join(dir, "memory"), notesDir: join(session(), "rules"), readOnly: false };
    await Bun.write(rulesFile(session()), `# Session rules\nChecked up to task 0\n\n## Rules\n- [project] N\n\n## Preferences\n\n## Explanations\n`);
    const fake = adapter(async () => void (await Bun.write(rulesFile(session()), "")));
    await verifyRules(fake.adapter, taskRun(1), reply(), opts, new AbortController().signal);
    const log = await Bun.file(join(session(), "session.rules.log.md")).text();
    expect(log).toContain("was: A.");
    expect(await Bun.file(join(dir, "memory", "rules.md")).text()).toContain("- N _(");
});
