import type { AgentId, OutgoingMessageType } from "commons/types";
import { tasksOf } from "../chat/store";
import { metrics } from "../../lib/metrics";
import { SessionModel, WorkspaceModel } from "db/client";
import { getAdapter } from "../../adapters/index";
import { memoryNotice } from "../memory/entries";
import { importOld } from "../memory/importOld";
import { memoryWriter } from "../memory/writer";
import { projectDiff } from "../../adapters/gitRead";
import { dirsFor, readSteps } from "../memory/store";
import { sessionState } from "./tasks";
import type { Client } from "../../lib/client";

// Text for a code span: one line, no backticks
const inline = (s: string, max = 200) => "`" + s.replace(/\s+/g, " ").replace(/`/g, "'").trim().slice(0, max) + "`";

// The session's tasks and redo state; skipped if the session was deleted meanwhile
export async function sendSessionState(client: Client, sessionId: string, ns?: number[]) {
    try {
        client.broadcast({
            type: "session-updated",
            payload: await sessionState(sessionId, ns),
        });
    } catch (e) {
        console.error("Couldn't send session state:", e);
    }
}

// /status and /memory: read-only, from this session's files and this project's memory folder.
export async function sessionStatus(data: { sessionId: string; what: string }): Promise<OutgoingMessageType> {
    const session = await SessionModel.findById(data.sessionId).select("workspace agent");
    const workspace = session && (await WorkspaceModel.findById(session.workspace));
    if (!session || !workspace) throw new Error("Session not found. It may have been deleted.");
    const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, data.sessionId);
    const sessionId = data.sessionId;
    if (data.what === "metrics") {
        const rows = metrics().map((m) => `| ${m.name} | ${m.count} | ${m.p50} | ${m.p95} | ${m.max} |`);
        return { type: "notice", payload: { sessionId, title: "Metrics", text: rows.length ? ["| what | count | p50 ms | p95 ms | max ms |", "|---|---|---|---|---|", ...rows].join("\n") : "Nothing measured yet." } };
    }
    if (data.what === "diff") return { type: "notice", payload: { sessionId, title: "Changes", text: `~~~diff
${await projectDiff(workspace.path)}
~~~` } };
    if (data.what === "memory") {
        const ids = { workspaceId: String(workspace._id), sessionId };
        await importOld(dirs, ids);
        return { type: "notice", payload: { sessionId, title: "Memory", text: (await memoryNotice(ids)) || "Nothing is in the memory yet." } };
    }
    // ponytail: the files changed are counted over the newest 200 tasks
    const tasks = await tasksOf(sessionId, { last: 200 });
    const lines = [`**Provider:** ${getAdapter(session.agent as AgentId).name}`];
    const last = tasks[tasks.length - 1];
    if (!last) lines.push("No tasks yet.");
    else {
        lines.push(`**Task ${last.n}:** ${last.status}${last.reason ? ` (${inline(last.reason)})` : ""}`, inline(last.prompt));
        const done = last.todos.filter((t) => t.done).length;
        if (last.todos.length) lines.push(`**Progress:** ${done} of ${last.todos.length} todos`, ...last.todos.slice(0, 20).map((t) => `- [${t.done ? "x" : " "}] ${inline(t.text, 120)}`));
    }
    const ran = tasks.findLast((t) => t.commandRun)?.commandRun;
    if (ran) lines.push(`**Last command:** /${ran.name} on ${getAdapter(ran.provider).name}, ${ran.route === "prompt" ? "no built-in command, sent as a prompt" : `route ${ran.route}, ${ran.confirmed ? "confirmed" : "not confirmed"}${ran.proof ? ` (${ran.proof})` : ""}`}`);
    const changed = new Map<string, { added: number; removed: number }>();
    let incomplete = false;
    for (const t of tasks.filter((t) => t.status !== "undone")) {
        for (const step of await readSteps(dirs.session, t).catch(() => ((incomplete = true), []))) {
            for (const f of step.files) {
                const c = changed.get(f.path) ?? { added: 0, removed: 0 };
                changed.set(f.path, { added: c.added + f.added, removed: c.removed + f.removed });
            }
        }
    }
    const memory = await memoryWriter.status(sessionId);
    lines.push(`**Memory:** ${memory.model ?? "no model"}, ${memory.pending} task${memory.pending === 1 ? "" : "s"} waiting${memory.error ? ` (${inline(memory.error)})` : ""}`);
    lines.push(`**Files changed ${tasks[0] && tasks[0].n > 1 ? `since task ${tasks[0].n}` : "this session"}:** ${changed.size || "none"}`);
    // ponytail: 50 files at most
    for (const [f, c] of [...changed].slice(0, 50)) lines.push(`- ${inline(f, 120)} +${c.added} -${c.removed}`);
    if (changed.size > 50) lines.push(`- and ${changed.size - 50} more`);
    if (incomplete) lines.push("Some step logs couldn't be read, so this list may be incomplete.");
    return { type: "notice", payload: { sessionId, title: "Status", text: lines.join("\n\n").replace(/\n\n(- )/g, "\n$1") } };
}
