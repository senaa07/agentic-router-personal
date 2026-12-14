import { SessionModel } from "db/client";
import type { Message, ToolUse } from "commons/types";
import { createPolicy, isInside, realPath, type AgentAdapter, type EditMode, type RunIntegration, type RunResult } from "../../adapters/index";
import { errorKind } from "../../lib/errors";
import { ROOT } from "../../lib/paths";
import type { Client } from "../../lib/client";
import { askUser } from "./approvals";
import type { TaskRun } from "./tasks";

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
        skills?: string[];
        integrations: RunIntegration[];
        note?: string; // servers left out for lack of a sign-in; shown at the start of the reply
        limits: { maxTurns?: number; maxBudgetUsd?: number };
        context?: string;
        memoryDir: string; // canonical
        onPlan?: (plan: string) => void;
        started: { value: boolean }; // set when adapter.run was really called
    },
    controller: AbortController,
): Promise<Message> {
    const tools: ToolUse[] = [];
    // Everything streamed to the client; kept as the reply if the user stops the run
    let streamed = "";
    const root = await realPath(opts.cwd);
    const readOnlyRoots = await Promise.all(
        [
            ...adapter.readOnlyPaths(opts.integrations),
            run.dirs.session,
        ].map(realPath),
    );
    const checkTool = createPolicy({
        root,
        readOnlyRoots,
        writableRoots: [opts.memoryDir],
        // When AgenticRouter itself is the workspace, its history and checkpoints are inside it
        protectedRoots: isInside(root, await realPath(ROOT)) ? [await realPath(ROOT)] : [],
        mode: opts.mode,
        onPlan: opts.onPlan,
        trustedServers: new Set(
            opts.integrations.filter((i) => i.trusted).map((i) => i.name),
        ),
        ask: (call, signal) =>
            askUser(client, sessionId, call, signal, controller.signal),
    });

    const { note, ...ctxOpts } = opts;
    const onText = (text: string) => {
        if (controller.signal.aborted) return; // nothing more shows after Stop
        streamed += text;
        client.send({
            type: "text-delta",
            payload: { sessionId, text },
        });
    };
    let result: RunResult;
    try {
        // Servers left out for lack of a sign-in: said the same way for every agent
        if (note) onText(note);
        // Stop pressed before the agent started: don't start it
        if (!controller.signal.aborted) opts.started.value = true;
        result = controller.signal.aborted
            ? { type: "stopped", message: "" }
            : await adapter.run({
            ...ctxOpts,
            cwd: root,
            signal: controller.signal,
            sessionDir: run.dirs.session,
            onSession: (agentSessionId) => {
                // updateOne, not session.save(): save() throws if the session was deleted mid-run
                SessionModel.updateOne(
                    { _id: sessionId },
                    { $set: { [`threads.${adapter.id}`]: agentSessionId } },
                ).catch((e) =>
                    console.error("Couldn't save the thread id:", e),
                );
            },
            onText,
            onToolUse: (tool) => {
                tools.push(tool);
                client.send({
                    type: "tool-use",
                    payload: { sessionId, tool },
                });
            },
            checkTool,
            onStep: run.onStep,
            onTodos: run.onTodos,
        });
    } catch (e) {
        // Adapters shouldn't throw; this keeps a buggy one from hanging the UI
        console.error(`${adapter.name} adapter threw: ${errorKind(e)}`);
        const reason = (e instanceof Error ? e.message : String(e)).split(
            "\n",
        )[0];
        result = { type: "error", message: `The agent crashed: ${reason}` };
    }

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
