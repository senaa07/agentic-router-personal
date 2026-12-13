// One user message = one task. Keeps the task in MongoDB and its checkpoints on disk in step.
// Every database write is targeted ("tasks.n": n with $), since runs, renames and tool changes overlap.
import { mkdir } from "node:fs/promises";
import { SessionModel, WorkspaceModel } from "db/client";
import type { AgentId, Task, Todo } from "commons/types";
import { realPath, type RunResult, type Step } from "./adapters";
import { diff, openRepo, snapshot } from "./history";
import { appendStep, dirsFor, ROOT, writeCheckpoint, writeSessionFile, type Dirs } from "./store";

export type StoredTask = Task & { base: string }; // base: snapshot before step 1, never sent to the browser

export type TaskRun = {
    n: number;
    dirs: Dirs;
    onStep(step: Step): Promise<void>;
    onTodos(todos: Todo[]): void;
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
    warn: (message: string) => void;
}): Promise<TaskRun> {
    const { sessionId, agent } = opts;
    const dirs = dirsFor(opts.workspace, sessionId);
    // openRepo makes folders with the default mode, so make them private first
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    await mkdir(dirs.history, { recursive: true, mode: 0o700 });
    await mkdir(dirs.memory, { recursive: true, mode: 0o700 });
    // The same canonical root the agent runs in
    const repo = await openRepo(dirs.history, await realPath(opts.workspace.path), sessionId);
    const base = await snapshot(repo); // throws: without a base there's nothing to undo to

    const session = await SessionModel.findById(sessionId).select("tasks threads");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const existing = session.tasks as StoredTask[];
    const n = existing.reduce((max, t) => Math.max(max, t.n), 0) + 1;
    const task: StoredTask = {
        n,
        agent,
        prompt: opts.prompt,
        messageId: opts.messageId,
        ...(opts.continues && { continues: opts.continues }),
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

    async function doStep(step: Step) {
        const line = { ...step, n: ++stepN, at: new Date().toISOString(), files: [] as { path: string; added: number; removed: number }[] } as Parameters<typeof appendStep>[2];
        if (SNAPSHOT_KINDS.has(step.kind)) {
            try {
                const after = await snapshot(repo);
                line.files = await diff(repo, prev, after);
                line.before = prev;
                line.after = after;
                prev = after;
            } catch (e) {
                warnOnce(e);
            }
        }
        try {
            await appendStep(dirs.session, task, line);
            await writeCheckpoint(dirs.session, task, thread);
        } catch (e) {
            warnOnce(e);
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
        onTodos(todos) {
            task.todos = todos;
            // Saved as they change, so a crash keeps them
            todoChain = todoChain.then(() => setTask(sessionId, n, { todos })).catch((e) => console.error("Couldn't save todos:", e));
        },
        async finish(result, lastMessage) {
            await chain;
            await todoChain;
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
