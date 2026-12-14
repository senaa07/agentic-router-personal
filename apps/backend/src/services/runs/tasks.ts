// One user message = one task. Keeps the task in MongoDB and its checkpoints on disk in step.
// Every database write is targeted ("tasks.n": n with $), since runs, renames and tool changes overlap.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionModel, WorkspaceModel } from "db/client";
import type { AgentId, Task, TaskStep, Todo } from "commons/types";
import { realPath, type RunResult, type Step } from "../../adapters/index";
import { CURSOR_FILE, diff, ignoredRemovals, openRepo, restore, snapshot } from "../history/history";
import { appendStep, dirsFor, ensureMemory, planUndo, readSteps, writeCheckpoint, writeSessionFile, type Dirs, type StepLine } from "../memory/store";
import { ROOT } from "../../lib/paths";

export type StoredTask = Task & { base: string }; // base: snapshot before step 1, never sent to the browser

export type TaskRun = {
    n: number;
    dirs: Dirs;
    onStep(step: Step): Promise<void>;
    onTodos(todos: Todo[]): void;
    changed(): Promise<string[]>; // files that differ now from before the task started
    finish(result: RunResult, lastMessage: string): Promise<void>;
};

const SNAPSHOT_KINDS = new Set<Step["kind"]>(["edit", "command", "mcp", "other"]);
const firstLine = (s: string) => s.split("\n")[0] ?? "";

// A damaged document (e.g. threads: null) counts as empty
const plainObject = (v: unknown): Partial<Record<AgentId, string>> =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Partial<Record<AgentId, string>>) : {};

export const clientTasks = (tasks: StoredTask[]): Task[] => tasks.map(({ base, ...t }) => t);

// Updates one task in place; matches nothing (no error) if the session was deleted meanwhile
function setTask(sessionId: string, n: number, fields: Partial<StoredTask>) {
    const $set = Object.fromEntries(Object.entries(fields).map(([k, v]) => [`tasks.$.${k}`, v]));
    return SessionModel.updateOne({ _id: sessionId, "tasks.n": n }, { $set });
}

export async function startTask(opts: {
    sessionId: string;
    workspace: { id: string; name: string; path: string };
    agent: AgentId;
    prompt: string;
    messageId: string;
    continues?: number;
    command?: Task["command"];
    warn: (message: string) => void;
}): Promise<TaskRun> {
    const { sessionId, agent } = opts;
    const dirs = dirsFor(opts.workspace, sessionId);
    // openRepo makes folders with the default mode, so make them private first
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    // Old code that commits the project would otherwise pick up logs and snapshots; wx keeps a .gitignore the owner changed
    await writeFile(join(ROOT, ".gitignore"), "*\n", { flag: "wx" }).catch((e) => e?.code === "EEXIST" || console.warn("Couldn't write .AgenticRouter/.gitignore:", e?.code));
    await mkdir(dirs.history, { recursive: true, mode: 0o700 });
    await mkdir(dirs.memory, { recursive: true, mode: 0o700 });
    await ensureMemory(dirs.memory, await realPath(opts.workspace.path)); // never throws; Claude names its folders by the real path
    // The same canonical root the agent runs in
    const repo = await openRepo(dirs.history, await realPath(opts.workspace.path), sessionId);
    const base = await snapshot(repo); // throws: without a base there's nothing to undo to

    const session = await SessionModel.findById(sessionId).select("tasks threads pendingPaths");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const existing = session.tasks as StoredTask[];
    const n = existing.reduce((max, t) => Math.max(max, t.n), 0) + 1;
    const task: StoredTask = {
        n,
        agent,
        prompt: opts.prompt,
        messageId: opts.messageId,
        ...(opts.continues && { continues: opts.continues }),
        ...(opts.command && { command: opts.command }),
        status: "running",
        todos: [],
        startedAt: new Date().toISOString(),
        base,
    };
    // Files first: if they can't be written the task never reaches the database
    const threads = plainObject(session.threads);
    const thread = threads[agent];
    await writeCheckpoint(dirs.session, task, thread);
    await writeSessionFile(dirs.session, [...existing, task], threads);
    const pushed = await SessionModel.updateOne(
        { _id: sessionId, "tasks.n": { $ne: n } },
        { $push: { tasks: task }, $unset: { redo: "" } },
    );
    if (pushed.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");

    // Paths of an undo's note this run hasn't touched yet; undo can't run meanwhile, so nothing is added
    const pending = new Set<string>([...(session.pendingPaths?.rolledBack ?? []), ...(session.pendingPaths?.restored ?? [])]);
    let prev = base;
    let stepN = 0;
    let warned = false;
    let chain: Promise<unknown> = Promise.resolve(); // steps run one at a time, in order
    let todoChain: Promise<unknown> = Promise.resolve(); // so the last todo list wins in the database

    const warnOnce = (e: unknown) => {
        console.error("Checkpoint failed:", e);
        if (warned) return;
        warned = true;
        const reason = firstLine(e instanceof Error ? e.message : String(e));
        opts.warn(`Couldn't save a checkpoint: ${reason}. This task's later changes may not be undoable.`);
    };

    // onlyIfChanged: the step is recorded only if it changed files (the unfinished step of an interrupted task)
    async function doStep(step: Step, onlyIfChanged = false) {
        const line = { ...step, n: stepN + 1, at: new Date().toISOString(), files: [] as { path: string; added: number; removed: number }[] } as Parameters<typeof appendStep>[2];
        if (SNAPSHOT_KINDS.has(step.kind)) {
            try {
                const after = await snapshot(repo);
                line.files = await diff(repo, prev, after);
                line.before = prev;
                line.after = after;
                prev = after;
            } catch (e) {
                warnOnce(e);
                if (onlyIfChanged) return;
            }
        }
        if (onlyIfChanged && !line.files.length) return;
        stepN++;
        try {
            await appendStep(dirs.session, task, line);
            await writeCheckpoint(dirs.session, task, thread);
        } catch (e) {
            warnOnce(e);
        }
        // Only a step that changes a path the note names costs a write
        const touched = line.files.map((f) => f.path).filter((p) => pending.has(p));
        if (touched.length) {
            touched.forEach((p) => pending.delete(p));
            await dropPending(sessionId, touched).catch((e) => console.error("Couldn't update the undo note:", e));
        }
    }

    return {
        n,
        dirs,
        onStep(step) {
            const turn = chain.then(() => doStep(step)).catch((e) => warnOnce(e)); // never throws
            chain = turn;
            return turn as Promise<void>;
        },
        async changed() {
            return (await diff(repo, base, await snapshot(repo))).map((f) => f.path);
        },
        onTodos(todos) {
            task.todos = todos;
            // Saved as they change, so a crash keeps them
            todoChain = todoChain.then(() => setTask(sessionId, n, { todos })).catch((e) => console.error("Couldn't save todos:", e));
        },
        async finish(result, lastMessage) {
            await chain;
            await todoChain;
            // Stop or an error can cut a command off after it changed files; record those so they can be undone and handed over
            if (result.type !== "result") {
                await doStep({ name: "Unfinished step", kind: "other", ok: true }, true).catch((e) => console.error("Couldn't record the unfinished step:", e));
            }
            task.status = result.type === "result" ? "done" : "interrupted";
            if (result.type === "stopped") task.reason = "stopped by you";
            else if (result.type === "error") task.reason = firstLine(result.message).slice(0, 200);
            task.endedAt = new Date().toISOString();
            await setTask(sessionId, n, {
                status: task.status,
                todos: task.todos,
                endedAt: task.endedAt,
                ...(task.reason && { reason: task.reason }),
            });
            const now = await SessionModel.findById(sessionId).select("tasks threads");
            if (!now) return; // deleted mid-run: nothing to write about
            const current = plainObject(now.threads);
            await writeCheckpoint(dirs.session, task, current[agent], lastMessage.slice(-800));
            await writeSessionFile(dirs.session, now.tasks as StoredTask[], current);
        },
    };
}

// Marks tasks still "running" from before this process started as interrupted. Returns how many.
export async function recoverTasks(startedBefore: Date): Promise<number> {
    const sessions = await SessionModel.find({ "tasks.status": "running" });
    let count = 0;
    for (const session of sessions) {
        const id = String(session._id);
        try {
            const workspace = await WorkspaceModel.findById(session.workspace);
            const threads = plainObject(session.threads);
            const tasks = [...(session.tasks as StoredTask[])];
            const recovered: StoredTask[] = [];
            // ponytail: no "Unfinished step" here, unlike finish(): by the restart the user may have edited files, so a diff would blame the agent for their changes
            for (const [i, t] of tasks.entries()) {
                if (t.status !== "running" || new Date(t.startedAt) >= startedBefore) continue;
                const reason = "AgenticRouter restarted";
                const endedAt = new Date().toISOString();
                // The status test in the filter keeps a task another process already finished
                const r = await SessionModel.updateOne(
                    { _id: id, tasks: { $elemMatch: { n: t.n, status: "running" } } },
                    {
                        $set: { "tasks.$.status": "interrupted", "tasks.$.reason": reason, "tasks.$.endedAt": endedAt },
                        $push: {
                            conversation: {
                                id: crypto.randomUUID(),
                                role: "assistant",
                                payload: {
                                    type: "error",
                                    message: "AgenticRouter restarted while this task was running. Its finished steps are saved.",
                                    tools: [],
                                },
                            },
                        },
                    },
                );
                if (r.modifiedCount === 0) continue;
                count++;
                tasks[i] = { ...t, status: "interrupted", reason, endedAt };
                recovered.push(tasks[i]!);
            }
            if (!workspace || !recovered.length) continue;
            const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, id);
            try {
                for (const t of recovered) await writeCheckpoint(dirs.session, t, threads[t.agent]);
                await writeSessionFile(dirs.session, tasks, threads);
            } catch (e) {
                console.error(`Couldn't rewrite checkpoint files after restart (session ${id}):`, e);
            }
        } catch (e) {
            console.error(`Couldn't recover tasks of session ${id}:`, e);
        }
    }
    return count;
}

export async function sessionState(sessionId: string): Promise<{ id: string; agent: AgentId; tasks: Task[]; canRedo: boolean }> {
    const session = await SessionModel.findById(sessionId).select("agent tasks redo");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    return { id: sessionId, agent: session.agent as AgentId, tasks: clientTasks(session.tasks as StoredTask[]), canRedo: !!session.redo };
}

// --- Undo and redo ---
// Callers (api/undo.ts) hold the project's lock, so no session of it is running and openRepo may clear a stale index lock.

type TaskPatch = { n: number; status: Task["status"]; undoneFrom?: number | null }; // null = no undoneFrom

export const listPaths = (paths: string[], max: number) =>
    paths.slice(0, max).join(", ") + (paths.length > max ? `, and ${paths.length - max} more` : "");

async function load(sessionId: string) {
    const session = await SessionModel.findById(sessionId).select("workspace tasks threads redo pendingPaths");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const workspace = await WorkspaceModel.findById(session.workspace);
    if (!workspace) throw new Error("This session's workspace no longer exists.");
    const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, sessionId);
    return { session, tasks: session.tasks as StoredTask[], dirs, path: workspace.path };
}

const openFor = async (sessionId: string, dirs: Dirs, path: string) => openRepo(dirs.history, await realPath(path), sessionId);

// One atomic write for every task in the plan, plus whatever else the caller sets
async function patchTasks(sessionId: string, patches: TaskPatch[], update: { $set?: Record<string, unknown>; $unset?: Record<string, ""> }) {
    const $set: Record<string, unknown> = { ...update.$set };
    const $unset: Record<string, ""> = { ...update.$unset };
    patches.forEach((p, i) => {
        $set[`tasks.$[t${i}].status`] = p.status;
        if (p.undoneFrom) $set[`tasks.$[t${i}].undoneFrom`] = p.undoneFrom;
        else $unset[`tasks.$[t${i}].undoneFrom`] = "";
    });
    const r = await SessionModel.updateOne(
        { _id: sessionId },
        { $set, ...(Object.keys($unset).length && { $unset }) },
        { arrayFilters: patches.map((p, i) => ({ [`t${i}.n`]: p.n })) },
    );
    if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
}

// The files are derived from the database; a failure here only leaves them stale
async function rewriteFiles(sessionId: string, ns: number[]) {
    try {
        const { session, tasks, dirs } = await load(sessionId);
        const threads = plainObject(session.threads);
        for (const t of tasks.filter((t) => ns.includes(t.n))) await writeCheckpoint(dirs.session, t, threads[t.agent]);
        await writeSessionFile(dirs.session, tasks, threads);
    } catch (e) {
        console.error(`Couldn't rewrite checkpoint files after undo or redo (session ${sessionId}):`, e);
    }
}

async function plan(tasks: StoredTask[], dirs: Dirs, from: { n: number; step?: number }) {
    const steps = new Map<number, StepLine[]>();
    for (const t of tasks) steps.set(t.n, await readSteps(dirs.session, t));
    const p = planUndo(tasks, steps, from);
    p.items = p.items.filter((i) => i.path !== CURSOR_FILE);
    if (!p.items.length) throw new Error("There are no file changes to undo.");
    return p;
}

export async function listSteps(sessionId: string, n: number): Promise<TaskStep[]> {
    const { tasks, dirs } = await load(sessionId);
    const task = tasks.find((t) => t.n === n);
    if (!task) throw new Error("Task not found.");
    // Without the snapshot ids and command output
    return (await readSteps(dirs.session, task)).map(({ output, before, after, kind, ...s }) => s);
}

// The latest task that isn't undone and recorded a file change: what a typed /undo means
export async function latestChangedTask(sessionId: string): Promise<number> {
    const { tasks, dirs } = await load(sessionId);
    for (const t of [...tasks].reverse()) {
        if (t.status !== "undone" && (await readSteps(dirs.session, t)).some((s) => s.before && s.after && s.files.length)) return t.n;
    }
    throw new Error("There are no file changes to undo.");
}

export async function previewUndo(sessionId: string, from: { n: number; step?: number }): Promise<{ path: string; changedSince: boolean }[]> {
    const { tasks, dirs, path } = await load(sessionId);
    const planned = await plan(tasks, dirs, from);
    const repo = await openFor(sessionId, dirs, path);
    const hidden = await ignoredRemovals(repo, planned.items); // undo would leave these alone
    const items = planned.items.filter((i) => !hidden.has(i.path));
    if (!items.length) throw new Error("There are no file changes to undo.");
    const now = await snapshot(repo, items.map((i) => i.path));
    // One diff per distinct "last" state; the paths that differ from what we left there were changed since
    const changed = new Map<string, Set<string>>();
    for (const { last } of items) {
        if (!changed.has(last)) changed.set(last, new Set((await diff(repo, last, now)).map((f) => f.path)));
    }
    return items.map((i) => ({ path: i.path, changedSince: changed.get(i.last)!.has(i.path) }));
}

type Pending = { rolledBack?: string[]; restored?: string[] };

const noteText = (p: Required<Pending>) =>
    [
        p.rolledBack.length && `The user rolled back these files to an earlier state: ${listPaths(p.rolledBack, 30)}. Re-read them before editing.`,
        p.restored.length && `The user restored these files: ${listPaths(p.restored, 30)}. Re-read them before editing.`,
    ].filter(Boolean).join(" ");

// A later step changed these files, so the note no longer needs to name them. The update only applies if the note is still
// the one we read; a concurrent change makes us read again. ponytail: gives up after 3 tries and leaves the longer note.
async function dropPending(sessionId: string, paths: string[]) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const s = await SessionModel.findById(sessionId).select("pendingPaths pendingNote");
        const cur = (s?.pendingPaths ?? {}) as Pending;
        if (!s?.pendingNote) return;
        const next: Required<Pending> = { rolledBack: (cur.rolledBack ?? []).filter((p) => !paths.includes(p)), restored: (cur.restored ?? []).filter((p) => !paths.includes(p)) };
        if (next.rolledBack.length === (cur.rolledBack ?? []).length && next.restored.length === (cur.restored ?? []).length) return;
        const note = noteText(next);
        const update = note ? { $set: { pendingPaths: next, pendingNote: note, noteSeenBy: [] } } : { $unset: { pendingPaths: "", pendingNote: "", noteSeenBy: "" } };
        if ((await SessionModel.updateOne({ _id: sessionId, pendingNote: s.pendingNote }, update)).matchedCount) return;
    }
}

// One note for everything rolled back or restored since the last run; a path counts for its latest action only.
// Fields: session.pendingPaths ({ rolledBack, restored }) is the source, session.pendingNote the text built from it.
function mergePending(current: unknown, kind: keyof Pending, done: string[]): { $set: Record<string, unknown>; $unset: Record<string, ""> } {
    const cur = (current && typeof current === "object" ? current : {}) as Pending;
    const other = kind === "rolledBack" ? "restored" : "rolledBack";
    const next: Required<Pending> = { rolledBack: [], restored: [] };
    next[kind] = [...new Set([...(cur[kind] ?? []), ...done])];
    next[other] = (cur[other] ?? []).filter((p) => !done.includes(p));
    const note = noteText(next);
    // A changed note is news to every provider again
    return note ? { $set: { pendingPaths: next, pendingNote: note, noteSeenBy: [] }, $unset: {} } : { $set: {}, $unset: { pendingPaths: "", pendingNote: "", noteSeenBy: "" } };
}

// targets: what each undo restored a path to, to tell its own result from a later edit.
// pending: the undo didn't finish; merged: it was retried or extended from a pending one. `after` can't be trusted then.
type Redo = { snapshot?: string; after?: string; pending?: boolean; merged?: boolean; paths?: string[]; targets?: { path: string; from: string }[]; tasks?: TaskPatch[] };
const validRedo = (r: Redo | undefined): r is Required<Pick<Redo, "snapshot" | "paths" | "tasks">> & Redo =>
    !!r?.snapshot && Array.isArray(r.paths) && Array.isArray(r.tasks);

// Returns the paths left alone because something we never recorded is in the way.
// Order: snapshot, save redo as pending, restore files, then tasks, note, redo.after and "not pending" in one write.
// A failure at any point leaves redo saved (it puts every file back) and the tasks unchanged, so undo can be retried:
// a retry keeps the pending redo's snapshot and original statuses and only adds what it doesn't have yet.
export async function undo(sessionId: string, from: { n: number; step?: number }): Promise<string[]> {
    const { session, tasks, dirs, path } = await load(sessionId);
    const { items, tasks: patches } = await plan(tasks, dirs, from);
    const repo = await openFor(sessionId, dirs, path);
    const paths = items.map((i) => i.path);
    const pre = await snapshot(repo, paths);
    const before = patches.map((p) => {
        const t = tasks.find((t) => t.n === p.n)!;
        return { n: p.n, status: t.status, undoneFrom: t.undoneFrom ?? null };
    });
    const old = session.redo as Redo | undefined;
    const redoDoc = old?.pending && validRedo(old)
        ? {
            snapshot: old.snapshot,
            paths: [...new Set([...old.paths, ...paths])],
            targets: [...(old.targets ?? []), ...items.filter((i) => !old.targets?.some((t) => t.path === i.path && t.from === i.from)).map(({ path, from }) => ({ path, from }))],
            tasks: [...old.tasks, ...before.filter((b) => !old.tasks.some((t) => t.n === b.n))],
            pending: true,
            merged: true,
        }
        : { snapshot: pre, paths, targets: items.map(({ path, from }) => ({ path, from })), tasks: before, pending: true, merged: false };
    // The next provider is told from here on, even if this undo then fails
    const started = mergePending(session.pendingPaths, "rolledBack", paths);
    const saved = await SessionModel.updateOne({ _id: sessionId }, { $set: { redo: redoDoc, ...started.$set } });
    if (saved.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
    let left: string[];
    try {
        left = await restore(repo, items);
        const after = await snapshot(repo, redoDoc.paths); // what redo compares against, to spot later edits
        const done = paths.filter((p) => !left.includes(p));
        const note = mergePending(session.pendingPaths, "rolledBack", done); // from the original, so the start's paths aren't added twice
        await patchTasks(sessionId, patches, {
            $set: { "redo.paths": redoDoc.paths.filter((p) => !left.includes(p)), "redo.after": after, ...note.$set }, // a path we left alone isn't ours to put back
            $unset: { "redo.pending": "", ...note.$unset },
        });
    } catch (e) {
        throw new Error(`Undo stopped partway (${firstLine(e instanceof Error ? e.message : String(e))}). Redo puts the files back.`);
    }
    await rewriteFiles(sessionId, patches.map((p) => p.n));
    return left;
}

// Order: restore files, then tasks, note and the unset of redo in one write, so a failed redo can be run again.
// Files that changed since the undo are conflicts: nothing is touched unless force is set. A file counts as unchanged
// if it matches what redo restores, or what undo left (`after`; for a pending or merged redo, what its undos restored).
export async function redo(sessionId: string, force = false): Promise<{ left: string[]; conflicts: string[] }> {
    const { session, dirs, path } = await load(sessionId);
    const r = session.redo as Redo | undefined;
    if (!validRedo(r)) throw new Error("There's nothing to redo.");
    const repo = await openFor(sessionId, dirs, path);
    const now = await snapshot(repo, r.paths); // stays in the repo's history, so an overwritten edit can be found
    if (!force && (r.pending || r.merged || r.after)) {
        const unsure = r.pending || r.merged;
        const states = [r.snapshot, ...(unsure ? (r.targets ?? []).map((t) => t.from) : [r.after!])];
        const differs = new Map<string, Set<string>>(); // state -> paths whose content now differs from it
        for (const st of states) if (!differs.has(st)) differs.set(st, new Set((await diff(repo, st, now)).map((f) => f.path)));
        const matches = (p: string, st: string) => !differs.get(st)!.has(p);
        const conflicts = r.paths.filter((p) => {
            const expected = unsure ? (r.targets ?? []).filter((t) => t.path === p).map((t) => t.from) : [r.after!];
            return !matches(p, r.snapshot) && !expected.some((st) => matches(p, st));
        });
        if (conflicts.length) return { left: [], conflicts };
    }
    let left: string[];
    try {
        left = await restore(repo, r.paths.map((p) => ({ path: p, from: r.snapshot })));
        const done = r.paths.filter((p) => !left.includes(p));
        const note = mergePending(session.pendingPaths, "restored", done);
        await patchTasks(sessionId, r.tasks, { $set: note.$set, $unset: { redo: "", ...note.$unset } });
    } catch (e) {
        throw new Error(`Redo stopped partway (${firstLine(e instanceof Error ? e.message : String(e))}). Press Redo again to finish.`);
    }
    await rewriteFiles(sessionId, r.tasks.map((t) => t.n));
    return { left, conflicts: [] };
}
