import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseCommand, type AgentId, type Message, type Task } from "commons/types";
import { realPath } from "../../adapters/index";
import { dirsFor } from "../memory/store";
import { DIFF_LIMIT, openRepo, snapshot, snapshotDiff, workingDiff } from "../history/history";
import type { StoredTask, TaskRun } from "./tasks";
import type { Client } from "../../lib/client";

export const firstLine = (s: string) => s.split("\n")[0] ?? "";

// The continued task, then the one it continued, and so on back to the first; a loop in the data ends the walk
export function chainOf(tasks: Task[], from: Task): Task[] {
    const chain: Task[] = [];
    for (let t: Task | undefined = from; t && !chain.includes(t); t = t.continues ? tasks.find((x) => x.n === t!.continues) : undefined) chain.push(t);
    return chain;
}

// The first task's prompt, and what the user typed along with each Continue (oldest first)
export function originalPrompt(chain: Task[], conversation: Message[]): { prompt: string; added: string[] } {
    const added = chain
        .filter((t) => t.continues)
        .map((t) => conversation.find((m) => m.id === t.messageId)?.payload.message.trim() ?? "")
        .filter((text) => text && text !== "Continue")
        .reverse();
    return { prompt: chain[chain.length - 1]!.prompt, added };
}

// What the user typed after the command; a message without the command word counts as the argument itself
export const argOf = (message: string, command: string) => {
    const p = parseCommand(message);
    return p?.name === command ? p.arg : message.trim();
};

export const planPrompt = (task: string) =>
    `Make a plan for this task. Change no files and run no commands. Write the complete plan: the steps, the files involved and the risks. Then stop.\n\nTask: ${task}`;

export const REVIEW_PROMPT =
    "Review these uncommitted changes. Change no files. Report real problems only: bugs, security, data loss, broken behavior. For each: file and line, what goes wrong, and a fix, most serious first. Read surrounding files when you need context. If you find nothing, say so.";

export function reviewPrompt(focus: string, found: { diff: string; files: string[]; leftOut?: string[]; unreadable?: string[] }): string {
    const big = found.diff.length > DIFF_LIMIT;
    // ponytail: 300 names at most; the agent can list the rest itself
    const list = `${found.files.slice(0, 300).join("\n")}${found.files.length > 300 ? `\nand ${found.files.length - 300} more` : ""}`;
    return (
        REVIEW_PROMPT +
        (focus ? `\n\nFocus on: ${focus}` : "") +
        "\n\n" +
        (big ? `The diff is too large to include. Read these files:\n${list}` : found.diff.trim() ? found.diff : `The changes have no text diff. Changed files:\n${list}`) +
        (found.leftOut ?? []).map((f) => `\nLeft out because it was renamed from an environment file: ${f}`).join("") +
        (found.unreadable ?? []).map((f) => `\nLeft out because it couldn't be read: ${f}`).join("")
    );
}

// The diff for /code-review: the project's uncommitted changes, or without git this session's changes since its first task
export async function reviewDiff(session: { tasks: unknown[]; _id: unknown }, workspace: { _id: unknown; name: string; path: string }) {
    const found = await workingDiff(workspace.path);
    if (found) return found.diff.trim() || found.files.length || found.leftOut.length || found.unreadable.length ? found : null;
    const base = (session.tasks as StoredTask[])[0]?.base;
    if (!base) return null;
    const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, String(session._id));
    const repo = await openRepo(dirs.history, await realPath(workspace.path), String(session._id));
    const changes = await snapshotDiff(repo, base, await snapshot(repo));
    return changes.diff.trim() || changes.files.length ? changes : null;
}

// /plan: the plan goes to <agent>/<n>.plan.md and is the chat reply. Claude may record no text (ExitPlanMode without a plan), then the reply is the plan.
export async function savePlan(client: Client, reply: Message, planned: string | undefined, run: TaskRun, agent: AgentId, note = ""): Promise<Message> {
    if (reply.role !== "assistant") return reply;
    const ok = reply.payload.type === "result";
    // The note about left-out servers is in the reply but not in the plan
    const text = note && reply.payload.message.startsWith(note) ? reply.payload.message.slice(note.length) : reply.payload.message;
    const plan = planned || (ok ? text.trim() : "");
    if (!plan) return reply;
    try {
        await mkdir(join(run.dirs.session, agent), { recursive: true, mode: 0o700 });
        await writeFile(join(run.dirs.session, agent, `${String(run.n).padStart(3, "0")}.plan.md`), plan + "\n", { mode: 0o600 });
    } catch (e) {
        console.error("Couldn't save the plan:", e);
        // No sessionId: with one the UI would take it as the end of a run
        client.send({ type: "error", payload: { message: `Couldn't save the plan file: ${firstLine(e instanceof Error ? e.message : String(e))}` } });
    }
    return planned && ok ? { ...reply, payload: { ...reply.payload, message: note + planned } } : reply;
}
