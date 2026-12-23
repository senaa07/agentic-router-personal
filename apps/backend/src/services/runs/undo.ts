// Undo and redo of the file changes of a chat's tasks
import { SessionModel, WorkspaceModel } from "db/client";
import type { Task, TaskStep } from "commons/types";
import { realPath } from "../../adapters/index";
import { firstLine, plainObject } from "../../lib/values";
import { CURSOR_FILE, diff, ignoredRemovals, openRepo, restore, snapshot } from "../history/history";
import { dirsFor, planUndo, readSteps, writeCheckpoint, writeSessionFile, type Dirs, type StepLine } from "../memory/store";
import { setTask, tasksOf, type StoredTask } from "../chat/store";

// --- Undo and redo ---
// Callers (api/undo.ts) hold the project's lock, so no session of it is running and openRepo may clear a stale index lock.

type TaskPatch = { n: number; status: Task["status"]; undoneFrom?: number | null }; // null = no undoneFrom

export const listPaths = (paths: string[], max: number) =>
    paths.slice(0, max).join(", ") + (paths.length > max ? `, and ${paths.length - max} more` : "");

async function load(sessionId: string) {
    const session = await SessionModel.findById(sessionId).select("workspace threads redo pendingPaths");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const workspace = await WorkspaceModel.findById(session.workspace);
    if (!workspace) throw new Error("This session's workspace no longer exists.");
    const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, sessionId);
    return { session, workspace, dirs, path: workspace.path };
}

const openFor = async (sessionId: string, dirs: Dirs, path: string) => openRepo(dirs.history, await realPath(path), sessionId);

// Tasks and the session are two collections, so no write covers both: the redo record is saved before any task changes,
// and is completed or removed only after all of them, so a crash in between is repaired by running undo or redo again.
async function patchTasks(sessionId: string, patches: TaskPatch[]) {
    for (const p of patches) await setTask(sessionId, p.n, { status: p.status, undoneFrom: p.undoneFrom || null });
}

async function updateSession(sessionId: string, $set: Record<string, unknown>, $unset: Record<string, "">) {
    const r = await SessionModel.updateOne({ _id: sessionId }, { ...(Object.keys($set).length && { $set }), ...(Object.keys($unset).length && { $unset }) });
    if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
}

// The files are derived from the database; a failure here only leaves them stale
async function rewriteFiles(sessionId: string, ns: number[]) {
    try {
        const { session, dirs } = await load(sessionId);
        const tasks = await tasksOf(sessionId); // session.md lists every task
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
    const { dirs } = await load(sessionId);
    const [task] = await tasksOf(sessionId, { ns: [n] });
    if (!task) throw new Error("Task not found.");
    // Without the snapshot ids and command output
    return (await readSteps(dirs.session, task)).map(({ output, before, after, kind, ...s }) => s);
}

// The latest task that isn't undone and recorded a file change: what a typed /undo means
export async function latestChangedTask(sessionId: string): Promise<number> {
    const { dirs } = await load(sessionId);
    for (const t of (await tasksOf(sessionId, { last: 200 })).reverse()) { // older ones are too old to undo
        if (t.status !== "undone" && (await readSteps(dirs.session, t)).some((s) => s.before && s.after && s.files.length)) return t.n;
    }
    throw new Error("There are no file changes to undo.");
}

export async function previewUndo(sessionId: string, from: { n: number; step?: number }): Promise<{ path: string; changedSince: boolean }[]> {
    const { dirs, path } = await load(sessionId);
    const planned = await plan(await tasksOf(sessionId, { from: from.n }), dirs, from);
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
export async function dropPending(sessionId: string, paths: string[]) {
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
    const { session, dirs, path } = await load(sessionId);
    const tasks = await tasksOf(sessionId, { from: from.n });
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
        await patchTasks(sessionId, patches);
        await updateSession(
            sessionId,
            { "redo.paths": redoDoc.paths.filter((p) => !left.includes(p)), "redo.after": after, ...note.$set }, // a path we left alone isn't ours to put back
            { "redo.pending": "", ...note.$unset },
        );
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
        await patchTasks(sessionId, r.tasks);
        await updateSession(sessionId, note.$set, { redo: "", ...note.$unset });
    } catch (e) {
        throw new Error(`Redo stopped partway (${firstLine(e instanceof Error ? e.message : String(e))}). Press Redo again to finish.`);
    }
    await rewriteFiles(sessionId, r.tasks.map((t) => t.n));
    return { left, conflicts: [] };
}
