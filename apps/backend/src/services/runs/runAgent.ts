import { SessionModel } from "db/client";
import type { Effort, Message, ToolUse } from "commons/types";
import { createPolicy, isInside, realPath, type AgentAdapter, type EditMode, type RunContext, type RunIntegration, type RunResult } from "../../adapters/index";
import { errorKind } from "../../lib/errors";
import { ROOT } from "../../lib/paths";
import type { Client } from "../../lib/client";
import { askUser } from "./approvals";
import { addText, addTool, flush } from "../chat/live";
import { record } from "../../lib/metrics";
import type { TaskRun } from "./tasks";

// The checkTool() of a run: the workspace is the only place it may write
export async function runPolicy(adapter: AgentAdapter, run: TaskRun, a: { cwd: string; integrations: RunIntegration[]; mode: EditMode; onPlan?: (plan: string) => void; review?: boolean; ask: Parameters<typeof createPolicy>[0]["ask"] }) {
    const root = await realPath(a.cwd);
    return {
        root,
        checkTool: createPolicy({
            root,
            readOnlyRoots: await Promise.all([...adapter.readOnlyPaths(a.integrations), run.dirs.session].map(realPath)),
            writableRoots: [],
            // When AgenticRouter itself is the workspace, its history and checkpoints are inside it
            protectedRoots: isInside(root, await realPath(ROOT)) ? [await realPath(ROOT)] : [],
            mode: a.mode,
            planDir: adapter.planDir,
            onPlan: a.onPlan,
            review: a.review,
            trustedServers: new Set(a.integrations.filter((i) => i.trusted).map((i) => i.name)),
            ask: a.ask,
        }),
    };
}

// Runs any agent through its adapter and always resolves to a message: the reply, or
// an error saying why the run failed. Never throws, so the UI never hangs on "Working...".
// Agent-neutral: the adapter reports text / tool use / its session id through the
// context, and every tool call goes through the shared policy (sandbox + edit mode).
export async function runAgent(
    client: Client,
    adapter: AgentAdapter,
    sessionId: string,
    run: TaskRun,
    opts: {
        prompt: string;
        cwd: string;
        resume?: string;
        model?: string;
        mode: EditMode;
        effort?: Effort;
        onGoal?: RunContext["onGoal"];
        skills?: string[];
        integrations: RunIntegration[];
        note?: string; // servers left out for lack of a sign-in; shown at the start of the reply
        limits: { maxTurns?: number; maxBudgetUsd?: number };
        context?: string;
        onPlan?: (plan: string) => void;
        command?: RunContext["command"];
        review?: boolean; // a /code-review: git reads run in plan mode
        costBefore?: number; // the thread's running total cost before this run
        started: { value: boolean; thread?: string; total?: number; proof?: string; route?: "prompt"; delivered?: boolean; compacted?: boolean }; // value: set when adapter.run was really called; thread: the id the adapter reported for a new thread; total: the thread's running total cost after the run
    },
    controller: AbortController,
): Promise<Message> {
    const tools: ToolUse[] = [];
    // Everything streamed to the client; kept as the reply if the user stops the run
    let streamed = "";
    const { root, checkTool } = await runPolicy(adapter, run, {
        ...opts,
        ask: (call, signal) => askUser(client, sessionId, call, signal, controller.signal),
    });

    const { note, ...ctxOpts } = opts;
    const onText = (text: string) => {
        if (controller.signal.aborted) return; // nothing more shows after Stop
        if (asked) record("first token", performance.now() - asked);
        asked = 0;
        streamed += text;
        addText(sessionId, text);
    };
    let result: RunResult;
    let asked = 0; // when the model was asked, until its first piece of text
    try {
        // Servers left out for lack of a sign-in: said the same way for every agent
        if (note) onText(note);
        // Stop pressed before the agent started: don't start it
        if (!controller.signal.aborted) opts.started.value = true;
        asked = performance.now();
        result = controller.signal.aborted
            ? { type: "stopped", message: "" }
            : await adapter.run({
            ...ctxOpts,
            cwd: root,
            signal: controller.signal,
            sessionDir: run.dirs.session,
            onSession: (agentSessionId) => {
                opts.started.thread = agentSessionId;
                // updateOne, not session.save(): save() throws if the session was deleted mid-run
                SessionModel.updateOne(
                    { _id: sessionId },
                    { $set: { [`threads.${adapter.id}`]: agentSessionId, [`costTotals.${adapter.id}`]: 0 } }, // a new thread starts counting again
                ).catch((e) =>
                    console.error("Couldn't save the thread id:", e),
                );
            },
            onText,
            onToolUse: (tool) => {
                tools.push(tool);
                addTool(sessionId, tool);
            },
            // Once allowed (after the user answered, if asked): the state right before the tool, so that what the user or
            // another chat did until now isn't taken for this chat's
            checkTool: async (call, signal) => {
                const decision = await checkTool(call, signal);
                if (call.id && decision.decision !== "deny" && call.kind !== "read" && call.kind !== "plan") await run.onToolStart(call.id);
                return decision;
            },
            onToolStart: (id, paths) => run.onToolStart(id, true, paths),
            onStep: run.onStep,
            onTodos: run.onTodos,
        });
        opts.started.total = result.totalCostUsd;
        opts.started.proof = result.proof;
        opts.started.route = result.route;
        opts.started.delivered = result.delivered;
        opts.started.compacted = result.compacted;
    } catch (e) {
        // Adapters shouldn't throw; this keeps a buggy one from hanging the UI
        console.error(`${adapter.name} adapter threw: ${errorKind(e)}`);
        const reason = (e instanceof Error ? e.message : String(e)).split(
            "\n",
        )[0];
        result = { type: "error", message: `The agent crashed: ${reason}` };
    }

    flush(sessionId); // the last words go out before the answer
    return {
        id: crypto.randomUUID(),
        role: "assistant",
        payload: {
            type: result.type,
            // Stopped: what was streamed already starts with the note. Otherwise it goes in front, so it stays in the saved reply
            message: result.type === "stopped" ? streamed : (note ?? "") + result.message,
            tools,
            usage: result.usage,
        },
    };
}
