// One user message = one task. Keeps the task in MongoDB and its checkpoints on disk in step.
// Tasks are documents of their own (services/chat/store); every write names one, since runs, renames and tool changes overlap.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionModel, WorkspaceModel } from "db/client";
import type { AgentId, Task, Todo } from "commons/types";
import { realPath, type RunResult, type Step } from "../../adapters/index";
import { CURSOR_FILE, diff, openRepo, snapshot } from "../history/history";
import { recorder } from "../history/live";
import { appendStep, dirsFor, planUndo, readSteps, writeCheckpoint, writeSessionFile, type Dirs } from "../memory/store";
import { ROOT } from "../../lib/paths";
import { firstLine, plainObject } from "../../lib/values";
import { dropPending } from "./undo";
import * as chat from "../chat/store";
import { rebuildConversation } from "../memory/conversation";
import type { StoredTask } from "../chat/store";
export type { StoredTask };
import { sessionInfo } from "../chat/info";

// session.md and a page's update list this many of the newest tasks
const RECENT = 200;

export type TaskRun = {
    n: number;
    dirs: Dirs;
    onStep(step: Step): Promise<void>;
    onToolStart(id: string, late?: boolean, paths?: string[]): Promise<void>; // before a tool that can change files; see recorder
    onTodos(todos: Todo[]): void;
    changed(): Promise<string[]>; // files that differ now from before the task started
    finish(result: RunResult, lastMessage: string): Promise<void>;
};

const SNAPSHOT_KINDS = new Set<Step["kind"]>(["edit", "command", "mcp", "other"]);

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
    // The same canonical root the agent runs in
    const repo = await openRepo(dirs.history, await realPath(opts.workspace.path), sessionId);
    const base = await snapshot(repo); // throws: without a base there's nothing to undo to

    const session = await SessionModel.findById(sessionId).select("lastTask threads pendingPaths");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    // One run per session, so the number addTask gives is this one
    const n = session.lastTask + 1;
    const fields: Omit<StoredTask, "n"> = {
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
    let task: StoredTask = { n, ...fields };
    // Files first: if they can't be written the task never reaches the database
    const threads = plainObject(session.threads);
    const thread = threads[agent];
    await writeCheckpoint(dirs.session, task, thread);
    await writeSessionFile(dirs.session, [...(await chat.tasksOf(sessionId, { last: RECENT })), task], threads);
    task = await chat.addTask(sessionId, fields);
    await SessionModel.updateOne({ _id: sessionId }, { $unset: { redo: "" } });

    // Paths of an undo's note this run hasn't touched yet; undo can't run meanwhile, so nothing is added
    const pending = new Set<string>([...(session.pendingPaths?.rolledBack ?? []), ...(session.pendingPaths?.restored ?? [])]);
    const changes = recorder(repo, sessionId, base);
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
        const { paths, id, ungated, ...logged } = step;
        const line = { ...logged, n: stepN + 1, at: new Date().toISOString(), files: [] as { path: string; added: number; removed: number }[] } as Parameters<typeof appendStep>[2];
        if (SNAPSHOT_KINDS.has(step.kind)) {
            try {
                Object.assign(line, await changes.step(id, step.kind === "edit" ? paths : undefined, ungated));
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
        n: task.n,
        dirs,
        onStep(step) {
            const turn = chain.then(() => doStep(step)).catch((e) => warnOnce(e)); // never throws
            chain = turn;
            return turn as Promise<void>;
        },
        onToolStart(id, late, paths) {
            const turn = chain.then(() => changes.before(id, late, paths)).catch((e) => warnOnce(e));
            chain = turn;
            return turn as Promise<void>;
        },
        async changed() {
            return (await diff(repo, base, await snapshot(repo))).map((f) => f.path);
        },
        onTodos(todos) {
            task.todos = todos;
            // Saved as they change, so a crash keeps them
            todoChain = todoChain.then(() => chat.setTask(sessionId, task.n, { todos })).catch((e) => console.error("Couldn't save todos:", e));
        },
        async finish(result, lastMessage) {
            await chain;
            await todoChain;
            // Stop or an error can cut a command off after it changed files; record those so they can be undone and handed over
            if (result.type !== "result") {
                await doStep({ name: "Unfinished step", kind: "other", ok: true }, true).catch((e) => ((warned = true), console.error("Couldn't record the unfinished step:", e)));
            }
            changes.end();
            task.status = result.type === "result" ? "done" : "interrupted";
            if (result.type === "stopped") task.reason = "stopped by you";
            else if (result.type === "error") task.reason = firstLine(result.message).slice(0, 200);
            task.endedAt = new Date().toISOString();
            // What Undo would find in the step log. A failed checkpoint may have lost a change: then it stays unknown
            if (!warned) {
                try {
                    const { items } = planUndo([task], new Map([[task.n, await readSteps(dirs.session, task)]]), { n: task.n });
                    task.changedFiles = items.filter((i) => i.path !== CURSOR_FILE).length;
                } catch (e) {
                    console.error("Couldn't count the task's changed files:", e);
                }
            }
            await chat.setTask(sessionId, task.n, {
                status: task.status,
                todos: task.todos,
                endedAt: task.endedAt,
                ...(task.reason && { reason: task.reason }),
                changedFiles: task.changedFiles,
            });
            const now = await SessionModel.findById(sessionId).select("threads");
            if (!now) return; // deleted mid-run: nothing to write about
            const current = plainObject(now.threads);
            await writeCheckpoint(dirs.session, task, current[agent], lastMessage.slice(-800));
            await writeSessionFile(dirs.session, await chat.tasksOf(sessionId, { last: RECENT }), current);
        },
    };
}

// Marks tasks still "running" from before this process started as interrupted. Returns how many.
export async function recoverTasks(startedBefore: Date): Promise<number> {
    const stale = (await chat.runningTasks()).filter((t) => new Date(t.startedAt) < startedBefore);
    let count = 0;
    for (const id of new Set(stale.map((t) => t.sessionId))) {
        try {
            const session = await SessionModel.findById(id).select("workspace threads");
            if (!session) continue;
            const workspace = await WorkspaceModel.findById(session.workspace);
            const threads = plainObject(session.threads);
            const recovered: StoredTask[] = [];
            // ponytail: no "Unfinished step" here, unlike finish(): by the restart the user may have edited files, so a diff would blame the agent for their changes
            for (const { sessionId, ...t } of stale.filter((t) => t.sessionId === id)) {
                // Before the status, so a stop between the two writes repeats both; the same id is saved once.
                // An answer that was saved before the stop is the task's answer: no error beside it
                if (!(await chat.replyTo(id, t.messageId))) {
                    await chat.addMessage(id, { id: `restart-${t.n}`, role: "assistant", payload: { type: "error", message: "AgenticRouter restarted while this task was running. Its finished steps are saved.", tools: [] } }, t.n);
                }
                const reason = "AgenticRouter restarted";
                const endedAt = new Date().toISOString();
                // The status test keeps a task another process already finished
                if (!(await chat.setTask(id, t.n, { status: "interrupted", reason, endedAt }, "running"))) continue;
                count++;
                recovered.push({ ...t, status: "interrupted", reason, endedAt });
            }
            if (!workspace || !recovered.length) continue;
            const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, id);
            try {
                for (const t of recovered) await writeCheckpoint(dirs.session, t, threads[t.agent]);
                for (const t of recovered) await rebuildConversation(id, dirs.session, t.n);
                await writeSessionFile(dirs.session, await chat.tasksOf(id, { last: RECENT }), threads);
            } catch (e) {
                console.error(`Couldn't rewrite checkpoint files after restart (session ${id}):`, e);
            }
        } catch (e) {
            console.error(`Couldn't recover tasks of session ${id}:`, e);
        }
    }
    return count;
}

// What a page needs after something happened to a chat's tasks. ns: the changed ones; without it, the newest (an undo)
export async function sessionState(sessionId: string, ns?: number[]) {
    const session = await SessionModel.findById(sessionId).select("agent redo");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const tasks = ns && !ns.length ? [] : await chat.tasksOf(sessionId, ns ? { ns } : { last: RECENT });
    return { id: sessionId, agent: session.agent as AgentId, tasks: chat.clientTasks(tasks), canRedo: !!session.redo, session: await sessionInfo(sessionId) };
}
