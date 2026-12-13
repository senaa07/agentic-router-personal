// Owns the files under .AgenticRouter/: step logs, readable checkpoints, session.md, and what an undo restores.
// No database access here; callers pass in the tasks.
import { mkdir, appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentId, Task, TaskStep } from "commons/types";
import type { ToolCall } from "./adapters/types"; // type only: types.ts will import from here

export type StepLine = TaskStep & { kind: ToolCall["kind"]; output?: string; before?: string; after?: string };
export type Dirs = { memory: string; session: string; history: string };

export const ROOT = join(import.meta.dir, "../../.AgenticRouter");
const OUTPUT_CAP = 4000;

export function dirsFor(workspace: { id: string; name: string }, sessionId: string, root = ROOT): Dirs {
    const name = workspace.name.replace(/[^A-Za-z0-9._-]/g, "-");
    return {
        memory: join(root, "memory", `${name}-${workspace.id}`),
        session: join(root, "session", `${name}-${sessionId}`),
        history: join(root, "history", `${name}-${workspace.id}.git`),
    };
}

const base = (sessionDir: string, task: Task) => join(sessionDir, task.agent, String(task.n).padStart(3, "0"));

export async function appendStep(sessionDir: string, task: Task, step: StepLine): Promise<void> {
    await mkdir(join(sessionDir, task.agent), { recursive: true, mode: 0o700 });
    const line = step.output && step.output.length > OUTPUT_CAP ? { ...step, output: step.output.slice(0, OUTPUT_CAP) } : step;
    await appendFile(base(sessionDir, task) + ".jsonl", "\n" + JSON.stringify(line) + "\n");
}

export async function readSteps(sessionDir: string, task: Task): Promise<StepLine[]> {
    const file = Bun.file(base(sessionDir, task) + ".jsonl");
    if (!(await file.exists())) return [];
    const steps: StepLine[] = [];
    const lines = (await file.text()).split("\n");
    let warned = false;
    lines.forEach((line, i) => {
        if (!line) return;
        try {
            steps.push(JSON.parse(line));
        } catch {
            // A half-written last line is a crash leftover; anywhere else it means lost data. Don't print the line: it can hold secrets.
            if (!warned && lines.slice(i + 1).some(Boolean)) console.warn(`Skipped an unreadable line in ${file.name}`);
            warned = true;
        }
    });
    return task.undoneFrom ? steps.filter((s) => s.n < task.undoneFrom!) : steps;
}

// Text for a one-line slot: no newlines, and no backticks or pipes to break a code span or table.
const oneLine = (s: string, max = 80) => s.replace(/\s+/g, " ").replace(/`/g, "'").replace(/\|/g, "/").trim().slice(0, max);
const hhmm = (iso: string) => new Date(iso).toTimeString().slice(0, 5);

export async function writeCheckpoint(sessionDir: string, task: Task, threadId?: string, lastMessage?: string): Promise<void> {
    const steps = await readSteps(sessionDir, task);
    const done = task.todos.filter((t) => t.done).length;
    const lines = [
        `# Task ${task.n}: ${oneLine(task.prompt.split("\n")[0] ?? "")}`,
        `Status: ${task.status}${task.reason ? ` (${oneLine(task.reason, 200)})` : ""}   Provider: ${task.agent}${threadId ? `   Thread: ${oneLine(threadId, 100)}` : ""}${task.continues ? `   Continues: ${task.continues}` : ""}`,
        `Started ${hhmm(task.startedAt)}${task.endedAt ? `, ended ${hhmm(task.endedAt)}` : ""}${task.todos.length ? `   Progress: ${done} of ${task.todos.length} todos` : ""}`,
        "",
    ];
    if (task.todos.length) lines.push("Todos: " + task.todos.map((t) => `[${t.done ? "x" : " "}] ${oneLine(t.text)}`).join("  "));
    for (const s of steps) {
        const target = s.command ? `\`${oneLine(s.command)}\`` : s.file ? oneLine(s.file, 120) : "";
        const added = s.files.reduce((n, f) => n + f.added, 0);
        const removed = s.files.reduce((n, f) => n + f.removed, 0);
        const result = [
            s.exitCode ? `exit ${s.exitCode}` : !s.ok ? "failed" : "",
            s.files.length ? `+${added} -${removed}` : s.before ? "no file changes" : "",
        ].filter(Boolean).join(", ");
        lines.push(`${s.n}. ${hhmm(s.at)} ${oneLine(s.name, 40)} ${target}`.trimEnd() + (result ? `   ${result}` : ""));
    }
    if (lastMessage) lines.push(`Last message: "${oneLine(lastMessage, 300)}"`);
    await mkdir(join(sessionDir, task.agent), { recursive: true, mode: 0o700 });
    await Bun.write(base(sessionDir, task) + ".md", lines.join("\n") + "\n");
}

export async function writeSessionFile(sessionDir: string, tasks: Task[], threads: Partial<Record<AgentId, string>>): Promise<void> {
    const lines = ["# Session", "", "Threads:"];
    for (const [agent, id] of Object.entries(threads)) lines.push(`- ${agent}: ${oneLine(id ?? "", 100)}`);
    lines.push("", "| Task | Provider | Status | Continues | Prompt |", "| --- | --- | --- | --- | --- |");
    for (const t of tasks) {
        lines.push(`| ${t.n} | ${t.agent} | ${t.status} | ${t.continues ?? ""} | ${oneLine(t.prompt.split("\n")[0] ?? "")} |`);
    }
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await Bun.write(join(sessionDir, "session.md"), lines.join("\n") + "\n");
}

export type UndoPlan = {
    items: { path: string; from: string; last: string }[]; // from: state to restore; last: after our last change
    tasks: { n: number; status: Task["status"]; undoneFrom?: number }[];
};

export function planUndo(tasks: Task[], steps: Map<number, StepLine[]>, from: { n: number; step?: number }): UndoPlan {
    const items = new Map<string, { path: string; from: string; last: string }>();
    const plan: UndoPlan["tasks"] = [];
    for (const t of tasks) {
        if (t.n < from.n || t.status === "undone") continue;
        const first = t.n === from.n ? (from.step ?? 1) : 1;
        for (const s of steps.get(t.n) ?? []) {
            // Steps without a snapshot have nothing to restore.
            if (s.n < first || !s.before || !s.after) continue;
            for (const f of s.files) {
                const item = items.get(f.path);
                if (item) item.last = s.after;
                else items.set(f.path, { path: f.path, from: s.before, last: s.after });
            }
        }
        // min: undoing from a step past an earlier undoneFrom must not bring undone steps back
        plan.push(t.n === from.n && first > 1 ? { n: t.n, status: "interrupted", undoneFrom: Math.min(first, t.undoneFrom ?? first) } : { n: t.n, status: "undone", undoneFrom: 1 });
    }
    return { items: [...items.values()], tasks: plan };
}
