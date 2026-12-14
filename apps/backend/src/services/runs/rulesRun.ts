import type { AgentId, Message, Usage } from "commons/types";
import type { AgentAdapter, EditMode } from "../../adapters/index";
import { errorKind } from "../../lib/errors";
import { applyCheck, logCheck, promoteRules, rulesNote } from "../memory/rules";
import { runPolicy } from "./runAgent";
import type { TaskRun } from "./tasks";

const sum = (a: Usage | undefined, b: Usage | undefined): Usage | undefined =>
    a && b
        ? { ...a, durationMs: a.durationMs + b.durationMs, durationApiMs: a.durationApiMs + b.durationApiMs, numTurns: a.numTurns + b.numTurns, inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheCreationTokens: a.cacheCreationTokens + b.cacheCreationTokens, ...(a.costUsd !== undefined && b.costUsd !== undefined && { costUsd: a.costUsd + b.costUsd }) }
        : (a ?? b);

// After a run: checks the rules file; if the agent forgot, asks it once more in the same thread. Logs the outcome.
// Runs before run.finish, so the session still counts as running. Never throws and never changes the reply's text.
export async function verifyRules(
    adapter: AgentAdapter,
    run: TaskRun,
    reply: Message,
    a: { agent: AgentId; cwd: string; thread?: string; model?: string; before: string; memoryDir: string; notesDir: string; mode: EditMode; limits: { maxBudgetUsd?: number } },
    signal: AbortSignal,
): Promise<void> {
    const at = new Date().toLocaleString("sv").slice(0, 16);
    const meta = { n: run.n, agent: a.agent, at };
    try {
        let check = await applyCheck(run.dirs.session, a.before, meta);
        let status: "checked" | "reminded" | "missed" = check.ok ? "checked" : "missed";
        const type = "type" in reply.payload ? reply.payload.type : "result";
        if (!check.ok && type === "result" && a.mode !== "plan" && a.thread && !signal.aborted) {
            // Only rules/ and the memory may change; everything else is denied and nobody is asked
            const { root, checkTool } = await runPolicy(adapter, run, { cwd: a.cwd, integrations: [], memoryDir: a.memoryDir, notesDir: a.notesDir, mode: "default", ask: async () => false });
            const result = await adapter
                .run({
                    prompt: "Your last task hasn't been checked for session rules. " + rulesNote(run.dirs.session, run.n, [], false),
                    cwd: root,
                    resume: a.thread,
                    model: a.model,
                    mode: "default",
                    skills: [],
                    integrations: [],
                    limits: { maxTurns: 8, maxBudgetUsd: a.limits.maxBudgetUsd },
                    signal,
                    sessionDir: run.dirs.session,
                    memoryDir: a.memoryDir,
                    notesDir: a.notesDir,
                    onSession() {},
                    onText() {},
                    onToolUse() {},
                    checkTool,
                    onStep: run.onStep, // Codex's sandbox can also write in the project: that change must stay undoable
                    onTodos() {},
                })
                .catch((e) => (console.error(`Rules follow-up crashed: ${errorKind(e)}`), undefined));
            if (result?.type === "error") console.error("Rules follow-up ended with an error");
            if (reply.role === "assistant") reply.payload.usage = sum(reply.payload.usage, result?.usage);
            check = await applyCheck(run.dirs.session, a.before, meta);
            if (check.ok) status = "reminded";
        }
        await logCheck(run.dirs.session, meta, status, check);
        await promoteRules(a.memoryDir, check.promote);
    } catch (e) {
        console.error(`Couldn't check the session rules: ${errorKind(e)}`);
    }
}
