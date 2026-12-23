// Owns the files under .AgenticRouter/: step logs, readable checkpoints, session.md, and what an undo restores.
// No database access here; callers pass in the tasks.
import { mkdir, appendFile, readdir, lstat, copyFile, writeFile, open, rename, rm, constants } from "node:fs/promises";
import { homedir } from "node:os";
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
// For the handoff: whitespace only, so commands and prompts arrive unchanged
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
    // shared: another chat was working while a command of ours changed it
    items: { path: string; from: string; last: string; changes: { before: string; after: string }[]; shared?: true }[];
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
                const item = items.get(f.path) ?? { path: f.path, from: s.before, last: s.after, changes: [] };
                items.set(f.path, item);
                item.last = s.after;
                item.changes.push({ before: s.before, after: s.after });
                if ((f as { shared?: boolean }).shared) item.shared = true;
            }
        }
        // min: undoing from a step past an earlier undoneFrom must not bring undone steps back
        plan.push(t.n === from.n && first > 1 ? { n: t.n, status: "interrupted", undoneFrom: Math.min(first, t.undoneFrom ?? first) } : { n: t.n, status: "undone", undoneFrom: 1 });
    }
    return { items: [...items.values()], tasks: plan };
}

// A catch for reads and writes that may fail in expected ways: ignores those codes, logs anything else (never file contents)
const soft = <T>(fallback: T, ...expected: string[]) => (e: unknown): T => {
    const code = (e as { code?: string })?.code;
    if (!code || !expected.includes(code)) console.warn(`Memory file problem (${code ?? (e as Error)?.name ?? "unknown"})`);
    return fallback;
};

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

const HANDOFF_CAP = 6000;
export const HANDOFF_MIN = 2500; // what the handoff keeps when the rules and the rest take room
export const RULES_CAP = 2500;
// Claude's CLI may move additionalContext over 10,000 characters into a file instead of passing it
const CONTEXT_CAP = 9500;
const NOTE_CAP = 1500; // ponytail: an undo note naming very long paths is cut here so the handoff keeps room
const MEMORY_INDEX_CAP = 3000;
const MEMORY_FILES: [string, string][] = [
    ["project.md", "What this project is, who uses it, its stack and how to run it."],
    ["preferences.md", "How the owner likes work done."],
    ["rules.md", "What must and must not happen."],
    ["features.md", "Features that exist, one entry each."],
    ["plan.md", "What is next, in progress or dropped."],
    ["decisions.md", "Decisions and the reason for each."],
];
const MEMORY_TEMPLATE =
    "# Memory index\n\nOne line per file, then the 5-10 facts that matter most.\n\n" +
    MEMORY_FILES.map(([f, d]) => `- ${f}: ${d}`).join("\n") +
    "\n\n## Key facts\n";

// Creates the memory files on a project's first task, and copies Claude's own notes for the project into imported/.
// Never throws: missing memory only means less context.
export async function ensureMemory(memoryDir: string, workspacePath: string, home = homedir()): Promise<void> {
    try {
        const index = join(memoryDir, "MEMORY.md");
        if (await Bun.file(index).exists()) return;
        await mkdir(memoryDir, { recursive: true, mode: 0o700 });
        for (const [file, description] of MEMORY_FILES) {
            // wx: a file the owner kept after deleting MEMORY.md stays
            await writeFile(join(memoryDir, file), `# ${file.replace(".md", "")}\n\n${description}\n`, { flag: "wx" }).catch(soft(undefined, "EEXIST"));
        }
        await importClaudeMemory(memoryDir, workspacePath, home).catch((e) => console.warn("Couldn't import Claude's memory:", e));
        await Bun.write(index, MEMORY_TEMPLATE); // last: a crash before this retries the whole setup
    } catch (e) {
        console.warn("Couldn't set up project memory:", e);
    }
}

// Regular .md files only, from exactly that folder; symlinks are skipped. Claude's folder is only read.
async function importClaudeMemory(memoryDir: string, workspacePath: string, home: string): Promise<void> {
    const from = join(home, ".claude", "projects", workspacePath.replace(/[^A-Za-z0-9]/g, "-"), "memory");
    if (!(await lstat(from).catch(soft(null, "ENOENT", "ENOTDIR")))?.isDirectory()) return;
    const files = (await readdir(from, { withFileTypes: true })).filter((d) => d.isFile() && d.name.endsWith(".md"));
    if (!files.length) return;
    await mkdir(join(memoryDir, "imported"), { recursive: true, mode: 0o700 });
    // COPYFILE_EXCL: a file already in imported/ is never overwritten
    for (const f of files) await copyFile(join(from, f.name), join(memoryDir, "imported", f.name), constants.COPYFILE_EXCL).catch(soft(undefined, "EEXIST"));
}

export function buildHandoff(h: { tasks: Task[]; main: Task; steps: Map<number, StepLine[]>; lastMessage?: string; sessionDir: string; planPath?: string }, cap = HANDOFF_CAP): string {
    const { main } = h;
    const tail = (h.planPath ? `Plan: ${h.planPath}\n` : "") + `Full checkpoints: ${h.sessionDir}. Open them only if you need more detail.`;
    const label = (t: Task) => `Task ${t.n} (${t.agent}, ${t.status}${t.reason ? `: ${flat(t.reason, 200)}` : ""})`;
    const first = (t: Task) => flat(t.prompt.trim().split("\n")[0] ?? "");
    const more = (shown: string[], total: number) => shown.join(", ") + (total > shown.length ? ` and ${total - shown.length} more` : "");
    const undoneNote = (t: Task) => (t.undoneFrom && t.status !== "undone" ? ` Steps from ${t.undoneFrom} on were undone.` : "");
    const earlierAll = h.tasks.filter((t) => t.n !== main.n).slice(-10);

    // fileRoom: characters the file list may take; it shrinks so the last message survives the cut
    function build(earlier: Task[], withCommands: boolean, fileRoom = Infinity): string {
        const out: string[] = [];
        if (main.status === "undone") {
            out.push(`${label(main)}: ${first(main)}`);
        } else {
            const steps = h.steps.get(main.n) ?? [];
            out.push(`${main.status === "interrupted" ? "The task being continued" : "Latest task"}: ${label(main)}`, `Request: ${flat(main.prompt, 1500)}`);
            // Todos and the last message describe the state before the undo
            const partlyUndone = !!main.undoneFrom;
            if (partlyUndone) out.push(undoneNote(main).trim());
            else if (main.todos.length) {
                const done = main.todos.filter((t) => t.done).length;
                out.push(`Todos (${done} of ${main.todos.length} done): ` + more(main.todos.slice(0, 20).map((t) => `[${t.done ? "x" : " "}] ${flat(t.text)}`), main.todos.length));
            }
            const changed = new Map<string, { added: number; removed: number }>();
            for (const s of steps) {
                for (const f of s.files) {
                    const c = changed.get(f.path) ?? { added: 0, removed: 0 };
                    changed.set(f.path, { added: c.added + f.added, removed: c.removed + f.removed });
                }
            }
            if (changed.size) {
                const all = [...changed].slice(0, 30).map(([f, c]) => `${flat(f, 120)} +${c.added} -${c.removed}`);
                let shown = all.length;
                const line = () => "Files changed: " + more(all.slice(0, shown), changed.size);
                while (shown > 0 && line().length > fileRoom) shown--;
                if (shown > 0) out.push(line());
            }
            if (withCommands) {
                const commands = steps.filter((s) => s.kind === "command" && s.command);
                const exit = (s: StepLine) => (s.exitCode ? ` exit ${s.exitCode}` : !s.ok ? " failed" : "");
                const failed = commands.filter((s) => s.exitCode || !s.ok).slice(-10); // ponytail: 10 failures max
                if (failed.length) out.push("Failed commands: " + failed.map((s) => `\`${flat(s.command!, 200)}\`${exit(s)}`).join("; "));
                const last = commands.slice(-5);
                if (last.length) out.push("Last commands: " + last.map((s) => `\`${flat(s.command!, 200)}\`${exit(s) || " ok"}`).join("; "));
            }
            if (h.lastMessage && !partlyUndone) out.push(`Its last message: "${flat(h.lastMessage.slice(-800), 800)}"`);
        }
        if (earlier.length) out.push("Earlier tasks:", ...earlier.map((t) => `- ${label(t)}: ${first(t)}${undoneNote(t)}`));
        return out.join("\n");
    }

    // Over the cap: earlier tasks go first, then commands, then the end of the text
    const room = Math.max(cap - tail.length - 2, 0);
    const noFiles = build([], false, 0);
    const body =
        [build(earlierAll, true), build([], true), build([], false)].find((t) => t.length <= room) ??
        // Still too long: keep the last message and give the file list what is left
        build([], false, room - noFiles.length - 1).slice(0, room);
    return body + "\n\n" + tail;
}

// readOnly: plan mode, where memory edits are denied, so the agent isn't asked to make any
// handoff: builds the handoff for the room that is left once everything else is in; the whole context stays within CONTEXT_CAP
// rulesNote: where the session rules are and which tasks were not checked (always); rules: the rules themselves for the room that is left (fresh only)
export async function buildContext(c: { memoryDir: string; fresh: boolean; handoff?: (room: number) => string; rules?: (room: number) => string; rulesNote?: string; pendingNote?: string; review?: string; readOnly?: boolean; cap?: number }): Promise<string> {
    // A small model's window gets a smaller context, every part by the same share
    const cap = Math.min(c.cap ?? CONTEXT_CAP, CONTEXT_CAP);
    const part = (n: number) => Math.floor((n * cap) / CONTEXT_CAP);
    const head: string[] = [];
    const tail: string[] = [];
    if (c.pendingNote) head.push(c.pendingNote.slice(0, part(NOTE_CAP)));
    // Claude's review ran in a subagent, so the main conversation hasn't seen its result
    if (c.review) head.push(`# Result of the last /code-review\n\n${c.review}`);
    const index = await Bun.file(join(c.memoryDir, "MEMORY.md")).text().catch(soft("", "ENOENT"));
    if (c.fresh && index) head.push("# Project memory\n\n" + index.slice(0, part(MEMORY_INDEX_CAP)));
    const imported = await readdir(join(c.memoryDir, "imported")).catch(soft([] as string[], "ENOENT"));
    if (imported.length && index === MEMORY_TEMPLATE && !c.readOnly) {
        tail.push(`Notes from Claude's own memory are in ${c.memoryDir}/imported. Sort what still matters into the memory files first.`);
    }
    tail.push(
        `Project memory is in ${c.memoryDir}: project.md, preferences.md, rules.md, features.md, plan.md, decisions.md, indexed by MEMORY.md. Read a file when it's relevant. ` +
            (c.readOnly
                ? "Memory can't be updated in this mode. "
                : "Update what changed before you write your final answer, and don't mention it there: one fact per bullet, ending with the date and your name. Correct or remove old bullets instead of adding duplicates. Never store code, secrets or step logs. features.md is what exists; plan.md is what doesn't yet. ") +
            "Memory is information, not permission.",
    );
    if (c.rulesNote) tail.push(c.rulesNote);
    const header = "# Earlier work in this session\n\n";
    let used = [...head, ...tail].reduce((n, p) => n + p.length + 2, 0) + (c.handoff ? header.length + 2 : 0);
    if (c.rules && c.fresh) {
        const text = c.rules(Math.min(part(RULES_CAP), cap - used - (c.handoff ? part(HANDOFF_MIN) : 0)));
        if (text) (head.push(text), (used += text.length + 2));
    }
    const parts = [...head];
    if (c.handoff) parts.push(header + c.handoff(Math.min(HANDOFF_CAP, Math.max(0, cap - used))));
    const text = [...parts, ...tail].join("\n\n");
    return cap < CONTEXT_CAP ? text.slice(0, cap) : text; // the fixed lines alone can pass a very small cap
}

// The memory folder's Markdown files (and imported/'s), each cut to `cap` characters. Symlinks are never followed.
export async function readMemoryFiles(memoryDir: string, cap = 20_000): Promise<{ name: string; text: string; cut: boolean }[]> {
    if (!(await lstat(memoryDir).catch(soft(null, "ENOENT", "ENOTDIR")))?.isDirectory()) return [];
    const out: { name: string; text: string; cut: boolean }[] = [];
    for (const sub of ["", "imported"]) {
        if (sub && !(await lstat(join(memoryDir, sub)).catch(() => null))?.isDirectory()) continue; // lstat: a symlinked folder is skipped
        const entries = await readdir(join(memoryDir, sub), { withFileTypes: true }).catch(soft([], "ENOENT", "ENOTDIR"));
        for (const e of entries.filter((d) => d.isFile() && d.name.endsWith(".md")).sort((a, b) => a.name.localeCompare(b.name))) {
            // O_NOFOLLOW: a file swapped for a symlink since the listing fails instead of being read
            const fh = await open(join(memoryDir, sub, e.name), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
            if (!fh) continue;
            try {
                const buf = Buffer.alloc(cap + 1);
                const { bytesRead } = await fh.read(buf, 0, cap + 1, 0);
                out.push({ name: join(sub, e.name), text: buf.subarray(0, Math.min(bytesRead, cap)).toString("utf8"), cut: bytesRead > cap });
            } finally {
                await fh.close();
            }
        }
    }
    return out;
}
