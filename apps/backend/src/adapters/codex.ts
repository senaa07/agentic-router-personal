import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    Codex,
    type CodexOptions,
    type ThreadEvent,
    type ThreadItem,
    type ThreadOptions,
    type Usage as CodexUsage,
} from "@openai/codex-sdk";
import { VIEWS, type ModelOption, type SkillInfo, type Usage } from "commons/types";
import { codexPluginOverride, ensureCodexCopy } from "../services/marketplace/plugins/codexCopy";
import { getApiKey } from "../services/settings/settings";
import { isInside, realPath } from "./policy";
import { carriesContext, killTree, runServer, withContext } from "./codexServer";
import { replyText } from "./reply";
import { errorKind } from "../lib/errors";
import type { Patch } from "../services/history/patch"; // type only
import type { AgentAdapter, RunContext, RunIntegration, RunResult, Step } from "./types";

// OpenAI Codex, via @openai/codex-sdk (which drives the bundled `codex exec` CLI).
//
// How it differs from Claude, and what that means here:
//  - No per-tool approval: `codex exec` can't ask, and commands/file changes are only
//    reported as events (a file_change after it's applied). So ctx.checkTool can't gate
//    them; safety comes from Codex's own sandbox instead:
//      "acceptEdits" -> sandbox "workspace-write" (writes confined to the workspace)
//      "plan"        -> sandbox "read-only"
//      "default" (ask before each change) is not supported -> capabilities.modes
//    approvalPolicy "never": a command asking to run outside the sandbox is refused, not run.
//  - MCP tools also run without asking, so only integrations marked trusted are passed.
//  - Text arrives per message (item.updated/completed), not token by token.
//  - Usage has tokens but no cost; no turn/budget limits in the SDK.

// A moved file is two paths
const changedPaths = (changes: { path: string }[]) => (changes as { path: string; movedTo?: string }[]).flatMap((c) => (c.movedTo ? [c.path, c.movedTo] : [c.path]));

// Codex asks nobody before a tool, so its item.started is the closest there is: it may be writing by then
export function toolStart(item: ThreadItem): { paths?: string[] } | undefined {
    if (item.type === "file_change") return { paths: changedPaths(item.changes) };
    if (item.type === "command_execution" || item.type === "mcp_tool_call") return {};
}

// A finished item that can have changed files, as the step log records it
export function stepOf(item: ThreadItem): Step | undefined {
    const id = item.id;
    if (item.type === "command_execution") return { id, ungated: {}, name: "Shell", kind: "command", command: item.command, ok: item.exit_code === 0, exitCode: item.exit_code, output: item.aggregated_output };
    if (item.type === "mcp_tool_call") return { id, ungated: {}, name: `mcp__${item.server}__${item.tool}`, kind: "mcp", ok: item.status === "completed" };
    if (item.type !== "file_change") return;
    // The app server sends each file's diff; `codex exec` (the SDK) sends only paths and kinds
    const patches = (item.changes as Partial<Patch>[]).filter((c): c is Patch => typeof c.diff === "string");
    return { id, ungated: { patches }, name: "Edit", kind: "edit", file: item.changes.map((c) => c.path).join(", "), paths: changedPaths(item.changes), ok: item.status === "completed" };
}

// ---- The bundled CLI (for models / skills / login status; runs use the SDK) -----------

const PLATFORM_PACKAGES: Record<string, [string, string]> = {
    "darwin-arm64": ["@openai/codex-darwin-arm64", "aarch64-apple-darwin"],
    "darwin-x64": ["@openai/codex-darwin-x64", "x86_64-apple-darwin"],
    "linux-arm64": ["@openai/codex-linux-arm64", "aarch64-unknown-linux-musl"],
    "linux-x64": ["@openai/codex-linux-x64", "x86_64-unknown-linux-musl"],
};

// Same lookup the SDK does: @openai/codex-sdk -> @openai/codex -> its platform package
function findCodexBinary(): string | undefined {
    const platform = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
    if (!platform) return undefined;
    try {
        // The SDK only has an ESM "import" export, so resolve it the ESM way
        const sdk = fileURLToPath(import.meta.resolve("@openai/codex-sdk"));
        const codexPkg = createRequire(sdk).resolve(
            "@openai/codex/package.json",
        );
        const platformPkg = createRequire(codexPkg).resolve(
            `${platform[0]}/package.json`,
        );
        const bin = join(
            dirname(platformPkg),
            "vendor",
            platform[1],
            "bin",
            "codex",
        );
        return Bun.file(bin).size > 0 ? bin : undefined;
    } catch {
        return undefined;
    }
}
const CODEX_BIN = findCodexBinary();

// Runs the CLI with the app's OpenAI key (if any) and returns its output. `login status`
// prints only to stderr, so that's the fallback when stdout is empty
async function codexCli(args: string[], cwd?: string): Promise<string> {
    if (!CODEX_BIN) throw new Error("The Codex CLI isn't installed.");
    const key = await getApiKey("openai");
    const proc = Bun.spawn([CODEX_BIN, ...args], {
        cwd,
        env: key ? { ...process.env, CODEX_API_KEY: key } : process.env,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0)
        throw new Error(
            `codex ${args[0]} failed: ${err.trim() || `exit ${code}`}`,
        );
    return out.trim() ? out : err;
}

// Stop: the SDK only SIGTERMs `codex`, which exits without killing the commands it
// started (they'd keep running, orphaned). So first kill this run's codex process tree:
// find the codex child of this backend started for `cwd`, then every descendant (PTY
// shells keep codex as their parent). Deepest first, so nothing is left to respawn.
async function killCodexTree(cwd: string) {
    const ps = await Bun.$`ps -Ao pid=,ppid=,command=`.quiet().nothrow();
    const procs = ps.stdout
        .toString()
        .split("\n")
        .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! }));
    const roots = procs.filter(
        (p) =>
            p.ppid === process.pid &&
            !!CODEX_BIN &&
            p.cmd.startsWith(CODEX_BIN) &&
            p.cmd.includes(`--cd ${cwd}`),
    );
    await killTree(roots.map((r) => r.pid));
}

// Signed in = an OpenAI key in Settings, or the CLI's own `codex login`
async function signedIn(): Promise<{ ok: boolean; message: string }> {
    if (await getApiKey("openai"))
        return { ok: true, message: "Using the OpenAI API key from Settings." };
    const status = (
        await codexCli(["login", "status"]).catch((e) => String(e))
    ).trim();
    return /logged in/i.test(status) && !/not logged in/i.test(status)
        ? { ok: true, message: `Codex CLI: ${status}` }
        : {
              ok: false,
              message:
                  "Not signed in to Codex. Add an OpenAI API key in Settings, or run `codex login` in a terminal.",
          };
}

// ---- Models (from the CLI's catalog) --------------------------------------------------

type CatalogModel = {
    slug: string;
    display_name?: string;
    description?: string;
    visibility?: string;
    priority?: number;
    context_window?: number;
};
let catalog: Promise<CatalogModel[]> | null = null;
let catalogForKey: string | undefined;

async function loadCatalog(): Promise<CatalogModel[]> {
    const key = await getApiKey("openai");
    if (key !== catalogForKey) {
        catalog = null;
        catalogForKey = key;
    }
    catalog ??= codexCli(["debug", "models"])
        .then((out) => (JSON.parse(out).models ?? []) as CatalogModel[])
        .catch((e) => {
            catalog = null;
            throw e;
        });
    return catalog;
}

// ---- MCP servers -> Codex config ----------------------------------------------------

// Puts each header value in a variable of its own and returns { header name: variable name }
const HEADER_PREFIX = "AGENTICROUTER_MCP_HEADER_";
let headerCount = 0;
function headerVars(headers: Record<string, string>, env: Record<string, string>) {
    const names: Record<string, string> = {};
    for (const [header, value] of Object.entries(headers)) {
        const variable = `${HEADER_PREFIX}${++headerCount}`;
        env[variable] = value;
        names[header] = variable;
    }
    return names;
}

// Codex reads MCP servers from config (`mcp_servers.<name>`). It can't ask before an MCP
// tool runs, so only servers the user marked trusted are passed.
function toCodexMcp(integrations: RunIntegration[]) {
    const servers: NonNullable<CodexOptions["config"]> = {};
    const skipped: string[] = [];
    // Header values (keys, sign-in tokens) go to Codex in its environment, not as --config arguments,
    // which anyone on this computer can read in the process list. One variable per header.
    const env: Record<string, string> = {};
    for (const { name, trusted, config: c } of integrations) {
        if (c.kind === "plugin") continue; // passed as a plugin in run()
        if (!trusted) {
            skipped.push(name);
            continue;
        }
        servers[name] =
            c.kind === "stdio"
                ? { command: c.command, args: c.args, env: c.env ?? {} }
                : { url: c.url, env_http_headers: headerVars(c.headers ?? {}, env) };
    }
    return { servers, skipped, env };
}

// The environment Codex had before (the SDK would inherit process.env), plus these variables
const codexEnv = (extra: Record<string, string>) =>
    ({ ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)), ...extra });

// ---- Usage -----------------------------------------------------------------------------

// The SDK's turn.completed usage is the thread's running total, also across resumes; this is the total before
// the run, from the last token_count of the thread's session file. None found: 0, and the total shows as before.
// ponytail: reads Codex's own session file (sessions/**/rollout-*-<thread>.jsonl); keep the total in the session if that format changes
export async function threadTotal(thread: string | undefined, home = process.env.CODEX_HOME ?? join(homedir(), ".codex")): Promise<CodexUsage | null> {
    if (!thread) return null;
    try {
        for await (const f of new Bun.Glob(`sessions/**/rollout-*-${thread}.jsonl`).scan({ cwd: home, absolute: true })) {
            const lines = (await Bun.file(f).text()).split("\n");
            for (let i = lines.length - 1; i >= 0; i--) {
                if (!lines[i]!.includes('"token_count"')) continue;
                const total = JSON.parse(lines[i]!).payload?.info?.total_token_usage;
                if (total) return total;
            }
        }
    } catch (e) {
        console.error(`Couldn't read the Codex thread's token total: ${errorKind(e)}`);
    }
    return null;
}

// How often the thread was summarised so far, as its session file records it
export async function compactions(thread: string | undefined, home = process.env.CODEX_HOME ?? join(homedir(), ".codex")): Promise<number> {
    if (!thread) return 0;
    let n = 0;
    try {
        for await (const f of new Bun.Glob(`sessions/**/rollout-*-${thread}.jsonl`).scan({ cwd: home, absolute: true })) {
            n += (await Bun.file(f).text()).match(/"type":"(context_compacted|compacted)"/g)?.length ?? 0;
        }
    } catch (e) {
        console.error(`Couldn't look for a compaction of the Codex thread: ${errorKind(e)}`);
    }
    return n;
}

function reportingCompaction(run: (ctx: RunContext) => Promise<RunResult>) {
    return async (ctx: RunContext): Promise<RunResult> => {
        let thread = ctx.resume;
        const before = await compactions(thread);
        const result = await run({ ...ctx, onSession: (id) => ((thread = id), ctx.onSession(id)) });
        return (await compactions(thread)) > before ? { ...result, compacted: true } : result;
    };
}

// This run's share of a running total
export function minus(after: CodexUsage, before: CodexUsage | null): CodexUsage {
    if (!before) return after;
    const k = (key: keyof CodexUsage) => Math.max(0, (after[key] ?? 0) - (before[key] ?? 0));
    return { input_tokens: k("input_tokens"), cached_input_tokens: k("cached_input_tokens"), cache_write_input_tokens: k("cache_write_input_tokens"), output_tokens: k("output_tokens"), reasoning_output_tokens: k("reasoning_output_tokens") };
}

function toUsage(
    u: CodexUsage,
    model: CatalogModel | undefined,
    durationMs: number,
): Usage {
    return {
        durationMs,
        durationApiMs: durationMs, // the SDK doesn't separate API time
        numTurns: 1, // one Codex turn per message
        // input_tokens includes cached/cache-write tokens; ours is the uncached part
        inputTokens: Math.max(
            0,
            u.input_tokens -
                u.cached_input_tokens -
                (u.cache_write_input_tokens ?? 0),
        ),
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cached_input_tokens,
        cacheCreationTokens: u.cache_write_input_tokens ?? 0,
        model: model?.slug,
        contextWindow: model?.context_window,
        // costUsd / contextTokens: not reported by Codex
    };
}

// Codex's own commands the app runs through the app server (the app's own are in commons); listed with its skills, marked builtin
const OWN: SkillInfo[] = [
    { name: "side", description: "Ask a side question without changing the thread", argumentHint: "<question>" },
    { name: "goal", description: "Set a goal Codex works on until it is done: /goal <objective>, pause, resume, clear", argumentHint: "[objective]" },
    { name: "usage", description: "Rate limits and token use" },
    { name: "ps", description: "Background terminals of this thread" },
    { name: "skills", description: "List the skills" },
    { name: "hooks", description: "List the hooks" },
    { name: "plugins", description: "List the installed plugins" },
    { name: "apps", description: "List the apps" },
    { name: "memories", description: "Show the memory status" },
    { name: "recap", description: "A short recap of the conversation", prompt: true },
    { name: "init", description: "Write a short AGENTS.md for this project", prompt: true },
].map((c) => ({ ...c, builtin: true }));

const MODES: AgentAdapter["capabilities"]["modes"] = ["acceptEdits", "plan"];
const byPriority = (a: CatalogModel, b: CatalogModel) =>
    (a.priority ?? 99) - (b.priority ?? 99);

// What a run needs whichever way it talks to Codex (the SDK or the app server): config, environment and sandbox
async function prepare(ctx: RunContext) {
    const { servers, skipped, env: headerEnv } = toCodexMcp(ctx.integrations);
    // A plugin whose Codex copy can't be made is left out; the run goes on
    const plugins: string[] = [];
    const lost: string[] = [];
    for (const p of ctx.integrations) {
        if (p.config.kind !== "plugin") continue;
        try {
            await ensureCodexCopy(p.name, p.config);
            plugins.push(p.name);
        } catch (e) {
            console.error(`Codex copy of plugin "${p.name}" failed: ${errorKind(e)}`);
            lost.push(`${p.name} (${e instanceof Error ? e.message : "copy failed"})`);
        }
    }
    const pluginOverride = codexPluginOverride(plugins);
    const apiKey = await getApiKey("openai");
    const config = Object.keys(servers).length
        ? {
              mcp_servers: servers,
              // Commands Codex runs see the header variables empty (the MCP client reads them from
              // Codex's own environment). `set` adds to the user's own policy; nothing is read from their config.
              ...(Object.keys(headerEnv).length && { shell_environment_policy: { set: Object.fromEntries(Object.keys(headerEnv).map((v) => [v, ""])) } }),
          }
        : undefined;
    // Giving the SDK an environment replaces the one it would inherit, so it is the app's own plus the headers
    const env = Object.keys(headerEnv).length ? codexEnv(headerEnv) : undefined;
    const cwd = ctx.cwd;
    const options: ThreadOptions = {
        model: ctx.model,
        workingDirectory: cwd,
        // Workspaces needn't be git repos; the sandbox below is what keeps them safe
        skipGitRepoCheck: true,
        sandboxMode: ctx.mode === "plan" ? "read-only" : "workspace-write",
        approvalPolicy: "never",
        ...(ctx.effort && { modelReasoningEffort: ctx.effort }),
    };
    return { skipped, lost, pluginOverride, apiKey, config, env, cwd, options };
}

// A short app-server run with no turn: the same environment and key as a normal one, read-only
async function bare({ cwd, thread, signal }: { cwd: string; thread: string; signal: AbortSignal }, command: Parameters<typeof runServer>[0]["command"], onThread: (id: string) => void = () => {}) {
    const apiKey = await getApiKey("openai");
    return runServer({
        bin: CODEX_BIN!,
        env: codexEnv({}),
        apiKey,
        flags: [...(apiKey ? ["-c", 'cli_auth_credentials_store="ephemeral"'] : []), ...(process.env.OPENAI_BASE_URL ? ["-c", `openai_base_url=${JSON.stringify(process.env.OPENAI_BASE_URL)}`] : [])],
        cwd,
        thread,
        sandbox: "read-only",
        config: {},
        command,
        signal,
        onThread,
        onItem() {},
        onWarning() {},
    });
}

export const codexAdapter: AgentAdapter = {
    id: "codex",
    name: "Codex",
    capabilities: {
        skills: true,
        skillFilter: false, // Codex always loads all discovered skills
        integrations: true,
        modes: MODES,
    },
    // Its own review, plan mode and compact run through the app server (codexServer.ts); skills are in the live list
    commands: { "code-review": "command", compact: "command", plan: "mode", side: "command", goal: "command", usage: "command", ps: "command", skills: "command", hooks: "command", plugins: "command", apps: "command", memories: "command" },
    // Codex reads skills from <repo>/.agents/skills (also .codex/skills and $CODEX_HOME/skills)
    skillDir: (cwd, name) => join(cwd, ".agents", "skills", name),

    async available() {
        if (!CODEX_BIN)
            return {
                ok: false,
                reason: "The Codex CLI isn't installed (bun add @openai/codex-sdk in apps/backend).",
            };
        const auth = await signedIn();
        return auth.ok ? { ok: true } : { ok: false, reason: auth.message };
    },

    account: signedIn,

    async listModels(): Promise<ModelOption[]> {
        return (await loadCatalog())
            .filter((m) => m.visibility === "list")
            .sort(byPriority)
            .map((m) => ({
                value: m.slug,
                displayName: m.display_name ?? m.slug,
                description: m.description ?? "",
            }));
    },

    // What Codex lists to the model as available skills, for this folder
    async listCommands(cwd, integrations): Promise<SkillInfo[]> {
        const ready: string[] = [];
        for (const p of integrations) {
            if (p.config.kind !== "plugin") continue;
            // A plugin whose copy can't be made just has no skills here; run() reports it
            if (await ensureCodexCopy(p.name, p.config).then(() => true, () => false)) ready.push(p.name);
        }
        const override = codexPluginOverride(ready);
        const out = await codexCli(
            [...(override ? ["-c", override] : []), "debug", "prompt-input", "list skills"],
            cwd,
        );
        // The dump is the model's input as JSON; the skills are one text block in it
        const texts: string[] = [];
        const walk = (v: unknown) => {
            if (typeof v === "string") texts.push(v);
            else if (v && typeof v === "object") Object.values(v).forEach(walk);
        };
        walk(JSON.parse(out));
        const text = texts.find((t) => t.includes("<skills_instructions>"));
        if (!text) return OWN;
        const block = text.slice(
            text.indexOf("<skills_instructions>"),
            text.indexOf("</skills_instructions>"),
        );
        // Lines like: "- name: description (file: r0/name/SKILL.md)"; a plugin's skills are "plugin:name"
        const skills = block
            .split("\n")
            .map((l) =>
                /^- (\S+?): (.*?)(?: \(file: [^)]*\))?$/.exec(l.trim()),
            )
            .filter((m): m is RegExpExecArray => !!m)
            .map((m) => ({ name: m[1]!.trim(), description: m[2]!.trim() }))
            .sort((a, b) => a.name.localeCompare(b.name));
        return [...OWN, ...skills];
    },

    // Codex has no "test this server" API. A stdio server needs its command; URLs are probed.
    async test(integration) {
        const c = integration.config;
        if (c.kind === "plugin") {
            try {
                await ensureCodexCopy(integration.name, c);
                return { ok: true, status: "Codex copy ready" };
            } catch (e) {
                return { ok: false, status: "failed", error: e instanceof Error ? e.message : String(e) };
            }
        }
        if (c.kind === "stdio")
            return Bun.which(c.command)
                ? { ok: true, status: "command found" }
                : {
                      ok: false,
                      status: "failed",
                      error: `Command not found: ${c.command}`,
                  };
        try {
            const res = await fetch(c.url, {
                headers: c.headers,
                signal: AbortSignal.timeout(8000),
            });
            return {
                ok: res.status < 500,
                status: `reachable (HTTP ${res.status})`,
            };
        } catch (e) {
            return {
                ok: false,
                status: "failed",
                error: e instanceof Error ? e.message : String(e),
            };
        }
    },

    readOnlyPaths: () => [],

    // The app server's own thread/fork; the new thread's id comes back through onThread
    async fork(a) {
        let forked: string | undefined;
        const out = await bare(a, { name: "fork", args: "", route: "command" }, (id) => (forked = id));
        if (out.kind === "done" && forked) return forked;
        throw new Error(out.kind === "failed" ? out.message : out.kind === "unsupported" ? `Codex can't fork: ${out.reason}` : "Codex didn't fork the thread.");
    },

    async pauseGoal(a) {
        const out = await bare(a, { name: "goal", args: "pause", route: "command" });
        if (out.kind !== "done") throw new Error(out.kind === "failed" ? out.message : out.kind === "unsupported" ? out.reason : "stopped");
    },

    run: reportingCompaction(async (ctx): Promise<RunResult> => {
        const started = Date.now();
        if (!MODES.includes(ctx.mode)) {
            return {
                type: "error",
                message:
                    "Codex can't ask before each change. Switch the edit mode to Auto-accept edits (sandboxed to the workspace) or Plan only (read-only).",
            };
        }
        const prep = await prepare(ctx);
        const { skipped, lost, cwd, options } = prep;
        const codex = new Codex({
            apiKey: prep.apiKey, // undefined -> the CLI's own `codex login`
            // OPENAI_BASE_URL lets tests and proxies point Codex elsewhere
            baseUrl: process.env.OPENAI_BASE_URL,
            env: prep.env,
            config: prep.config,
            configOverrides: prep.pluginOverride ? [prep.pluginOverride] : undefined,
        });
        const totalBefore = await threadTotal(ctx.resume); // read before Codex writes this turn
        const thread = ctx.resume
            ? codex.resumeThread(ctx.resume, options)
            : codex.startThread(options);

        // Text per agent_message item; item.updated may resend a growing text, so only the
        // new part is streamed
        const reported = new Set<string>(); // item ids already shown as tool use
        const sentLength = new Map<string, number>();
        const reply = replyText([ctx.sessionDir]);
        let wrote = false;
        let usage: CodexUsage | null = null;
        let failure: string | undefined;
        let proof: string | undefined; // the app server's own signal that the command ran
        let carried = true; // false: the app server's review or compact had no place for ctx.context
        let serverUsage: Extract<Awaited<ReturnType<typeof runServer>>, { kind: "done" }>["usage"];
        let ended: string | undefined; // what the app server says at the end: the answer of a view command, how a goal ended
        let served = false; // the app server ran it: there is nothing for the SDK to run
        let fallback = false; // it couldn't: the SDK gets the fallback prompt
        const warnings: string[] = [];
        const notes = skipped.length
            ? `_Skipped MCP servers not marked trusted (Codex can't ask before using them): ${skipped.join(", ")}._\n\n`
            : "";
        const lostNote = lost.length ? `_Skipped plugins Codex couldn't get: ${lost.join(", ")}._\n\n` : "";
        if (notes + lostNote) ctx.onText(notes + lostNote);

        const onItem = async (
            item: ThreadItem,
            phase: "started" | "updated" | "completed",
        ) => {
            const starts = phase === "started" ? toolStart(item) : undefined;
            if (starts) await ctx.onToolStart?.(item.id, starts.paths);
            switch (item.type) {
                case "agent_message": {
                    const already = sentLength.get(item.id);
                    if (already === undefined && wrote) ctx.onText("\n\n"); // a new message
                    const from = already ?? 0;
                    if (item.text.length > from) {
                        ctx.onText(item.text.slice(from));
                        wrote = true;
                    }
                    sentLength.set(item.id, item.text.length);
                    if (phase === "completed") reply.text(item.text);
                    break;
                }
                case "command_execution":
                    if (phase === "started") {
                        ctx.onToolUse({ name: "Shell", file: item.command });
                        reply.tool(item.command);
                    }
                    if (phase === "completed")
                        await ctx.onStep(stepOf(item)!);
                    break;
                case "file_change":
                    // Codex sends it on item.started and again on item.completed: report once
                    if (!reported.has(item.id)) {
                        reported.add(item.id);
                        for (const change of item.changes) reply.tool(change.path);
                        for (const change of item.changes)
                            ctx.onToolUse({
                                name:
                                    change.kind === "add"
                                        ? "Write"
                                        : change.kind === "delete"
                                          ? "Delete"
                                          : "Edit",
                                file: change.path,
                            });
                    }
                    // Once applied: the sandbox confines writes to the workspace; this re-checks
                    // it, so an escape would at least be caught and the run stopped
                    if (phase === "completed")
                        for (const change of item.changes) {
                            const real = await realPath(
                                resolve(cwd, change.path),
                            );
                            if (!isInside(cwd, real))
                                failure = `Codex changed a file outside the workspace (${real}); the run was stopped.`;
                        }
                    if (phase === "completed")
                        await ctx.onStep(stepOf(item)!);
                    break;
                case "mcp_tool_call":
                    if (phase === "started") reply.tool();
                    if (phase === "started")
                        ctx.onToolUse({
                            name: `mcp__${item.server}__${item.tool}`,
                        });
                    if (phase === "completed")
                        await ctx.onStep(stepOf(item)!);
                    break;
                case "web_search":
                    if (phase === "started") reply.tool();
                    if (phase === "started")
                        ctx.onToolUse({ name: "WebSearch", file: item.query });
                    if (phase === "completed")
                        await ctx.onStep({
                            name: "WebSearch",
                            kind: "read",
                            file: item.query,
                            ok: true,
                        });
                    break;
                case "todo_list":
                    ctx.onTodos(
                        item.items.map((t) => ({
                            text: t.text,
                            done: t.completed,
                        })),
                    );
                    break;
                case "error":
                    if (phase === "completed") warnings.push(item.message);
                    break;
                // reasoning: progress detail, not part of the reply
            }
        };

        // The SDK gets its own signal, aborted only after the process tree is killed
        const sdkAbort = new AbortController();
        const onAbort = () => {
            killCodexTree(cwd)
                .catch((e) => console.error(`Couldn't kill Codex's processes: ${errorKind(e)}`))
                .finally(() => sdkAbort.abort());
        };
        try {
            // Stopped before it began (the listener below never fires on an aborted signal)
            if (ctx.signal.aborted) return { type: "stopped", message: "" };
            // The provider's own command runs through the app server; if it can't, the prompt route takes over
            if (ctx.command) {
                const out = await runServer({
                    bin: CODEX_BIN!,
                    // The server ignores CODEX_API_KEY: a key from Settings is handed over after the start, and kept in memory only
                    env: prep.env ?? codexEnv({}),
                    apiKey: prep.apiKey,
                    flags: [
                        ...(prep.apiKey ? ["-c", 'cli_auth_credentials_store="ephemeral"'] : []),
                        ...(prep.pluginOverride ? ["-c", prep.pluginOverride] : []),
                        ...(process.env.OPENAI_BASE_URL ? ["-c", `openai_base_url=${JSON.stringify(process.env.OPENAI_BASE_URL)}`] : []),
                    ],
                    cwd,
                    thread: ctx.resume,
                    model: ctx.model,
                    effort: ctx.effort,
                    onGoal: ctx.onGoal,
                    sandbox: options.sandboxMode === "read-only" ? "read-only" : "workspace-write",
                    config: { ...prep.config },
                    command: ctx.command,
                    context: ctx.context,
                    failed: () => failure,
                    signal: ctx.signal,
                    onThread: ctx.onSession,
                    onItem,
                    onWarning: (w) => warnings.push(w),
                });
                // A stopped review or compact had no place for the context either
                if (out.kind === "stopped") return { type: "stopped", message: "", ...(!carriesContext(ctx.command) && { delivered: false }) };
                if (out.kind === "failed") return { type: "error", message: failure ?? out.message };
                // Only a command with a text of its own can run as a prompt; the rest would say something false
                if (out.kind === "unsupported" && ["side", "goal", ...VIEWS].includes(ctx.command.name)) return { type: "error", message: `Codex can't run /${ctx.command.name}: ${out.reason}` };
                if (out.kind === "unsupported") {
                    console.warn(`Codex's own /${ctx.command.name} isn't available: ${out.reason}`);
                    fallback = true;
                } else (served = true), (proof = out.proof), (ended = out.text), (carried = out.carried), (serverUsage = out.usage);
                // This run's share of the tokens, in the SDK's shape
                if (serverUsage) usage = { input_tokens: serverUsage.input, cached_input_tokens: serverUsage.cachedInput, cache_write_input_tokens: serverUsage.cacheWrite, output_tokens: serverUsage.output, reasoning_output_tokens: serverUsage.reasoningOutput };
                if (failure) return { type: "error", message: failure };
                // Stop pressed while the server ended: nothing more runs
                if (ctx.signal.aborted) return { type: "stopped", message: "", ...(!carriesContext(ctx.command) && { delivered: false }) };
            }
            ctx.signal.addEventListener("abort", onAbort, { once: true });
            const text = fallback ? ctx.command!.fallback : ctx.prompt;
            const prompt = withContext(ctx.context, text);
            const events = served ? (async function* () {})() : (await thread.runStreamed(prompt, { signal: sdkAbort.signal })).events;
            for await (const event of events as AsyncGenerator<ThreadEvent>) {
                if (event.type === "thread.started") {
                    if (!ctx.resume) ctx.onSession(event.thread_id);
                } else if (
                    event.type === "item.started" ||
                    event.type === "item.updated" ||
                    event.type === "item.completed"
                ) {
                    await onItem(
                        event.item,
                        event.type.slice(5) as
                            "started" | "updated" | "completed",
                    );
                    if (failure) break;
                } else if (event.type === "turn.completed") {
                    usage = minus(event.usage, totalBefore);
                } else if (event.type === "turn.failed") {
                    failure = event.error.message;
                } else if (event.type === "error") {
                    // Not fatal by itself (e.g. "Reconnecting... 2/5"); turn.failed is
                    warnings.push(event.message);
                }
            }
        } catch (e) {
            if (ctx.signal.aborted) return { type: "stopped", message: "" };
            console.error(`Codex run failed: ${errorKind(e)}`);
            const reason = (e instanceof Error ? e.message : String(e)).split(
                "\n",
            )[0];
            return { type: "error", message: `Codex crashed: ${reason}` };
        } finally {
            ctx.signal.removeEventListener("abort", onAbort); // the signal can outlive this run
        }
        if (ctx.signal.aborted) return { type: "stopped", message: "" };

        // The model used: the chosen one, else Codex's default (the catalog's first)
        const models = await loadCatalog().catch(() => [] as CatalogModel[]);
        const model =
            models.find((m) => m.slug === ctx.model) ??
            [...models].sort(byPriority)[0];
        const u = usage
            ? toUsage(usage, model, Date.now() - started)
            : undefined;
        if (failure) {
            const extra = warnings.length ? `\n\n${warnings.at(-1)}` : "";
            return { type: "error", message: `${failure}${extra}`, usage: u };
        }
        const route = { ...(fallback && { route: "prompt" as const }), ...(!carried && { delivered: false }) };
        const said = [reply.value(), ended].filter(Boolean).join("\n\n");
        if (!said && !(served && proof))
            return {
                type: "error",
                message: warnings.at(-1) ?? "Codex finished without a reply.",
                usage: u,
                ...route,
            };
        return { type: "result", message: notes + (said || `Codex ran /${ctx.command?.name}.`), usage: u, proof, ...route };
    }),
};
