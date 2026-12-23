import type { Patch } from "../services/history/patch"; // type only
import type {
    AgentId,
    Effort,
    IntegrationConfig,
    ModelOption,
    PermissionRequest,
    SkillInfo,
    Todo,
    ToolUse,
    Usage,
} from "commons/types";
import type { StepLine } from "../services/memory/store"; // type only: store.ts type-imports this file

// One interface for every coding agent (Claude, Codex, Cursor...). Everything an agent
// reports is normalized here, so the services and the UI never see an SDK's own event shapes.

export type EditMode = "default" | "acceptEdits" | "plan";

// A finished tool call, as the step log records it
export type Step = Pick<
    StepLine,
    "name" | "kind" | "file" | "command" | "ok" | "exitCode" | "output"
> & { id?: string; paths?: string[]; ungated?: { patches?: Patch[] } }; // ungated: Codex, which asks nobody before a tool. id: the tool call's, as given to checkTool or onToolStart. paths, for an edit: the files it wrote, so another chat's changes aren't taken for its own

// An MCP server or plugin enabled for a session (agent-neutral; from the DB)
export type RunIntegration = {
    name: string;
    trusted: boolean;
    config: IntegrationConfig;
};

// A tool call in agent-neutral terms. Adapters map their own tools onto this
// (Claude "Edit" / Codex "apply_patch" -> kind "edit"; "Bash" / "shell" -> "command"),
// which is all the sandbox, edit-mode rules and approval cards need.
export type ToolCall = {
    name: string; // shown to the user, e.g. "Edit", "Bash", "mcp__github__create_issue"
    kind: "read" | "edit" | "command" | "mcp" | "plan" | "other";
    // Files/folders the call reads ("read") or writes ("edit"); checked against the workspace
    paths: string[];
    mcpServer?: string; // kind "mcp": which server, for the "trusted" check
    plan?: string; // kind "plan": the full plan (detail is cut to 2,000 characters)
    id?: string; // a call that will be reported to onStep under this id
} & Omit<PermissionRequest, "requestId" | "name">; // file + detail for the approval card

// allow: run it. deny: refuse (reason goes back to the agent).
// pass: no rule applies; the adapter uses its own default (e.g. read-only tools).
export type ToolDecision =
    | { decision: "allow" }
    | { decision: "deny"; reason: string }
    | { decision: "pass" };

export type RunContext = {
    prompt: string;
    cwd: string; // canonical workspace path = the sandbox root
    resume?: string; // agentSessionId from a previous run
    model?: string; // a value from listModels(); undefined = the agent's default
    mode: EditMode;
    effort?: Effort; // the session's /effort; undefined = the provider's default
    skills?: string[]; // undefined = all
    integrations: RunIntegration[];
    // From Settings > Limits; undefined = no limit
    limits: { maxTurns?: number; maxBudgetUsd?: number };
    signal: AbortSignal; // the user pressed Stop: end the run as soon as possible
    context?: string; // extra context for this run; never shown in the chat
    sessionDir?: string; // readable: this session's checkpoints
    costBefore?: number; // the thread's running total cost before this run; an adapter whose cost is a running total subtracts it
    // Set when the provider's own command runs: prompt is its text as the provider takes it. A route "mode" has the provider's mode (mode: "plan") and the user's text.
    command?: { name: string; args: string; route: "command" | "mode"; extra: string; builtin?: boolean; fallback: string }; // fallback: the prompt for a provider that can't run it itself
    onGoal?(open: boolean): Promise<void> | void; // Codex /goal: the goal is about to be active (true), or known not to be (false)
    review?: boolean; // a /code-review: read-only git commands may run

    // Persist the agent's session/thread id as soon as it's known, so even a run
    // stopped early can be resumed by the next message
    onSession(agentSessionId: string): void;
    onText(text: string): void; // streamed reply text
    onToolUse(tool: ToolUse): void;
    // Must be awaited before every tool call runs: sandbox, edit mode and user approval
    checkTool(call: ToolCall, signal: AbortSignal): Promise<ToolDecision>;
    // Every tool call that finished (not denied ones: they never ran). Never throws
    onStep(step: Step): Promise<void>;
    // For an agent that can't be gated by checkTool: a tool that can change files has started, and may be writing already
    onToolStart?(id: string, paths?: string[]): Promise<void>;
    onTodos(todos: Todo[]): void; // the full current list
};

// "stopped": the user stopped it (User fills message with the text streamed so far)
export type RunResult = {
    type: "result" | "error" | "stopped";
    message: string;
    usage?: Usage;
    totalCostUsd?: number; // the thread's running total after this run, for an adapter whose cost is one
    compacted?: boolean; // the provider summarised its own thread in this run, so it has lost what it was told
    delivered?: boolean; // false: the run couldn't carry ctx.context, so nothing in it counts as told (default true)
    route?: "prompt"; // the provider couldn't run its own command, so the fallback prompt ran instead
    proof?: string; // the provider's own signal that the command ran (see expectedProof in commons)
};

export type Availability = { ok: true } | { ok: false; reason: string };

export interface AgentAdapter {
    id: AgentId;
    name: string;
    capabilities: {
        skills: boolean; // listCommands() returns its skills
        skillFilter: boolean; // RunContext.skills (a chosen subset) is honored
        integrations: boolean; // MCP servers from RunContext.integrations are used
        modes: EditMode[]; // edit modes run() supports
    };
    // Commands the provider runs itself, and how: a command (its own, or a call the adapter makes) or a mode
    commands: Record<string, "command" | "mode">;
    planDir?: string; // where the agent writes its plan; plan mode may read and write .md files directly in it
    // Where "New skill" writes <name>'s SKILL.md, so this agent picks it up
    skillDir(cwd: string, name: string): string;
    available(): Promise<Availability>;
    // Never throws: failures come back as { type: "error" } so the UI can't hang
    run(ctx: RunContext): Promise<RunResult>;
    listModels(): Promise<ModelOption[]>;
    // How many characters RunContext.context may take for this model; missing: no limit of its own
    contextCap?(model: string | undefined, signal: AbortSignal): Promise<number>;
    // Skills/slash commands the agent sees in this folder (with these plugins)
    listCommands(
        cwd: string,
        integrations: RunIntegration[],
    ): Promise<SkillInfo[]>;
    // /fork: a copy of this thread, saved under a new id. Optional: a provider without one can't be forked.
    fork?(a: { cwd: string; thread: string; signal: AbortSignal }): Promise<string>;
    // Pauses the thread's goal through a fresh process, for one a run left active (a crash). Throws if it can't.
    pauseGoal?(a: { cwd: string; thread: string; signal: AbortSignal }): Promise<void>;
    // Can this MCP server / plugin start? Used by Integrations > Test. `cwd`: the folder a run would use.
    test(integration: RunIntegration, cwd?: string): Promise<{
        ok: boolean;
        status: string;
        error?: string;
    }>;
    // How the agent is signed in right now (e.g. a CLI login), for Settings > Providers.
    // Optional: agents that only use an API key are verified with the key instead.
    account?(): Promise<{ ok: boolean; message: string }>;
    // Folders the agent may read (never write) outside the workspace, e.g. its skills
    readOnlyPaths(integrations: RunIntegration[]): string[];
}
