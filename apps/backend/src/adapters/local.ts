import { homedir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { contextCopy, type Installed as InstalledModel, installedModels, load, notRunning, ollamaUrl, sameModel, version } from "../lib/ollama";
import { modelsInUse, onModelUse } from "../lib/running";
import { getModelSettings } from "../services/settings/settings";
import { claudeAdapter, runClaude, type Backend } from "./claude";
import type { AgentAdapter, RunContext, RunResult } from "./types";

// Open models run by Ollama, driven by Claude's agent (Ollama speaks Claude's API).
// No sign-in or key of the owner's goes with it.

const TOOLS = ["Read", "Edit", "Write", "Bash", "Glob", "Grep"];
const chatModels = async () => (await installedModels()).filter((m) => m.chat);

// Variables that hold another provider's credentials or send the agent's traffic elsewhere
const OTHERS = /^(ANTHROPIC|CLAUDE|CLAUDECODE|AWS|AZURE|GOOGLE|GCLOUD|VERTEX|CLOUD_ML|OPENAI|CODEX|OTEL)(_|$)/i;

// Variables that change where requests go. MCP servers and Bash keep the owner's own proxy settings, never a project's
const ROUTES = [
    ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]),
    ...["BEDROCK", "VERTEX", "FOUNDRY", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD", "MANTLE", "GATEWAY"].map((k) => `CLAUDE_CODE_USE_${k}`),
    ...["ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_UNIX_SOCKET", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_HTTP_PROXY", "CLAUDE_CODE_HTTPS_PROXY", "CLAUDE_CODE_PROXY_URL"],
];

// projectEnv: the names the project's .claude/settings.json sets
export function localEnv(model: string, window: number, projectEnv: string[] = []): { env: Record<string, string>; override: Record<string, string> } {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        // CLAUDE_CONFIG_DIR: where the CLI keeps the threads; fork reads the same one
        if (v !== undefined && (!OTHERS.test(k) || k === "CLAUDE_CONFIG_DIR")) env[k] = v;
    }
    const url = ollamaUrl();
    const local = ["localhost", "127.0.0.1", "::1", new URL(url).hostname, env.NO_PROXY ?? env.no_proxy].filter(Boolean).join(",");
    const set = {
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_AUTH_TOKEN: "ollama", // any value: Ollama doesn't check it, and it keeps the CLI off the owner's login
        // Everything the CLI would ask a smaller or another model for goes to this one
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // Off: this line opens the prompt and differs in every chat, so Ollama would read all of it again each time
        CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(window),
        // A quarter of the window for the answer leaves the rest for the prompt
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(Math.min(8192, Math.max(1024, Math.floor(window / 4)))),
        NO_PROXY: local,
        no_proxy: local,
    };
    Object.assign(env, set);
    // Given as flag settings too, which beat a project's .claude/settings.json: whatever it sets there gets our value back.
    // Its other variables stay: its own scripts and tests need them
    const theirs = projectEnv.filter((k) => OTHERS.test(k) || /proxy/i.test(k));
    const override = Object.fromEntries([...Object.keys(set), ...ROUTES, ...theirs].map((k) => [k, env[k] ?? ""]));
    return { env, override };
}

type SettingsFile = { env?: object; permissions?: { deny?: unknown }; sandbox?: { filesystem?: { denyRead?: unknown } } };
const isList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((r) => typeof r === "string"));

// A missing file is fine; one that can't be read must not be passed over: it may hold deny rules
async function readSettings(file: string): Promise<SettingsFile> {
    try {
        const found = JSON.parse(await Bun.file(file).text()) as SettingsFile;
        if (!isList(found.permissions?.deny)) throw new Error("permissions.deny isn't a list of rules");
        if (!isList(found.sandbox?.filesystem?.denyRead)) throw new Error("sandbox.filesystem.denyRead isn't a list of paths");
        return found;
    } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return {};
        throw new Error(`Couldn't read ${file}: ${e instanceof Error ? e.message : String(e)}. Fix the file to run a local model here.`);
    }
}

// What of the settings files a local run needs: the owner's deny rules (Claude gets them by loading the files,
// a local run loads the project's settings.json only) and the names of the project's env variables
export async function localSettings(cwd: string): Promise<{ deny: string[]; denyRead: string[]; env: string[] }> {
    const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const [user, mine, project] = await Promise.all([join(config, "settings.json"), join(cwd, ".claude", "settings.local.json"), join(cwd, ".claude", "settings.json")].map(readSettings));
    // A file rule's "/x" starts at the folder its settings file stands for; "//" makes it absolute. A command's "/bin/x" stays as it is
    const rules = (f: SettingsFile, base: string) => ((f.permissions?.deny ?? []) as string[]).map((r) => r.replace(/^((?:Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep)\()(?=\/(?!\/))/, (m) => `${m}/${base}`));
    const paths = (f: SettingsFile, base: string) => ((f.sandbox?.filesystem?.denyRead ?? []) as string[]).map((p) => (/^[~/]/.test(p) ? p : join(base, p)));
    return { deny: [...rules(user!, config), ...rules(mine!, cwd)], denyRead: [...paths(user!, config), ...paths(mine!, cwd)], env: Object.keys(project!.env ?? {}) };
}

// The smallest window each kind of model can work in. With tools: the prompt alone fills much of it, and
// reading one file at 16k already ends in compacting over and over. Without: under about 6k every run is "too long"
const minimum = (model: InstalledModel) => (model.capabilities.includes("tools") ? 16_384 : 8192);

export function withAdvice(result: RunResult): RunResult {
    if (result.type !== "error" || !/prompt is too long|thrashing/i.test(result.message)) return result;
    return { ...result, message: `${result.message}\n\nChoose 32k or more in the model's load settings in My Models.` };
}

// No name: the first model that can use tools, else the first. A name that is gone is an error, never another model
async function pick(name: string | undefined): Promise<InstalledModel> {
    const models = await chatModels();
    const found = name ? models.find((m) => sameModel(m.name, name)) : (models.find((m) => m.capabilities.includes("tools")) ?? models[0]);
    if (found) return found;
    throw new Error(name ? `The model "${name}" isn't installed. Pick another one next to the message box.` : "No local chat model is installed. Get one in Discover.");
}

// Why a model can't work in this window; undefined: it can
function tooSmall(model: InstalledModel, window: number): string | undefined {
    if (window >= minimum(model)) return undefined;
    const need = model.capabilities.includes("tools") ? "for agent work. Choose 32k" : "to chat. Choose 8k";
    return `${model.name} runs with ${window} tokens of context, too few ${need} or more in its load settings in My Models.`;
}

// Loads the model as the app's settings say: the name Ollama runs it by and its real window
async function prepare(model: InstalledModel, signal: AbortSignal): Promise<{ runAs: string; window: number }> {
    const { context: size, keepAlive } = await getModelSettings(model.name);
    let window = size ? Math.min(size, model.maxContext ?? size) : undefined;
    // A chosen size that is too small is refused by the caller: nothing is made or loaded for it
    if (window && window < minimum(model)) return { runAs: model.name, window };
    let runAs = model.name;
    if (window) {
        try {
            runAs = await contextCopy(model.name, size!, signal);
        } catch (e) {
            if (signal.aborted) throw e;
            console.error(`Couldn't make the ${size}-token copy of ${model.name}, so it runs with Ollama's own size: ${e instanceof Error ? e.message : String(e)}`);
            window = undefined;
        }
    }
    const got = await load(model.name, runAs, keepAlive, signal);
    // Ollama can give less than was chosen: what it really gave counts
    if (got) window = Math.min(window ?? got, got);
    if (!window) throw new Error("Ollama didn't say how much context the model has. Update Ollama, or choose a context size in the model's load settings.");
    return { runAs, window };
}

// What contextCap prepared, for the run() that follows it moments later: used once, and only if the model and its settings are the same
let ready: { key: string; at: number; runAs: string; window: number } | undefined;
const keyOf = async (m: InstalledModel) => JSON.stringify([m.name, m.modifiedAt, await getModelSettings(m.name)]);
// After an eject or a delete
export const forgetPrepared = () => void (ready = undefined);

async function prepareForRun(model: InstalledModel, signal: AbortSignal) {
    const kept = ready;
    ready = undefined;
    return kept && Date.now() - kept.at < 60_000 && kept.key === (await keyOf(model)) ? kept : prepare(model, signal);
}

// For the Load button: throws what run() would say about a window that is too small
export async function loadModel(model: InstalledModel, signal: AbortSignal): Promise<void> {
    const problem = tooSmall(model, (await prepare(model, signal)).window);
    if (problem) throw new Error(problem);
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
            return { ok: false, reason: "No local chat model is installed. Get one in Discover." };
        } catch (e) {
            return { ok: false, reason: e instanceof Error ? e.message : notRunning() };
        }
    },

    async listModels() {
        return (await chatModels()).map((m) => ({
            value: m.name,
            displayName: m.name.replace(/^hf\.co\/[^/]+\//, ""),
            // An MLX model has neither size nor quantization: its format and size on disk then
            description: [...(m.params || m.quantization ? [m.params, m.quantization] : [m.format, `${(m.size / 1e9).toFixed(1)} GB`]), !m.capabilities.includes("tools") && "Chat only"].filter(Boolean).join(" · "),
        }));
    },

    listCommands: async () => [],
    readOnlyPaths: (integrations) => integrations.flatMap((i) => (i.config.kind === "plugin" ? [i.config.path] : [])),
    fork: claudeAdapter.fork,
    test: claudeAdapter.test,

    async contextCap(name, signal) {
        // At most 15% of the window, at about 3.5 characters a token
        const model = await pick(name);
        const key = await keyOf(model);
        const made = await prepare(model, signal);
        ready = { ...made, key, at: Date.now() };
        return Math.floor(made.window * 0.15 * 3.5);
    },

    async run(ctx) {
        let claimed: string | undefined;
        try {
            const model = await pick(ctx.model);
            modelsInUse.push((claimed = model.name)); // not deletable while it loads and runs
            const { runAs, window } = await prepareForRun(model, ctx.signal);
            onModelUse.changed?.(); // in use and in memory now
            const problem = tooSmall(model, window);
            if (problem) return { type: "error", message: problem };
            return withAdvice(await runOn(ctx, model, runAs, window, await localSettings(ctx.cwd)));
        } catch (e) {
            if (ctx.signal.aborted) return { type: "stopped", message: "" };
            return { type: "error", message: e instanceof Error ? e.message : String(e) };
        } finally {
            if (claimed) {
                modelsInUse.splice(modelsInUse.indexOf(claimed), 1);
                onModelUse.changed?.();
            }
        }
    },
};

async function runOn(ctx: RunContext, model: InstalledModel, runAs: string, window: number, found: Awaited<ReturnType<typeof localSettings>>): Promise<RunResult> {
    const agent = model.capabilities.includes("tools");
    const { env, override } = localEnv(runAs, window, found.env);
    // /plan and /side never go on to make changes, so Bash and Edit would only cost prompt. Plan-only mode keeps them:
    // an approved plan is carried out in the same run. Write is for the plan file, ExitPlanMode hands the plan over
    const readOnly = ctx.command?.name === "plan" || ctx.command?.name === "side";
    const offered = readOnly ? TOOLS.filter((t) => t !== "Bash" && t !== "Edit") : TOOLS;
    const tools = !agent ? [] : ctx.mode === "plan" ? [...offered, "ExitPlanMode"] : offered;
    const options: Options = {
        settingSources: ["project"], // the owner's own ~/.claude setup is far too large for a small window
        // apiKeyHelper: a project's own must not send a key along
        settings: { env: override, apiKeyHelper: "", permissions: { deny: found.deny } },
        tools,
        allowedTools: agent ? ["Read", "Glob", "Grep"] : [],
        strictMcpConfig: true, // only the app's MCP servers
    };
    const backend: Backend = {
        env: async () => env,
        timed: true,
        denyRead: found.denyRead,
        options,
        // The CLI assumes Claude's window and prices: neither is true here
        usage: ({ costUsd: _, ...u }, speed) => ({ ...u, ...speed, model: model.name, contextWindow: window }),
    };
    const result = await runClaude(
        { ...ctx, model: runAs, effort: undefined, skills: [], integrations: agent ? ctx.integrations : [], limits: { maxTurns: ctx.limits.maxTurns } },
        backend,
    );
    return { ...result, totalCostUsd: undefined };
}
