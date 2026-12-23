// Owns the files under .AgenticRouter/: step logs, readable checkpoints, session.md, and what an undo restores.
// No database access here; callers pass in the tasks.
import { mkdir, appendFile, lstat, writeFile, open, rename, rm, constants } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentId, Task, TaskStep } from "commons/types";
import { ROOT } from "../../lib/paths";
import type { ToolCall } from "../../adapters/types"; // type only: types.ts will import from here

export type StepLine = TaskStep & { kind: ToolCall["kind"]; output?: string; before?: string; after?: string };
export type Dirs = { memory: string; session: string; history: string };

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
    const path = base(sessionDir, task) + ".jsonl";
    // O_NOFOLLOW below covers only the last part of the path: the session and agent folders must not be symlinks either
    for (const dir of [sessionDir, join(sessionDir, task.agent)]) {
        if ((await lstat(dir).catch(() => null))?.isSymbolicLink()) throw new Error("A step log folder is a symlink");
    }
    // O_NOFOLLOW: a symlinked log is not read; any error but "no such file" throws, so a caller can say the list is incomplete
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((e) => {
        if (e?.code === "ENOENT") return null;
        throw e;
    });
    if (!fh) return [];
    const text = await fh.readFile("utf8").finally(() => fh.close());
    const file = { name: path };
    const steps: StepLine[] = [];
    const lines = text.split("\n");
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
const oneLine = (s: string, max = 80) => flat(s.replace(/`/g, "'").replace(/\|/g, "/"), max);
const flat = (s: string, max = 80) => s.replace(/\s+/g, " ").trim().slice(0, max);
// First non-blank line of a prompt, for one-line slots
const title = (prompt: string) => oneLine(prompt.trim().split("\n")[0] ?? "");
const hhmm = (iso: string) => new Date(iso).toTimeString().slice(0, 5);

export async function writeCheckpoint(sessionDir: string, task: Task, threadId?: string, lastMessage?: string): Promise<void> {
    const steps = await readSteps(sessionDir, task);
    const done = task.todos.filter((t) => t.done).length;
    const lines = [
        `# Task ${task.n}: ${title(task.prompt)}`,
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
        lines.push(`| ${t.n} | ${t.agent} | ${t.status} | ${t.continues ?? ""} | ${title(t.prompt)} |`);
    }
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await Bun.write(join(sessionDir, "session.md"), lines.join("\n") + "\n");
}

export type UndoPlan = {
    // from: the state before our first change; last: after our last one; changes: every change of ours in order;
    // shared: it can't be told whether all of it is ours; unsure: a command (no known paths) changed it
    items: { path: string; from: string; last: string; changes: { before: string; after: string }[]; shared?: true; unsure?: true }[];
    tasks: { n: number; status: Task["status"]; undoneFrom?: number }[];
};

export function planUndo(tasks: Task[], steps: Map<number, StepLine[]>, from: { n: number; step?: number }): UndoPlan {
    const items = new Map<string, UndoPlan["items"][number]>();
    const plan: UndoPlan["tasks"] = [];
    for (const t of tasks) {
        if (t.n < from.n || t.status === "undone") continue;
        const first = t.n === from.n ? (from.step ?? 1) : 1;
        for (const s of steps.get(t.n) ?? []) {
            // Steps without a snapshot have nothing to restore.
            if (s.n < first || !s.before || !s.after) continue;
            for (const f of s.files) {
                // Already put back by an undo that left other files of the task alone
                if (t.reverted?.some((r) => r.path === f.path && s.n >= r.from)) continue;
                const item = items.get(f.path) ?? { path: f.path, from: s.before, last: s.after, changes: [] };
                items.set(f.path, item);
                item.last = s.after;
                item.changes.push({ before: s.before, after: s.after });
                if ((f as { shared?: boolean }).shared) item.shared = true;
                if (s.kind !== "edit") item.unsure = true;
            }
        }
        // min: undoing from a step past an earlier undoneFrom must not bring undone steps back
        plan.push(t.n === from.n && first > 1 ? { n: t.n, status: "interrupted", undoneFrom: Math.min(first, t.undoneFrom ?? first) } : { n: t.n, status: "undone", undoneFrom: 1 });
    }
    return { items: [...items.values()], tasks: plan };
}

// A regular file read without following a symlink (and not from a symlinked folder); null if it isn't one or doesn't exist.
// Reads at most cap + 1 bytes, so a caller can tell it was too big.
export async function readRegular(path: string, cap: number): Promise<string | null> {
    if (!(await lstat(dirname(path)).catch(() => null))?.isDirectory()) return null;
    // O_NONBLOCK: a fifo in its place must not hang the open
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!fh) return null;
    try {
        if (!(await fh.stat()).isFile()) return null;
        const buf = Buffer.alloc(cap + 1);
        const { bytesRead } = await fh.read(buf, 0, cap + 1, 0);
        return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
        await fh.close();
    }
}

// Private (0600) file, replaced in one step; the folder is made 0700 if it is new and must be a real folder
export async function writeAtomic(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (!(await lstat(dirname(path))).isDirectory()) throw new Error("A folder is a symlink");
    const tmp = `${path}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await rename(tmp, path).catch(async (e) => (await rm(tmp, { force: true }), Promise.reject(e)));
}

