import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { InstalledModel } from "commons/types";
import { contextCopy, installedModels, loadedContext, notRunning, ollamaUrl, sameModel, version } from "../lib/ollama";
import { modelsInUse } from "../lib/running";
import { getContextSize } from "../services/settings/settings";
import { claudeAdapter, runClaude, type Backend } from "./claude";
import type { AgentAdapter, RunContext, RunResult } from "./types";

// Open models run by Ollama, driven by Claude's agent (Ollama speaks Claude's API).
// No sign-in or key of the owner's goes with it.

const TOOLS = ["Read", "Edit", "Write", "Bash", "Glob", "Grep"];
const chatModels = async () => (await installedModels()).filter((m) => m.chat);

// Variables that hold another provider's credentials or send the agent's traffic elsewhere
const OTHERS = /^(ANTHROPIC|CLAUDE|CLAUDECODE|AWS|AZURE|GOOGLE|GCLOUD|VERTEX|CLOUD_ML|OPENAI|CODEX|OTEL)(_|$)/i;

export function localEnv(model: string, window: number): { env: Record<string, string>; override: Record<string, string> } {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        // CLAUDE_CONFIG_DIR: where the CLI keeps the threads; fork reads the same one
        if (v !== undefined && (!OTHERS.test(k) || k === "CLAUDE_CONFIG_DIR")) env[k] = v;
    }
    const url = ollamaUrl();
    const local = ["localhost", "127.0.0.1", "::1", new URL(url).hostname, env.NO_PROXY ?? env.no_proxy].filter(Boolean).join(",");
    // Also given as flag settings, which beat a project's .claude/settings.json
    const override = {
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_AUTH_TOKEN: "ollama", // any value: Ollama doesn't check it, and it keeps the CLI off the owner's login
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_CUSTOM_HEADERS: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        CLAUDE_CODE_USE_BEDROCK: "",
        CLAUDE_CODE_USE_VERTEX: "",
        CLAUDE_CODE_USE_FOUNDRY: "",
        // Everything the CLI would ask a smaller or another model for goes to this one
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
    };
    Object.assign(env, override, {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(window),
        // A quarter of the window for the answer leaves the rest for the prompt
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(Math.min(8192, Math.max(1024, Math.floor(window / 4)))),
        NO_PROXY: local,
        no_proxy: local,
    });
    return { env, override };
}

// No name: the first model that can use tools, else the first. A name that is gone is an error, never another model
async function pick(name: string | undefined): Promise<InstalledModel> {
    const models = await chatModels();
    const found = name ? models.find((m) => sameModel(m.name, name)) : (models.find((m) => m.capabilities.includes("tools")) ?? models[0]);
    if (found) return found;
    throw new Error(name ? `The model "${name}" isn't installed. Pick another one next to the message box.` : "No local chat model is installed. Get one in Settings > Local models.");
}

// The model, the name Ollama runs it by and its real window. Loads it if the window has to be asked
async function prepare(model: InstalledModel, signal: AbortSignal) {
    const size = await getContextSize(model.name);
    if (size) {
        try {
            return { model, runAs: await contextCopy(model.name, size, signal), window: Math.min(size, model.maxContext ?? size) };
        } catch (e) {
            if (signal.aborted) throw e;
            console.error(`Couldn't make the ${size}-token copy of ${model.name}, so it runs with Ollama's own size: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    return { model, runAs: model.name, window: await loadedContext(model.name, signal) };
}

export const localAdapter: AgentAdapter = {
    id: "local",
    name: "Local models",
    capabilities: { skills: false, skillFilter: false, integrations: true, modes: ["default", "acceptEdits", "plan"] },
    commands: { compact: "command", plan: "mode", side: "command" },
    planDir: claudeAdapter.planDir,
    skillDir: claudeAdapter.skillDir,

    async available() {
        try {
            await version();
            if ((await chatModels()).length) return { ok: true };
            return { ok: false, reason: "No local chat model is installed. Get one in Settings > Local models." };
        } catch (e) {
            return { ok: false, reason: e instanceof Error ? e.message : notRunning() };
        }
    },

    async listModels() {
        return (await chatModels()).map((m) => ({
            value: m.name,
            displayName: m.name.replace(/^hf\.co\/[^/]+\//, ""),
            description: [m.params, m.quantization, !m.capabilities.includes("tools") && "Chat only"].filter(Boolean).join(" · "),
        }));
    },

    listCommands: async () => [],
    readOnlyPaths: (integrations) => integrations.flatMap((i) => (i.config.kind === "plugin" ? [i.config.path] : [])),
    fork: claudeAdapter.fork,
    test: claudeAdapter.test,

    async contextCap(name, signal) {
        // At most 15% of the window, at about 3.5 characters a token
        return Math.floor((await prepare(await pick(name), signal)).window * 0.15 * 3.5);
    },

    async run(ctx) {
        let claimed: string | undefined;
        try {
            const model = await pick(ctx.model);
            modelsInUse.push((claimed = model.name)); // not deletable while it loads and runs
            const { runAs, window } = await prepare(model, ctx.signal);
            return await runOn(ctx, model, runAs, window);
        } catch (e) {
            if (ctx.signal.aborted) return { type: "stopped", message: "" };
            return { type: "error", message: e instanceof Error ? e.message : String(e) };
        } finally {
            if (claimed) modelsInUse.splice(modelsInUse.indexOf(claimed), 1);
        }
    },
};

async function runOn(ctx: RunContext, model: InstalledModel, runAs: string, window: number): Promise<RunResult> {
    const agent = model.capabilities.includes("tools");
    const { env, override } = localEnv(runAs, window);
    // ExitPlanMode: how plan mode hands its plan over
    const tools = !agent ? [] : ctx.mode === "plan" ? [...TOOLS, "ExitPlanMode"] : TOOLS;
    const options: Options = {
        settingSources: ["project"], // the owner's own ~/.claude setup is far too large for a small window
        settings: { env: override },
        tools,
        allowedTools: agent ? ["Read", "Glob", "Grep"] : [],
        strictMcpConfig: true, // only the app's MCP servers
    };
    const backend: Backend = {
        env: async () => env,
        options,
        // The CLI assumes Claude's window and prices: neither is true here
        usage: ({ costUsd: _, ...u }) => ({ ...u, model: model.name, contextWindow: window }),
    };
    const result = await runClaude(
        { ...ctx, model: runAs, effort: undefined, skills: [], integrations: agent ? ctx.integrations : [], limits: { maxTurns: ctx.limits.maxTurns } },
        backend,
    );
    return { ...result, totalCostUsd: undefined };
}
