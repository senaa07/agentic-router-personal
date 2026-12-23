// Undo and redo of the file changes of a chat's tasks
import { SessionModel, WorkspaceModel } from "db/client";
import type { Task, TaskStep, UndoPreview } from "commons/types";
import { realPath } from "../../adapters/index";
import { firstLine, plainObject } from "../../lib/values";
import { compose, CURSOR_FILE, dropBefore, entryAt, ignoredRemovals, openRepo, restore, sameEntry, snapshot, snapshotDiff, DIFF_LIMIT, type Entry, type Repo } from "../history/history";
import { takeBack, type Action, type Change } from "../history/merge";
import { dirsFor, planUndo, readSteps, writeCheckpoint, writeSessionFile, type Dirs, type StepLine, type UndoPlan } from "../memory/store";
import { onTasksRestored, onTasksUndone } from "../memory/undone";
import { setTask, tasksOf, type StoredTask } from "../chat/store";

// --- Undo and redo ---
// Callers (api/undo.ts) hold the project's lock, so no session of it is running and openRepo may clear a stale index lock.

type TaskPatch = { n: number; status: Task["status"]; undoneFrom?: number | null; reverted?: Task["reverted"] | null }; // null = no undoneFrom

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
    for (const p of patches) await setTask(sessionId, p.n, { status: p.status, undoneFrom: p.undoneFrom || null, reverted: p.reverted?.length ? p.reverted : null });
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

export const KEPT_TASKS = 200; // older snapshots are dropped at start

// tasks: all from the undone one on
async function plan(tasks: StoredTask[], dirs: Dirs, from: { n: number; step?: number }) {
    if (tasks.length > KEPT_TASKS) throw new Error(`Task ${from.n} is too old to undo: only the last ${KEPT_TASKS} tasks of a chat can be.`);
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

// At start, in the background
export async function pruneSnapshots(): Promise<void> {
    const cuts = new Map<string, string[]>(); // history folder -> the oldest snapshot each long chat keeps
    const chats = await SessionModel.find({ lastTask: { $gt: KEPT_TASKS } }).select("workspace").lean();
    for (const chat of chats) {
        const workspace = await WorkspaceModel.findById(chat.workspace);
        const [oldest] = await tasksOf(String(chat._id), { last: KEPT_TASKS });
        if (!workspace || !oldest) continue;
        const { history } = dirsFor({ id: String(workspace._id), name: workspace.name }, String(chat._id));
        cuts.set(history, [...(cuts.get(history) ?? []), oldest.base]);
    }
    for (const [dir, list] of cuts) await dropBefore(dir, list).catch((e) => console.error(`Couldn't pack the snapshots: ${firstLine(String(e?.message ?? e))}`));
}

// What one task changed, as one diff: only its own files, also when it has been undone since
export async function taskDiff(sessionId: string, n: number): Promise<{ diff: string; files: string[]; cut: boolean }> {
    const { dirs, path } = await load(sessionId);
    const [task] = await tasksOf(sessionId, { ns: [n] });
    if (!task) throw new Error("Task not found.");
    if ((await tasksOf(sessionId, { from: n })).length > KEPT_TASKS) throw new Error(`Task ${n} is too old: its snapshots are no longer kept.`);
    const items = planUndo([{ ...task, status: "done", reverted: undefined }], new Map([[n, await readSteps(dirs.session, { ...task, undoneFrom: undefined })]]), { n }).items.filter((i) => i.path !== CURSOR_FILE);
    if (!items.length) return { diff: "", files: [], cut: false };
    const repo = await openFor(sessionId, dirs, path);
    const side = async (commit: (i: (typeof items)[number]) => string) => compose(repo, task.base, await Promise.all(items.map(async (i) => ({ path: i.path, entry: await entryAt(repo, commit(i), i.path) }))));
    const { diff, files } = await snapshotDiff(repo, await side((i) => i.from), await side((i) => i.last));
    return { diff: diff.slice(0, DIFF_LIMIT), files, cut: diff.length > DIFF_LIMIT };
}

// The latest task that isn't undone and recorded a file change: what a typed /undo means
export async function latestChangedTask(sessionId: string): Promise<number> {
    const { dirs } = await load(sessionId);
    for (const t of (await tasksOf(sessionId, { last: 200 })).reverse()) { // older ones are too old to undo
        if (t.status !== "undone" && (await readSteps(dirs.session, t)).some((s) => s.before && s.after && s.files.length)) return t.n;
    }
    throw new Error("There are no file changes to undo.");
}

type Planned = { path: string; now: Entry; entry: Entry; action: Action; changedSince: boolean; unsure?: true };

// What an undo would do to each file, worked out against `input` without touching the project
async function work(repo: Repo, items: UndoPlan["items"], input: (path: string) => Promise<Entry>, overwrite: Set<string>): Promise<Planned[]> {
    const out: Planned[] = [];
    for (const item of items) {
        const changes: Change[] = [];
        for (const c of item.changes) {
            const next = { before: await entryAt(repo, c.before, item.path), after: await entryAt(repo, c.after, item.path) };
            const last = changes.at(-1);
            if (last && sameEntry(last.after, next.before)) last.after = next.after;
            else changes.push(next);
        }
        const now = await input(item.path);
        let { entry, action } = await takeBack(repo, now, changes);
        // Part of it may be another chat's work, and there is no telling which
        if (item.shared && !item.unsure && !sameEntry(entry, now)) [entry, action] = [now, "conflict"];
        if (action === "conflict" && overwrite.has(item.path)) entry = changes[0]!.before;
        out.push({ path: item.path, now, entry, action, changedSince: !sameEntry(now, changes.at(-1)!.after), ...(item.unsure && { unsure: true as const }) });
    }
    return out;
}

type Other = NonNullable<UndoPreview["files"][number]["others"]>[number];

// The tasks of the project's other chats that changed these files since `since`
async function othersOn(sessionId: string, workspace: { _id: unknown; name: string }, paths: string[], since: string): Promise<Map<string, Other[]>> {
    const found = new Map<string, Other[]>();
    const wanted = new Set(paths);
    const chats = await SessionModel.find({ workspace: workspace._id as string, _id: { $ne: sessionId }, updatedAt: { $gte: new Date(since) } }).select("name title").lean();
    for (const chat of chats) {
        const id = String(chat._id);
        const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, id);
        for (const t of await tasksOf(id, { last: 200 })) {
            if (t.status === "undone" || (t.endedAt && t.endedAt < since)) continue;
            // A log that can't be read hides its chat from the list, not from the merge
            const steps = await readSteps(dirs.session, t).catch((e) => (console.warn(`Couldn't read another chat's steps: ${e?.code ?? e?.name}`), []));
            for (const path of new Set(steps.flatMap((s) => s.files.map((f) => f.path)))) {
                if (wanted.has(path)) found.set(path, [...(found.get(path) ?? []), { sessionId: id, label: String(chat.name || chat.title || "Unnamed chat"), n: t.n }]);
            }
        }
    }
    return found;
}

export async function previewUndo(sessionId: string, from: { n: number; step?: number }): Promise<UndoPreview["files"]> {
    const { workspace, dirs, path } = await load(sessionId);
    const tasks = await tasksOf(sessionId, { from: from.n });
    const planned = await plan(tasks, dirs, from);
    const repo = await openFor(sessionId, dirs, path);
    const now = await snapshot(repo, planned.items.map((i) => i.path));
    const files = await work(repo, planned.items, (p) => entryAt(repo, now, p), new Set());
    const target = await compose(repo, now, files);
    const hidden = await ignoredRemovals(repo, files.map((f) => ({ path: f.path, from: target }))); // undo would leave these alone
    const shown = files.filter((f) => !hidden.has(f.path));
    if (!shown.length) throw new Error("There are no file changes to undo.");
    const others = await othersOn(sessionId, workspace, shown.map((f) => f.path), tasks[0]!.startedAt);
    return shown.map(({ path, changedSince, action, unsure }) => ({ path, changedSince, action, ...(unsure && { unsure }), ...(others.has(path) && { others: others.get(path) }) }));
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

// snapshot: the files as they were before the undo. after: as the undo leaves them (targets, in records from before).
// pending: an undo or a redo didn't finish. tasks: the statuses to put back.
// partial: files were left alone, so a later undo adds to this record instead of replacing it: one redo puts all back.
// attempt: the files and tasks as the unfinished undo found them, to work from when it is retried.
type Redo = { snapshot?: string; after?: string; pending?: boolean; partial?: boolean; attempt?: { snapshot: string; tasks: TaskPatch[] }; paths?: string[]; targets?: { path: string; from: string }[]; tasks?: TaskPatch[] };
type ValidRedo = Redo & Required<Pick<Redo, "snapshot" | "paths" | "tasks">>;
const validRedo = (r: Redo | undefined): r is ValidRedo => !!r?.snapshot && Array.isArray(r.paths) && Array.isArray(r.tasks);
// What the undo of `r` left (or was about to leave) at a path
const leftBy = (repo: Repo, r: ValidRedo, path: string) => entryAt(repo, r.after ?? r.targets?.find((t) => t.path === path)?.from ?? r.snapshot, path);

// Told only about what has already succeeded, so a failure here must not look like a failed undo
async function tellMemory(tell: typeof onTasksUndone, sessionId: string, ns: number[]) {
    await tell(sessionId, ns).catch((e) => console.error(`Couldn't update memory after undo or redo (session ${sessionId}):`, e));
}

// The other chats that worked on these files have to read them again too
async function noteOthers(sessionId: string, workspace: { _id: unknown; name: string }, kind: keyof Pending, paths: string[], since: string) {
    if (!paths.length) return;
    try {
        const touched = new Map<string, string[]>();
        for (const [path, chats] of await othersOn(sessionId, workspace, paths, since)) {
            for (const id of new Set(chats.map((c) => c.sessionId))) touched.set(id, [...(touched.get(id) ?? []), path]);
        }
        for (const [id, files] of touched) {
            const other = await SessionModel.findById(id).select("pendingPaths");
            if (!other) continue;
            const note = mergePending(other.pendingPaths, kind, files);
            await updateSession(id, note.$set, note.$unset);
        }
    } catch (e) {
        console.error(`Couldn't tell the other chats about an undo or redo (session ${sessionId}):`, e);
    }
}

const asPatch = (t: StoredTask): TaskPatch => ({ n: t.n, status: t.status, undoneFrom: t.undoneFrom ?? null, reverted: t.reverted ?? null });

// left: something we never recorded is in the way. conflicts: others changed the same lines. unsure: a command changed it,
// and the user may have too. All of those stay as they are unless named in overwrite, and their tasks are not marked undone.
export type Undone = { left: string[]; conflicts: string[]; unsure: string[]; nothing?: true; lost?: string[] };

// Order: work out every result, save the redo record as pending, restore files, then tasks, then the session.
// A failure at any point leaves the record, which puts every file and task back, and undo can be retried: it works from
// the files and tasks as the first try found them, so nothing is taken out twice.
export async function undo(sessionId: string, from: { n: number; step?: number }, overwrite: string[] = []): Promise<Undone> {
    const { session, workspace, dirs, path } = await load(sessionId);
    const stored = session.redo as Redo | undefined;
    const old = validRedo(stored) && (stored.pending || stored.partial) ? stored : undefined;
    const attempt = old?.pending ? (old.attempt ?? { snapshot: old.snapshot, tasks: old.tasks }) : undefined;
    // Tasks an unfinished undo already marked count as they were
    const tasks = (await tasksOf(sessionId, { from: from.n })).map((t) => {
        const was = attempt?.tasks.find((b) => b.n === t.n);
        return was ? { ...t, status: was.status, undoneFrom: was.undoneFrom ?? undefined, reverted: was.reverted ?? undefined } : t;
    });
    const { items, tasks: planned } = await plan(tasks, dirs, from);
    const repo = await openFor(sessionId, dirs, path);
    const now = await snapshot(repo, [...items.map((i) => i.path), ...(old?.paths ?? [])]);
    const input = async (p: string) => {
        const current = await entryAt(repo, now, p);
        return attempt && old!.paths.includes(p) && sameEntry(current, await leftBy(repo, old!, p)) ? entryAt(repo, attempt.snapshot, p) : current;
    };
    const files = await work(repo, items, input, new Set(overwrite));
    const skipped = new Map<string, "conflict" | "unsure">();
    const changed: Planned[] = [];
    for (const f of files) {
        const current = await entryAt(repo, now, f.path);
        const asked = overwrite.includes(f.path);
        if (!asked && f.unsure && !sameEntry(f.entry, current)) skipped.set(f.path, "unsure");
        else if (!asked && f.action === "conflict") skipped.set(f.path, f.unsure ? "unsure" : "conflict");
        else if (!sameEntry(f.entry, current)) changed.push(f);
    }
    const names = changed.map((f) => f.path);
    const named = (kind: "conflict" | "unsure") => [...skipped].filter(([, k]) => k === kind).map(([p]) => p);
    // Every file that would change is one to leave alone: nothing is written, and no task changes
    if (!names.length && skipped.size && !attempt) return { left: [], conflicts: named("conflict"), unsure: named("unsure"), nothing: true };

    // What a redo gives back for a file. For one an earlier partial undo changed, the record's "before" is from then:
    // if the file was edited since, that older change is applied again to the file as it is now, so a redo keeps the edit.
    // Where that can't be done, that file starts over: a redo only goes back over this undo for it, and the user is told.
    const record = old;
    const again: { path: string; entry: Entry }[] = [];
    const lost: string[] = [];
    for (const p of record && !attempt ? names.filter((p) => record.paths.includes(p)) : []) {
        const current = await entryAt(repo, now, p);
        const { entry, action } = await takeBack(repo, current, [{ before: await entryAt(repo, record!.snapshot, p), after: await leftBy(repo, record!, p) }]);
        if (action === "conflict") lost.push(p);
        again.push({ path: p, entry: action === "conflict" ? current : entry });
    }
    const fresh = names.filter((p) => !record?.paths.includes(p));
    const pre = record ? await compose(repo, record.snapshot, [...(await Promise.all(fresh.map(async (p) => ({ path: p, entry: await entryAt(repo, now, p) })))), ...again]) : now;
    const earlier = (record?.paths ?? []).filter((p) => !names.includes(p));
    const target = await compose(repo, pre, [...(await Promise.all(earlier.map(async (p) => ({ path: p, entry: await leftBy(repo, record!, p) })))), ...changed]);
    const was = planned.map((p) => asPatch(tasks.find((t) => t.n === p.n)!));
    const redoDoc: ValidRedo = {
        snapshot: pre,
        after: target,
        paths: [...earlier, ...names],
        tasks: [...(record?.tasks ?? []), ...was.filter((b) => !record?.tasks.some((t) => t.n === b.n))],
        partial: record?.partial || skipped.size > 0,
        attempt: attempt ?? { snapshot: now, tasks: was },
        pending: true,
    };
    // The next provider is told from here on, even if this undo then fails
    const started = mergePending(session.pendingPaths, "rolledBack", names);
    await updateSession(sessionId, { redo: redoDoc, ...started.$set }, {});
    let left: string[];
    let patches: TaskPatch[];
    try {
        left = await restore(repo, names.map((p) => ({ path: p, from: target })));
        const stayed = new Set([...skipped.keys(), ...left]);
        patches = await Promise.all(planned.map(async (p) => {
            const t = tasks.find((t) => t.n === p.n)!;
            const first = p.n === from.n ? (from.step ?? 1) : 1;
            const touched = [...new Set((await readSteps(dirs.session, t)).filter((s) => s.n >= first && s.before && s.after).flatMap((s) => s.files.map((f) => f.path)))];
            if (!touched.some((f) => stayed.has(f))) return { ...p, reverted: t.reverted };
            // The task stays as it is, and remembers which of its files are already back
            const back = touched.filter((f) => !stayed.has(f)).map((f) => ({ path: f, from: Math.min(first, t.reverted?.find((r) => r.path === f)?.from ?? first) }));
            return { n: t.n, status: t.status, undoneFrom: t.undoneFrom, reverted: [...(t.reverted ?? []).filter((r) => !back.some((b) => b.path === r.path)), ...back] };
        }));
        const note = mergePending(session.pendingPaths, "rolledBack", names.filter((p) => !left.includes(p))); // from the original, so the start's paths aren't added twice
        await patchTasks(sessionId, patches);
        await updateSession(
            sessionId,
            { "redo.paths": redoDoc.paths.filter((p) => !left.includes(p)), "redo.partial": redoDoc.partial || left.length > 0, ...note.$set }, // a path we left alone isn't ours to put back
            { "redo.pending": "", "redo.attempt": "", ...note.$unset },
        );
    } catch (e) {
        throw new Error(`Undo stopped partway (${firstLine(e instanceof Error ? e.message : String(e))}). Redo puts the files back.`);
    }
    await rewriteFiles(sessionId, patches.map((p) => p.n));
    await noteOthers(sessionId, workspace, "rolledBack", redoDoc.paths.filter((p) => !left.includes(p)), tasks[0]!.startedAt);
    // Memory hears only of tasks that are gone completely
    const gone = patches.filter((p) => p.status === "undone").map((p) => p.n);
    if (gone.length) await tellMemory(onTasksUndone, sessionId, gone);
    return { left, conflicts: named("conflict"), unsure: named("unsure"), ...(lost.length && { lost }) };
}

// The same the other way round: what the undo took out goes back in, and what was changed since stays.
// Files where both changed the same lines are conflicts: nothing is touched unless force is set.
export async function redo(sessionId: string, force = false): Promise<{ left: string[]; conflicts: string[] }> {
    const { session, workspace, dirs, path } = await load(sessionId);
    const r = session.redo as Redo | undefined;
    if (!validRedo(r)) throw new Error("There's nothing to redo.");
    const repo = await openFor(sessionId, dirs, path);
    const now = await snapshot(repo, r.paths); // stays in the repo's history, so an overwritten edit can be found
    const results = [];
    const conflicts: string[] = [];
    for (const p of r.paths) {
        const current = await entryAt(repo, now, p);
        const pre = await entryAt(repo, r.snapshot, p);
        let { entry, action } = await takeBack(repo, current, [{ before: pre, after: await leftBy(repo, r, p) }]);
        if (action === "conflict") {
            if (!force) conflicts.push(p);
            entry = pre;
        }
        results.push({ path: p, entry });
    }
    if (conflicts.length) return { left: [], conflicts };
    const target = await compose(repo, now, results);
    let left: string[];
    try {
        // Marked first: an undo after a redo that stopped halfway then builds on this record instead of replacing it
        await updateSession(sessionId, { "redo.pending": true }, {});
        left = await restore(repo, r.paths.map((p) => ({ path: p, from: target })));
        const done = r.paths.filter((p) => !left.includes(p));
        const note = mergePending(session.pendingPaths, "restored", done);
        await patchTasks(sessionId, r.tasks);
        await updateSession(sessionId, note.$set, { redo: "", ...note.$unset });
    } catch (e) {
        throw new Error(`Redo stopped partway (${firstLine(e instanceof Error ? e.message : String(e))}). Press Redo again to finish.`);
    }
    await rewriteFiles(sessionId, r.tasks.map((t) => t.n));
    const [first] = await tasksOf(sessionId, { ns: r.tasks.map((t) => t.n) });
    if (first) await noteOthers(sessionId, workspace, "restored", r.paths.filter((p) => !left.includes(p)), first.startedAt);
    await tellMemory(onTasksRestored, sessionId, r.tasks.map((t) => t.n));
    return { left, conflicts: [] };
}
