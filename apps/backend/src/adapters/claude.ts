import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
    forkSession,
    query,
    type McpServerConfig,
    type Options,
    type Query,
    type SdkPluginConfig,
    type SDKAssistantMessage,
    type SDKResultMessage,
    type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ModelOption, SkillInfo, Todo, Usage } from "commons/types";
import { getApiKey } from "../services/settings/settings";
import { errorKind } from "../lib/errors";
import type {
    AgentAdapter,
    RunContext,
    RunIntegration,
    RunResult,
    Step,
    ToolCall,
} from "./types";
import { LOCAL_PROOF } from "commons/types";
import { replyText } from "./reply";

// Claude Code, via the Claude Agent SDK. The only file that calls query().

// Bash runs in the SDK's OS sandbox (Seatbelt on macOS): commands can only write inside
// the workspace, and can't read these credential folders
const SANDBOX = {
    enabled: true,
    // No sandbox on this machine -> the run fails, rather than running unconfined
    failIfUnavailable: true,
    // The agent can't ask to run a command outside the sandbox
    allowUnsandboxedCommands: false,
    filesystem: {
        denyRead: [
            "~/.ssh",
            "~/.aws",
            "~/.gnupg",
            "~/.kube",
            "~/.docker",
            "~/.config/gh",
        ],
    },
};

// The CLI's environment. With an Anthropic key in Settings it's used instead of the
// Claude Code login. `env` REPLACES the process environment, hence the spread.
async function claudeEnv(): Promise<Options["env"]> {
    const key = await getApiKey("anthropic");
    return key ? { ...process.env, ANTHROPIC_API_KEY: key } : undefined;
}

// Runs fn against a CLI session that never gets a prompt, so there's no API call:
// used to read models, skills, MCP status and the account. The session is always closed.
async function withIdleQuery<T>(
    options: Options,
    fn: (q: Query) => Promise<T>,
): Promise<T> {
    const idle: AsyncIterable<SDKUserMessage> = {
        async *[Symbol.asyncIterator]() {
            await new Promise(() => {});
        },
    };
    const q = query({
        prompt: idle,
        options: { env: await claudeEnv(), ...options },
    });
    try {
        return await fn(q);
    } finally {
        q.close();
    }
}

// SDK options for a session's integrations. They're added on top of the user's own
// ~/.claude servers and plugins (the SDK still loads settings files).
function toSdkOptions(integrations: RunIntegration[]) {
    const mcpServers: Record<string, McpServerConfig> = {};
    const plugins: SdkPluginConfig[] = [];
    for (const { name, config: c } of integrations) {
        if (c.kind === "plugin") {
            plugins.push({ type: "local", path: c.path });
        } else if (c.kind === "stdio") {
            mcpServers[name] = {
                type: "stdio",
                command: c.command,
                args: c.args,
                // ?? {}: records saved before the schema kept empty objects
                env: c.env ?? {},
            };
        } else {
            mcpServers[name] = {
                type: c.kind,
                url: c.url,
                headers: c.headers ?? {},
            };
        }
    }
    return { mcpServers, plugins };
}

const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const TODO_TOOLS = ["TodoWrite", "TaskCreate", "TaskUpdate"];
const READ_TOOLS = ["Read", "Glob", "Grep", "LS"];

// Claude's tool call -> the neutral ToolCall the policy and approval cards use
function toToolCall(name: string, input: Record<string, unknown>): ToolCall {
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const lines = (prefix: string, v: unknown) =>
        (str(v) ?? "")
            .split("\n")
            .map((l) => prefix + l)
            .join("\n");
    const truncate = (s?: string) =>
        s && s.length > 2000 ? s.slice(0, 2000) + "\n…" : s;

    // Paths it reads or writes. Glob's pattern can itself be absolute ("/etc/**").
    const paths = [
        str(input.file_path),
        str(input.notebook_path),
        str(input.path),
    ].filter((p): p is string => !!p);
    if (name === "Glob") {
        const pattern = str(input.pattern);
        // The fixed part of an absolute pattern: "/etc/**/*.conf" -> "/etc"
        if (pattern && /^[~/]/.test(pattern))
            paths.push(
                pattern.split(/[*?[{]/)[0]!.replace(/\/[^/]*$/, "") || "/",
            );
    }

    const base = { name, file: paths[0] };
    if (EDIT_TOOLS.includes(name))
        return {
            ...base,
            kind: "edit",
            paths,
            detail: truncate(
                name === "Edit"
                    ? `${lines("- ", input.old_string)}\n${lines("+ ", input.new_string)}`
                    : (str(input.content) ?? JSON.stringify(input, null, 2)),
            ),
        };
    if (READ_TOOLS.includes(name)) return { ...base, kind: "read", paths };
    if (name === "Bash")
        return {
            ...base,
            kind: "command",
            paths: [],
            detail: truncate(str(input.command)),
        };
    if (name === "ExitPlanMode")
        return {
            ...base,
            kind: "plan",
            paths: [],
            detail: truncate(str(input.plan)),
            plan: str(input.plan),
        };
    const detail = truncate(JSON.stringify(input, null, 2));
    // MCP tools are named mcp__<server>__<tool>
    if (name.startsWith("mcp__"))
        return {
            ...base,
            kind: "mcp",
            paths: [],
            mcpServer: name.slice(5).split("__")[0],
            detail,
        };
    return { ...base, kind: "other", paths: [], detail };
}

const asObject = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" ? (v as Record<string, unknown>) : {};

// A finished tool call -> a Step. tool_response is `unknown`, so nothing is assumed of it.
function toStep(
    name: string,
    input: Record<string, unknown>,
    response: { ok: true; value: unknown } | { ok: false; error: string },
): Step {
    const call = toToolCall(name, input);
    const step: Step = {
        name: call.name,
        kind: call.kind,
        file: call.file,
        ok: response.ok,
        ...(call.kind === "edit" && { paths: call.paths }),
    };
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    if (call.kind === "command") {
        step.command =
            typeof input.command === "string" ? input.command : undefined; // uncut
        if (response.ok) {
            const r = asObject(response.value);
            // A call that hasn't finished has no exit code
            const note = r.backgroundTaskId
                ? "[still running in the background]"
                : r.timedOutAfterMs
                  ? "[timed out, still running in the background]"
                  : r.interrupted === true
                    ? "[interrupted]"
                    : str(r.returnCodeInterpretation)
                      ? `[${str(r.returnCodeInterpretation)}]`
                      : "";
            step.output =
                (note ? note + "\n" : "") + str(r.stdout) + str(r.stderr);
            if (r.interrupted === true) step.ok = false;
            if (!note) step.exitCode = 0;
        }
    }
    if (!response.ok) {
        step.output = response.error;
        const code =
            call.kind === "command" && /exit code (\d+)/i.exec(response.error);
        if (code) step.exitCode = Number(code[1]);
    }
    return step;
}

// One of Claude's commands as the app keeps it: its own ones are marked, with the argument hint and the other names
export const commandInfo = ({ name, description, argumentHint, aliases, builtin }: { name: string; description: string; argumentHint?: string; aliases?: string[]; builtin?: boolean }): SkillInfo => ({
    name,
    description,
    ...(builtin && { builtin }),
    ...(argumentHint && { argumentHint }),
    ...(aliases?.length && { aliases }),
});

// What a local command printed: a plain user message with tagged text
export function localOutput(content: string) {
    const out = { stdout: [] as string[], stderr: [] as string[] };
    for (const [, tag, text] of content.matchAll(/<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/g)) out[tag as "stdout" | "stderr"].push(text!.trim());
    return out;
}
// A run that ended with no reply text: what the command printed, its failure as an error, or a plain statement.
// worked: there is a sign that it did something (its proof, a plan, a tool call), so silence is no error
export function noTextReply(local: { stdout: string[]; stderr: string[] }, worked = false): { type: "result" | "error"; message: string } {
    const stdout = local.stdout.join("\n\n");
    if (refusedByClaude(stdout)) return { type: "error", message: stdout };
    if (stdout) return { type: "result", message: stdout };
    const stderr = local.stderr.join("\n\n");
    return { type: worked && !stderr ? "result" : "error", message: stderr || "Claude Code finished without any text." };
}

// Claude lists commands it then refuses: the whole reply is "/x isn't available ..." and it ran nothing
export const refusedByClaude = (text: string) => /^\/[\w:.-]+ isn't available\b[^\n]*$/.test(text.trim());

// Claude's own commands the adapter's map names: the live list isn't read for them, so the mark comes from here
const OWN_BUILTIN = ["usage", "goal"];
// What Claude Code itself writes (not the model): an assistant message with this model. An API error is one too, but carries `error`.
export const syntheticAnswer = (event: { message: { model?: string; content?: unknown }; error?: unknown }) =>
    event.message.model === "<synthetic>" && !event.error && Array.isArray(event.message.content)
        ? event.message.content.map((b) => (b?.type === "text" ? String(b.text) : "")).join("").trim()
        : "";

// total_cost_usd is the running total of a resumed thread; a total below the earlier one means the count started again
export const runCost = (total: number, before = 0) => (total >= before ? total - before : total);

function toUsage(
    result: SDKResultMessage,
    lastCall: SDKAssistantMessage["message"] | undefined,
    costBefore = 0, // the thread's total before this run
): Usage {
    const u = result.usage;
    // modelUsage is keyed by model; prefer the main thread's model, else the first entry
    const model = lastCall?.model;
    const modelInfo =
        (model && result.modelUsage[model]) ||
        Object.values(result.modelUsage)[0];
    const last = lastCall?.usage;
    return {
        durationMs: result.duration_ms,
        durationApiMs: result.duration_api_ms,
        numTurns: result.num_turns,
        costUsd: runCost(result.total_cost_usd, costBefore),
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens,
        cacheCreationTokens: u.cache_creation_input_tokens,
        model,
        // Prompt size of the last call. Its output_tokens isn't used: the assistant event
        // carries the stream-start snapshot, where output is still ~1
        contextTokens: last
            ? last.input_tokens +
              (last.cache_creation_input_tokens ?? 0) +
              (last.cache_read_input_tokens ?? 0)
            : undefined,
        contextWindow: modelInfo?.contextWindow,
    };
}

// The SDK's model list. Fetched once and cached; a failed fetch is retried on the next call.
// Keyed by the API key in use: which models are offered depends on the account.
let modelsPromise: Promise<ModelOption[]> | null = null;
let modelsForKey: string | undefined;

export const claudeAdapter: AgentAdapter = {
    id: "claude",
    name: "Claude Code",
    capabilities: {
        skills: true,
        skillFilter: true,
        integrations: true,
        modes: ["default", "acceptEdits", "plan"],
    },
    // The rest of the commands Claude lists (skills, plugin commands) are run as typed
    commands: { "code-review": "command", compact: "command", plan: "mode", side: "command", goal: "command", usage: "command" },
    // Its plan mode writes the plan here; a plansDirectory outside the project is ignored
    planDir: join(homedir(), ".claude", "plans"),
    skillDir: (cwd, name) => join(cwd, ".claude", "skills", name),

    // The SDK ships its own CLI binary, so there's nothing to install
    available: async () => ({ ok: true }),

    async listModels() {
        const key = await getApiKey("anthropic");
        if (key !== modelsForKey) {
            modelsPromise = null;
            modelsForKey = key;
        }
        modelsPromise ??= withIdleQuery({}, async (q) => {
            const models = await q.supportedModels();
            return models.map(({ value, displayName, description }) => ({
                value,
                displayName,
                description,
            }));
        }).catch((e) => {
            modelsPromise = null;
            throw e;
        });
        return modelsPromise;
    },

    // Every command Claude lists in this folder, its own and skills (plugins' too); builtin says which. The skills picker leaves the builtin ones out
    async listCommands(cwd, integrations) {
        const commands = await withIdleQuery(
            { cwd, plugins: toSdkOptions(integrations).plugins },
            (q) => q.supportedCommands(),
        );
        return commands
            .map(commandInfo)
            .sort((a, b) => a.name.localeCompare(b.name));
    },

    async fork({ cwd, thread }) {
        return (await forkSession(thread, { dir: cwd })).sessionId;
    },

    async test(integration, cwd) {
        const c = integration.config;
        if (c.kind === "plugin") {
            // A plugin is a folder with .claude-plugin/plugin.json
            const manifest = join(c.path, ".claude-plugin", "plugin.json");
            const ok = !!(await stat(manifest).catch(() => null));
            return {
                ok,
                status: ok ? "found" : "failed",
                error: ok ? undefined : `No plugin manifest at ${manifest}`,
            };
        }
        // Start just this server and ask the SDK how it went
        const status = await withIdleQuery(
            { mcpServers: toSdkOptions([integration]).mcpServers, ...(cwd && { cwd }) },
            async (q) => {
                for (let i = 0; i < 30; i++) {
                    const s = (await q.mcpServerStatus()).find(
                        (s) => s.name === integration.name,
                    );
                    if (s && s.status !== "pending") return s;
                    await new Promise((r) => setTimeout(r, 500));
                }
                return { status: "failed", error: "Timed out connecting" };
            },
        );
        return {
            ok: status.status === "connected",
            status: status.status,
            error: status.error,
        };
    },

    async account() {
        const info = await withIdleQuery({}, (q) => q.accountInfo());
        if (info.apiKeySource && info.apiKeySource !== "none")
            return {
                ok: true,
                message: `Using an API key (${info.apiKeySource}).`,
            };
        if (info.email || info.subscriptionType)
            return {
                ok: true,
                message: `Signed in with Claude Code${info.email ? ` as ${info.email}` : ""}${info.subscriptionType ? ` (${info.subscriptionType})` : ""}.`,
            };
        return {
            ok: false,
            message:
                "Not signed in. Add an Anthropic API key, or run `claude` in a terminal and /login.",
        };
    },

    // Skill/plugin folders: their instructions often point at files bundled next to them
    readOnlyPaths: (integrations) => [
        "~/.claude/skills",
        "~/.claude/plugins",
        ...toSdkOptions(integrations).plugins.map((p) => p.path),
    ],

    run: (ctx) => runClaude(ctx, { env: claudeEnv }),
};

type Speed = Pick<Usage, "tokensPerSecond" | "firstTokenMs">;

// The model's speed, from the stream's events. The rate is each request's output tokens over the time from its
// first to its last token, summed; thinking counts as tokens. A tiny output says nothing, so it gets no rate
export function speedMeter(now = () => performance.now()) {
    let sent: number | undefined; // the first request
    let first: number | undefined; // the first token of the run
    let from: number | undefined; // this request's first token
    let to = 0;
    let tokens = 0;
    let ms = 0;
    return {
        start: () => void (sent ??= now()),
        event(e: { type: string; usage?: { output_tokens?: number | null } }) {
            if (e.type === "message_start") from = undefined;
            else if (e.type === "content_block_delta") {
                to = now();
                from ??= to;
                first ??= to;
            } else if (e.type === "message_delta" && from !== undefined && to > from) {
                tokens += e.usage?.output_tokens ?? 0;
                ms += to - from;
                from = undefined;
            }
        },
        result: (): Speed => ({
            ...(tokens >= 16 && ms >= 100 && { tokensPerSecond: Math.round((tokens / ms) * 10_000) / 10 }),
            ...(sent !== undefined && first !== undefined && { firstTokenMs: Math.round(first - sent) }),
        }),
    };
}

// What differs when Claude's agent runs on another model server (local.ts)
export type Backend = {
    denyRead?: string[]; // more that commands may not read
    env(): Promise<Options["env"]>;
    options?: Options; // on top of Claude's
    timed?: boolean; // measure the model's speed
    usage?(usage: Usage, speed: Speed): Usage; // corrects what the CLI assumed about the model
};

export async function runClaude(ctx: RunContext, backend: Backend): Promise<RunResult> {
    const found: { proof?: string; compacted?: boolean } = {};
    const result = await runQuery(ctx, found, backend);
    // A side question ran in a copy: its cost total and what it was told are not the session's thread's
    if (ctx.command?.name === "side") return { ...result, totalCostUsd: undefined, delivered: false, ...(found.proof && { proof: found.proof }) };
    return { ...result, ...(found.proof && { proof: found.proof }), ...(found.compacted && { compacted: true }) };
}

// found.proof: the provider's own signal that the command ran
async function runQuery(ctx: RunContext, found: { proof?: string; compacted?: boolean }, backend: Backend): Promise<RunResult> {
    {
        // The latest API call; its usage is the context size, since result.usage sums all turns
        let lastCall: SDKAssistantMessage["message"] | undefined;
        let wroteText = false;
        let usedTools = false;
        let synthetic = false; // Claude Code answered in its own words: a built-in command ran
        const own = !!ctx.command && (ctx.command.builtin || OWN_BUILTIN.includes(ctx.command.name));
        const local = { stdout: [] as string[], stderr: [] as string[] }; // what a local command printed
        const reply = replyText([ctx.sessionDir]);
        const side = ctx.command?.name === "side" && !!ctx.resume;
        const { mcpServers, plugins } = toSdkOptions(ctx.integrations);

        // ctx.signal is the user's Stop. It isn't passed to the SDK: the SDK's own abort
        // shuts down gracefully (~2s, the stream keeps going). interrupt() cancels the
        // in-flight API call at once; abort stays as the fallback if the CLI doesn't answer.
        const sdkAbort = new AbortController();

        // This run's todo list (per run: runs happen side by side). TodoWrite replaces it;
        // TaskCreate/TaskUpdate edit one entry by the task's id.
        const todos = new Map<string, Todo>();
        const sendTodos = () =>
            ctx.onTodos([...todos.values()].map((t) => ({ ...t })));
        // Calls the policy refused never ran, so they aren't steps
        const denied = new Set<string>();
        // Todo tools update the list instead of being steps. True if it was one.
        const trackTodos = (
            name: string,
            input: Record<string, unknown>,
            response: unknown,
        ) => {
            if (name === "TodoWrite") {
                todos.clear();
                const list = Array.isArray(input.todos) ? input.todos : [];
                // ponytail: ids are indexes, so mixing TodoWrite and TaskCreate in one run can collide
                list.forEach((t, i) => {
                    const o = asObject(t);
                    todos.set(String(i), {
                        text: String(o.content ?? ""),
                        done: o.status === "completed",
                    });
                });
            } else if (name === "TaskCreate") {
                const id = asObject(asObject(response).task).id;
                if (id === undefined || id === null) return true;
                todos.set(String(id), {
                    text: String(input.subject ?? ""),
                    done: false,
                });
            } else if (name === "TaskUpdate") {
                const id = String(input.taskId);
                const t = todos.get(id);
                // ponytail: a task made in an earlier run is unknown here; ignored, so a
                // partial list never replaces the saved one
                if (!t || asObject(response).success === false) return true;
                if (input.status === "deleted") todos.delete(id);
                else {
                    if (typeof input.subject === "string")
                        t.text = input.subject;
                    if (typeof input.status === "string")
                        t.done = input.status === "completed";
                }
            } else return false;
            sendTodos();
            return true;
        };

        const q = query({
            // /side asks the question in a copy of the thread: nothing is saved, the session's thread stays as it was
            prompt: side ? ctx.command!.args + ctx.command!.extra : ctx.prompt,
            options: {
                cwd: ctx.cwd,
                ...(side && { forkSession: true, persistSession: false }),
                ...(ctx.effort && { effort: ctx.effort }),
                // Run without asking. Read-only only: anything listed here skips the
                // permission flow, so Edit/Write/Bash must not be, or they'd never ask
                allowedTools: ["Read", "Glob", "Grep"],
                resume: ctx.resume,
                // ExitPlanMode is offered only with this. The hook above decides first; what still reaches it is refused, as in a run without it
                canUseTool: async () => ({ behavior: "deny" as const, message: "Nothing here is approved without the user." }),
                model: ctx.model,
                maxTurns: ctx.limits.maxTurns,
                maxBudgetUsd: ctx.limits.maxBudgetUsd,
                // The app keeps the one memory: Claude's own auto memory stays off
                env: { ...((await backend.env()) ?? process.env), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
                permissionMode: ctx.mode,
                skills: ctx.skills,
                mcpServers,
                plugins,
                // Every tool call goes through the shared policy in a PreToolUse hook, not
                // canUseTool: allow rules in the user's ~/.claude/settings.json (e.g. "Write",
                // "Bash(*)") approve tools before canUseTool is asked, but hooks run first
                hooks: {
                    PreToolUse: [
                        {
                            hooks: [
                                async (input, _id, { signal }) => {
                                    if (input.hook_event_name !== "PreToolUse")
                                        return {};
                                    const call = toToolCall(
                                        input.tool_name,
                                        (input.tool_input ?? {}) as Record<
                                            string,
                                            unknown
                                        >,
                                    );
                                    // Todo tools change no file and aren't reported as steps
                                    if (!TODO_TOOLS.includes(input.tool_name)) call.id = input.tool_use_id;
                                    const result = await ctx.checkTool(call, signal);
                                    if (result.decision === "deny")
                                        denied.add(input.tool_use_id);
                                    if (result.decision === "pass") return {};
                                    return {
                                        hookSpecificOutput: {
                                            hookEventName: "PreToolUse",
                                            permissionDecision: result.decision,
                                            permissionDecisionReason:
                                                result.decision === "deny"
                                                    ? result.reason
                                                    : undefined,
                                            // An approved plan still goes to canUseTool, which refuses; the input given back counts as approved
                                            ...(result.decision === "allow" && input.tool_name === "ExitPlanMode" && { updatedInput: (input.tool_input ?? {}) as Record<string, unknown> }),
                                        },
                                    };
                                },
                            ],
                        },
                    ],
                    PostToolUse: [
                        {
                            hooks: [
                                async (input) => {
                                    if (
                                        input.hook_event_name !==
                                            "PostToolUse" ||
                                        denied.has(input.tool_use_id)
                                    )
                                        return {};
                                    const args = asObject(input.tool_input);
                                    if (
                                        !trackTodos(
                                            input.tool_name,
                                            args,
                                            input.tool_response,
                                        )
                                    )
                                        await ctx.onStep(
                                            { ...toStep(input.tool_name, args, {
                                                ok: true,
                                                value: input.tool_response,
                                            }), id: input.tool_use_id },
                                        );
                                    return {};
                                },
                            ],
                        },
                    ],
                    PostToolUseFailure: [
                        {
                            hooks: [
                                async (input) => {
                                    if (
                                        input.hook_event_name !==
                                            "PostToolUseFailure" ||
                                        denied.has(input.tool_use_id)
                                    )
                                        return {};
                                    const args = asObject(input.tool_input);
                                    // A failed todo call changed nothing, and isn't a step either
                                    if (!TODO_TOOLS.includes(input.tool_name))
                                        await ctx.onStep(
                                            { ...toStep(input.tool_name, args, {
                                                ok: false,
                                                error: String(input.error),
                                            }), id: input.tool_use_id },
                                        );
                                    return {};
                                },
                            ],
                        },
                    ],
                    // A different command than the one resolved is blocked; the right one is the proof
                    ...(ctx.command && {
                        UserPromptExpansion: [
                            {
                                hooks: [
                                    async (input) => {
                                        if (input.hook_event_name !== "UserPromptExpansion") return {};
                                        // A mode's text is the user's own: it must not turn into a command
                                        if (ctx.command!.route === "mode" || input.command_name.toLowerCase() !== ctx.command!.name.toLowerCase())
                                            return { decision: "block" as const, reason: `Expected /${ctx.command!.name}, not /${input.command_name}.` };
                                        found.proof = "UserPromptExpansion";
                                        return {};
                                    },
                                ],
                            },
                        ],
                    }),
                    ...(ctx.context && {
                        UserPromptSubmit: [
                            {
                                hooks: [
                                    async () => ({
                                        hookSpecificOutput: {
                                            hookEventName:
                                                "UserPromptSubmit" as const,
                                            additionalContext: ctx.context,
                                        },
                                    }),
                                ],
                            },
                        ],
                    }),
                },
                abortController: sdkAbort,
                // Replaces a sandbox given in `settings`, so a backend's own paths go in here
                sandbox: {
                    ...SANDBOX,
                    filesystem: {
                        denyRead: [...SANDBOX.filesystem.denyRead, ...(backend.denyRead ?? [])],
                        allowWrite: [],
                    },
                },
                // Emits the API's raw SSE events as "stream_event", for live text
                includePartialMessages: true,
                ...backend.options,
            },
        });
        let fallback: ReturnType<typeof setTimeout> | undefined;
        const onStop = () => {
            q.interrupt().catch(() => sdkAbort.abort());
            fallback = setTimeout(() => sdkAbort.abort(), 3000);
        };
        ctx.signal.addEventListener("abort", onStop, { once: true });
        // An abort during the awaits above never fires the listener
        if (ctx.signal.aborted) onStop();
        const stopped: RunResult = { type: "stopped", message: "" };
        const meter = backend.timed ? speedMeter() : undefined;

        try {
            for await (const event of q) {
                if (event.type === "stream_event" && !event.parent_tool_use_id) meter?.event(event.event);
                if (event.type === "system" && event.subtype === "init") {
                    meter?.start(); // the CLI is up: the first request goes out now
                    if (!ctx.resume) ctx.onSession(event.session_id);
                    if (side && event.session_id !== ctx.resume) found.proof = "forked thread";
                    if (ctx.command?.route === "mode" && event.permissionMode === "plan") found.proof = "permissionMode plan";
                } else if (event.type === "system" && event.subtype === "compact_boundary") {
                    // An automatic compact in another command's run proves nothing
                    if (ctx.command?.name === "compact") found.proof = "compact_boundary";
                    found.compacted = true;
                } else if (
                    event.type === "stream_event" &&
                    !event.parent_tool_use_id // subagents' text isn't part of the reply
                ) {
                    const e = event.event;
                    // A later turn's text block: separate it from the previous turn's text
                    if (
                        e.type === "content_block_start" &&
                        e.content_block.type === "text" &&
                        wroteText
                    ) {
                        ctx.onText("\n\n");
                    } else if (
                        e.type === "content_block_delta" &&
                        e.delta.type === "text_delta"
                    ) {
                        wroteText = true;
                        ctx.onText(e.delta.text);
                    }
                } else if (
                    event.type === "assistant" &&
                    event.message?.content
                ) {
                    // Subagent calls have their own context; only track the main thread's
                    if (!event.parent_tool_use_id) lastCall = event.message;
                    if (own && !event.parent_tool_use_id) {
                        const said = syntheticAnswer(event);
                        if (said && !refusedByClaude(said)) synthetic = true;
                    }
                    for (const block of event.message.content) {
                        if (block.type === "text" && !event.parent_tool_use_id) reply.text(block.text);
                        if (block.type === "tool_use") {
                            usedTools = true;
                            const call = toToolCall(
                                block.name,
                                block.input as Record<string, unknown>,
                            );
                            ctx.onToolUse({ name: call.name, file: call.file });
                            if (!event.parent_tool_use_id) reply.tool(call.file ?? (call.kind === "command" ? call.detail : undefined), call.name);
                        }
                    }
                } else if (event.type === "user" && !event.parent_tool_use_id && typeof event.message?.content === "string") {
                    // A local command (or its failure) answers as a plain user message with tagged text
                    const printed = localOutput(event.message.content);
                    local.stdout.push(...printed.stdout);
                    local.stderr.push(...printed.stderr);
                } else if (event.type === "result") {
                    // Resuming after a cut-off background command: the SDK first reports that
                    // command with an empty result of its own. The reply comes after it
                    if (event.origin?.kind === "task-notification") continue;
                    const counted = toUsage(event, lastCall, ctx.costBefore);
                    const usage = backend.usage?.(counted, meter?.result() ?? {}) ?? counted;
                    const totalCostUsd = event.total_cost_usd;
                    if (ctx.signal.aborted) return { ...stopped, usage, totalCostUsd };
                    // A built-in that Claude Code answers itself makes no model call and fires no hook; its answer is the sign that it ran
                    const answered = event.subtype === "success" && !event.is_error && !local.stderr.length && !!(reply.value() || event.result || local.stdout.join("")).trim();
                    if (!found.proof && ctx.command?.builtin && event.num_turns === 0 && answered) found.proof = LOCAL_PROOF;
                    // /goal sets itself with such a message and then works in real turns; an error result is no proof
                    if (!found.proof && synthetic && event.subtype === "success" && !event.is_error) found.proof = LOCAL_PROOF;
                    if (event.subtype === "success" && !event.is_error && !(reply.value() || event.result).trim()) {
                        // No text at all: say why, never an empty reply
                        const none = noTextReply(local, !!found.proof || usedTools);
                        if (none.type === "error") found.proof = undefined; // it didn't run
                        return { ...none, usage, totalCostUsd };
                    }
                    // Not a success: it ran nothing, so it can't be confirmed
                    if (event.subtype === "success" && !event.is_error && refusedByClaude(reply.value() || event.result)) {
                        found.proof = undefined;
                        return { type: "error", message: (reply.value() || event.result).trim(), usage, totalCostUsd };
                    }
                    if (event.subtype === "success") {
                        // is_error: the turn ended on an API error (e.g. bad key); result holds its text
                        return event.is_error
                            ? {
                                  type: "error",
                                  message:
                                      event.result ||
                                      "The agent hit an API error.",
                                  usage,
                                  totalCostUsd,
                              }
                            : { type: "result", message: reply.value() || event.result, usage, totalCostUsd };
                    }
                    const reasons: Record<typeof event.subtype, string> = {
                        error_max_turns:
                            "The agent hit its turn limit before finishing.",
                        error_max_budget_usd:
                            "The agent hit its budget limit before finishing.",
                        error_during_execution:
                            "The agent failed while running.",
                        error_max_structured_output_retries:
                            "The agent couldn't produce a valid response.",
                    };
                    const details = event.errors?.join("\n");
                    return {
                        type: "error",
                        message: details
                            ? `${reasons[event.subtype]}\n\n${details}`
                            : reasons[event.subtype],
                        usage,
                        totalCostUsd,
                    };
                }
            }
            if (ctx.signal.aborted) return stopped;
            return {
                type: "error",
                message: "The agent stopped without a result.",
            };
        } catch (e) {
            // An interrupted/aborted run makes the SDK throw: that's the user's stop, not a crash
            if (ctx.signal.aborted) return stopped;
            console.error(`Claude run failed: ${errorKind(e)}`);
            // First line only; the full error (often with a stack dump) is in the server log
            const reason = (e instanceof Error ? e.message : String(e)).split(
                "\n",
            )[0];
            return { type: "error", message: `The agent crashed: ${reason}` };
        } finally {
            clearTimeout(fallback);
        }
    }
}
