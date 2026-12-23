import type { AgentId, Message, Usage } from "commons/types";
import type { AgentAdapter } from "../../adapters/index";
import { errorKind } from "../../lib/errors";
import { applyCheck, logCheck, promoteRules, rulesNote, stamp } from "../memory/rules";
import { runPolicy } from "./runAgent";
import type { TaskRun } from "./tasks";

const FOLLOW_UP_MS = 90_000;
const USAGE_FIELDS = ["durationMs", "durationApiMs", "numTurns", "costUsd", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"] as const;
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);

// Field by field; a missing field counts as absent, never as NaN
const sum = (a: Usage | undefined, b: Usage | undefined): Usage | undefined => {
    if (!a || !b) return a ?? b;
    const out: Record<string, number> = {};
    for (const f of USAGE_FIELDS) if (num(a[f]) !== undefined || num(b[f]) !== undefined) out[f] = (num(a[f]) ?? 0) + (num(b[f]) ?? 0);
    return { ...a, ...out };
};

// After a run: checks the rules file; if the agent forgot, asks it once more in the same thread. Logs the outcome.
// Runs before run.finish, so the session still counts as running. Never throws and never changes the reply's text.
export async function verifyRules(
    adapter: AgentAdapter,
    run: TaskRun,
    reply: Message,
    a: { agent: AgentId; prompt: string; cwd: string; thread?: string; model?: string; before: string; memoryDir: string; notesDir: string; readOnly: boolean; costBefore: number; onTotal: (total: number) => void; maxBudgetUsd?: number },
    signal: AbortSignal,
): Promise<void> {
    const meta = { n: run.n, agent: a.agent, at: stamp() };
    try {
        let check = await applyCheck(run.dirs.session, a.before, meta);
        let status: "checked" | "reminded" | "missed" = check.ok ? "checked" : "missed";
        const type = "type" in reply.payload ? reply.payload.type : "result";
        const spent = (reply.role === "assistant" && num(reply.payload.usage?.costUsd)) || 0;
        const budget = a.maxBudgetUsd === undefined ? undefined : a.maxBudgetUsd - spent;
        // Not on a local model: the follow-up is slow there and unreliable
        if (!check.ok && a.agent !== "local" && type === "result" && !a.readOnly && a.thread && !signal.aborted && (budget === undefined || budget > 0)) {
            // Own timer and listener, so neither fires after the follow-up has ended
            const stop = new AbortController();
            const timer = setTimeout(() => stop.abort(), FOLLOW_UP_MS);
            const onStop = () => stop.abort();
            signal.addEventListener("abort", onStop, { once: true });
            // Everything outside rules/ is denied and nobody is asked
            const { root, checkTool } = await runPolicy(adapter, run, { cwd: a.cwd, integrations: [], notesDir: a.notesDir, mode: "default", ask: async () => false });
            const result = await adapter
                .run({
                    prompt: `Your last task hasn't been checked for session rules. ${rulesNote(run.dirs.session, run.n, [], false)}\n\nThe user's message was:\n${a.prompt.slice(0, 4000)}\n\nDon't work on it again. Does it say anything that holds beyond that one task (a rule, a preference, a fact about the project)? Save that.`,
                    cwd: root,
                    resume: a.thread,
                    model: a.model,
                    mode: "acceptEdits", // Codex has no "default"; the policy above is what denies
                    skills: [],
                    integrations: [],
                    limits: { maxTurns: 8, maxBudgetUsd: budget },
                    signal: stop.signal,
                    sessionDir: run.dirs.session,
                    notesDir: a.notesDir,
                    costBefore: a.costBefore,
                    notesOnly: true,
                    onSession() {},
                    onText() {},
                    onToolUse() {},
                    checkTool,
                    onStep: run.onStep, // Codex's sandbox can also write in the project: that change must stay undoable
                    onTodos() {},
                })
                .catch((e) => (console.error(`Rules follow-up crashed: ${errorKind(e)}`), undefined))
                .finally(() => (clearTimeout(timer), signal.removeEventListener("abort", onStop)));
            if (result?.totalCostUsd !== undefined) a.onTotal(result.totalCostUsd);
            if (result?.type === "error") console.error("Rules follow-up ended with an error");
            if (reply.role === "assistant") reply.payload.usage = sum(reply.payload.usage, result?.usage);
            // A file the follow-up damaged falls back to the first check's text
            const next = await applyCheck(run.dirs.session, a.before, meta, check.text);
            // A follow-up that damaged the file leaves the first check's rows, counts and promotions as they were
            if (next.damaged) check.log.push(...next.log);
            // Text only the first check saw (an entry it cut, a damaged file) stays in the log too
            else check = { ...next, log: [...check.log.filter((l) => !next.log.includes(l)), ...next.log] };
            if (check.ok) status = "reminded";
        }
        await logCheck(run.dirs.session, meta, status, check);
        await promoteRules(a.memoryDir, check.promote);
    } catch (e) {
        console.error(`Couldn't check the session rules: ${errorKind(e)}`);
    }
}
