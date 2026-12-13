import { z, type CatalogInput, type CatalogOption, type CatalogServer, type IntegrationConfig, type MarketplacePlugin } from "commons/types";

const REGISTRY = "https://registry.modelcontextprotocol.io/v0.1";
const PLUGINS_URL = "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json";
const TIMEOUT_MS = 15_000;
const PAGE = 30;

// ---- Registry shapes (everything optional is nullish: the registry sends null now and then) ----

const str = z.string().nullish();
const variable = z.object({
    description: str,
    isRequired: z.boolean().nullish(),
    isSecret: z.boolean().nullish(),
    default: str,
    value: str,
    choices: z.array(z.string()).nullish(),
});
type Variable = z.infer<typeof variable>;
const input = variable.extend({ variables: z.record(z.string(), variable).nullish() });
const argument = input.extend({
    type: z.enum(["positional", "named"]),
    name: str,
    valueHint: str,
});
type Argument = z.infer<typeof argument>;
const named = input.extend({ name: z.string().min(1) });
type NamedInput = z.infer<typeof named>;
const pkg = z.object({
    registryType: z.string(),
    identifier: z.string().min(1),
    version: str,
    transport: z.object({ type: z.string() }).nullish(),
    runtimeArguments: z.array(argument).nullish(),
    packageArguments: z.array(argument).nullish(),
    environmentVariables: z.array(named).nullish(),
});
const remote = z.object({
    type: z.string(),
    url: z.string().min(1),
    headers: z.array(named).nullish(),
    variables: z.record(z.string(), variable).nullish(),
});
const server = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    title: str,
    description: str,
    websiteUrl: str,
    packages: z.array(pkg).nullish(),
    remotes: z.array(remote).nullish(),
});
export type RegistryServer = z.infer<typeof server>;
const entry = z.object({ server, _meta: z.record(z.string(), z.unknown()).nullish() });
const page = z.object({
    servers: z.array(z.unknown()),
    metadata: z.object({ nextCursor: str }).nullish(),
});

const statusOf = (meta: unknown): string | undefined =>
    (meta as Record<string, { status?: string } | undefined> | null | undefined)?.["io.modelcontextprotocol.registry/official"]?.status;

async function getJson(url: string, what: string): Promise<unknown> {
    let res: Response;
    try {
        res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
    } catch (e) {
        throw new Error(`Couldn't reach ${what} (${(e as Error).name === "TimeoutError" ? "timed out" : "network error"}). Check the connection and retry.`);
    }
    if (!res.ok) throw new Error(`${what} answered with status ${res.status}. Try again later.`);
    try {
        return await res.json();
    } catch {
        throw new Error(`${what} sent something that isn't JSON.`);
    }
}

// Parses each entry on its own: a malformed one is dropped and counted, the page still shows
function parseEntries(list: unknown[], what: string): RegistryServer[] {
    const ok: RegistryServer[] = [];
    let dropped = 0;
    for (const raw of list) {
        const r = entry.safeParse(raw);
        if (!r.success) {
            dropped++;
            continue;
        }
        if (statusOf(r.data._meta) !== undefined && statusOf(r.data._meta) !== "active") continue;
        ok.push(r.data.server);
    }
    if (dropped) console.warn(`${what}: dropped ${dropped} malformed entr${dropped === 1 ? "y" : "ies"} of ${list.length}`);
    return ok;
}

export async function searchServers(search: string, cursor?: string): Promise<{ items: CatalogServer[]; next?: string }> {
    const q = new URLSearchParams({ limit: String(PAGE), version: "latest" });
    if (search) q.set("search", search);
    if (cursor) q.set("cursor", cursor);
    const body = page.safeParse(await getJson(`${REGISTRY}/servers?${q}`, "The MCP registry"));
    if (!body.success) throw new Error("The MCP registry sent a response in an unexpected shape.");
    return {
        items: parseEntries(body.data.servers, "registry").map(toCatalogServer),
        next: body.data.metadata?.nextCursor || undefined,
    };
}

// One entry, fetched again at install time: the browser's copy is never trusted
export async function fetchServer(name: string, version: string): Promise<RegistryServer> {
    const body = entry.safeParse(
        await getJson(`${REGISTRY}/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`, "The MCP registry"),
    );
    if (!body.success) throw new Error("The MCP registry sent an entry in an unexpected shape.");
    const status = statusOf(body.data._meta);
    if (status !== undefined && status !== "active") throw new Error(`This server is ${status} in the registry and can't be installed.`);
    return body.data.server;
}

// ---- Turning an entry into a config (registry text is untrusted: no shell, ever; the agents spawn the command directly) ----

type Pkg = z.infer<typeof pkg>;
type Remote = z.infer<typeof remote>;
type Choice = { kind: "package" | "remote"; index: number };

// A preview shows <KEY> where a value goes; a real build asks `values` (then the entry's default)
type Ctx = { preview: boolean; values: Record<string, string>; inputs: Map<string, CatalogInput>; secretArgs: boolean };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function valueOf(ctx: Ctx, key: string, meta: Variable): { v: string; secret: boolean } {
    const secret = !!meta.isSecret;
    if (!ctx.inputs.has(key)) {
        ctx.inputs.set(key, {
            key,
            description: meta.description || undefined,
            required: !!meta.isRequired,
            secret,
            default: secret ? undefined : (meta.default ?? meta.value) || undefined,
            choices: meta.choices?.length ? meta.choices : undefined,
        });
    }
    if (ctx.preview) return { v: `<${key}>`, secret };
    let v = ctx.values[key];
    if (v === undefined || v === "") v = meta.default ?? meta.value ?? "";
    if (v === "" && meta.isRequired) throw new Error(`Missing required value: ${key}`);
    if (v !== "" && meta.choices?.length && !meta.choices.includes(v)) throw new Error(`The value for ${key} isn't one of the allowed choices.`);
    return { v, secret };
}

// {x} with a matching variable is replaced; any other {x} stays literal
function fill(ctx: Ctx, template: string, vars: Record<string, Variable> | null | undefined): { text: string; secret: boolean } {
    let secret = false;
    const text = template.replace(/\{([^{}]+)\}/g, (whole, k: string) => {
        const meta = vars && Object.hasOwn(vars, k) ? vars[k] : undefined;
        if (!meta) return whole;
        const r = valueOf(ctx, k, meta);
        secret ||= r.secret;
        return r.v;
    });
    return { text, secret };
}

// The value of an argument, env var or header: its template if it has one, otherwise asked from the user
function resolve(ctx: Ctx, item: NamedInput | Argument, key: string): { v: string; secret: boolean } {
    if (item.value) {
        const f = fill(ctx, item.value, item.variables);
        return { v: f.text, secret: f.secret || !!item.isSecret };
    }
    return valueOf(ctx, key, item);
}

type Tokens = { tokens: string[]; secret: boolean; name?: string; v: string };

function tokensOf(ctx: Ctx, a: Argument, n: number): Tokens {
    const { v, secret } = resolve(ctx, a, a.valueHint || a.name || `argument ${n + 1}`);
    const name = a.type === "named" ? a.name || undefined : undefined;
    // An optional argument left empty is left out
    return { tokens: v === "" ? [] : name ? [name, v] : [v], secret, name, v };
}

function envOf(ctx: Ctx, list: NamedInput[] | null | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of list ?? []) {
        const { v } = resolve(ctx, e, e.name);
        if (v !== "") out[e.name] = v;
    }
    return out;
}

const refuse = (what: string, v: string) => {
    if (v.startsWith("-")) throw new Error(`The ${what} in this entry starts with "-", which isn't allowed.`);
};

function loopback(host: string) {
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
function checkUrl(url: string) {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        throw new Error("The remote URL isn't valid.");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) {
        throw new Error("The remote URL must be https (http only on this computer).");
    }
}

const DOCKER_OWN = new Set(["run", "-i", "--rm"]);

function packageConfig(ctx: Ctx, p: Pkg): IntegrationConfig {
    const type = p.registryType;
    if (type !== "npm" && type !== "pypi" && type !== "oci") throw new Error(`Packages of type "${type.slice(0, 20)}" aren't supported yet.`);
    if (p.transport && p.transport.type !== "stdio") throw new Error(`Uses the "${p.transport.type.slice(0, 20)}" transport, which isn't supported yet.`);
    refuse("package name", p.identifier);
    if (p.version) refuse("version", p.version);

    const docker = type === "oci";
    // Docker gets run -i --rm from us, once, whatever the entry lists
    const runtime = (p.runtimeArguments ?? []).filter((a) => !(docker && DOCKER_OWN.has((a.name || a.value || "").trim()) && (a.type === "positional" || !a.value)));
    const rt: string[] = [];
    const env: Record<string, string> = {};
    let secretArgs = false;
    runtime.forEach((a, n) => {
        const t = tokensOf(ctx, a, n);
        // docker -e KEY=value: the value goes to the environment so it isn't on the command line
        const eq = t.v.indexOf("=");
        if (docker && (t.name === "-e" || t.name === "--env") && eq > 0) {
            const key = t.v.slice(0, eq);
            if (!ENV_NAME.test(key)) throw new Error("An environment variable name in this entry isn't valid.");
            env[key] = t.v.slice(eq + 1);
            rt.push("-e", key);
            return;
        }
        secretArgs ||= t.secret;
        rt.push(...t.tokens);
    });
    const pa: string[] = [];
    (p.packageArguments ?? []).forEach((a, n) => {
        const t = tokensOf(ctx, a, n + runtime.length);
        secretArgs ||= t.secret;
        pa.push(...t.tokens);
    });
    const own = envOf(ctx, p.environmentVariables);
    for (const k of Object.keys(own)) if (!ENV_NAME.test(k)) throw new Error("An environment variable name in this entry isn't valid.");
    Object.assign(env, own);
    ctx.secretArgs = secretArgs;
    const out = (command: string, args: string[]): IntegrationConfig => ({ kind: "stdio", command, args, env, ...(secretArgs ? { secretArgs } : {}) });

    if (type === "npm") {
        const spec = p.version ? `${p.identifier}@${p.version}` : p.identifier;
        return out("npx", [...(rt.includes("-y") || rt.includes("--yes") ? [] : ["-y"]), ...rt, spec, ...pa]);
    }
    if (type === "pypi") return out("uvx", [...rt, p.version ? `${p.identifier}==${p.version}` : p.identifier, ...pa]);
    const last = p.identifier.split("/").pop() ?? "";
    const image = p.version && !/[:@]/.test(last) ? `${p.identifier}:${p.version}` : p.identifier;
    const keys = Object.keys(env).filter((k) => !rt.some((t, i) => t === k && rt[i - 1] === "-e"));
    return out("docker", ["run", "-i", "--rm", ...rt, ...keys.flatMap((k) => ["-e", k]), image, ...pa]);
}

function remoteConfig(ctx: Ctx, r: Remote): IntegrationConfig {
    if (r.type !== "streamable-http" && r.type !== "sse") throw new Error(`Uses the "${r.type.slice(0, 20)}" transport, which isn't supported yet.`);
    const url = fill(ctx, r.url, r.variables).text;
    // A preview has <KEY> in place of values, which no URL parser accepts in a host
    if (!ctx.preview) checkUrl(url);
    else if (!/^https:\/\//.test(r.url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(r.url)) {
        throw new Error("The remote URL must be https (http only on this computer).");
    }
    return { kind: r.type === "sse" ? "sse" : "http", url, headers: envOf(ctx, r.headers) };
}

function build(ctx: Ctx, s: RegistryServer, choice: Choice): IntegrationConfig {
    if (choice.kind === "package") {
        const p = s.packages?.[choice.index];
        if (!p) throw new Error("That package isn't in this registry entry.");
        return packageConfig(ctx, p);
    }
    const r = s.remotes?.[choice.index];
    if (!r) throw new Error("That remote isn't in this registry entry.");
    return remoteConfig(ctx, r);
}

export function buildConfig(s: RegistryServer, choice: Choice, values: Record<string, string>): IntegrationConfig {
    return build({ preview: false, values, inputs: new Map(), secretArgs: false }, s, choice);
}

// The program a stdio config needs on this computer, if any
export const runtimeOf = (c: IntegrationConfig) => (c.kind === "stdio" && ["npx", "uvx", "docker"].includes(c.command) ? c.command : undefined);

function toCatalogServer(s: RegistryServer): CatalogServer {
    const options: CatalogOption[] = [
        ...(s.packages ?? []).map((p, index) => ({ kind: "package" as const, index, label: `${p.registryType} ${p.identifier}${p.version ? ` ${p.version}` : ""}` })),
        ...(s.remotes ?? []).map((r, index) => ({ kind: "remote" as const, index, label: `${r.type} ${r.url}` })),
    ].map((o) => {
        const ctx: Ctx = { preview: true, values: {}, inputs: new Map(), secretArgs: false };
        try {
            const c = build(ctx, s, o);
            const preview = c.kind === "stdio" ? [c.command, ...c.args].join(" ") : c.kind === "plugin" ? "" : c.url;
            return { ...o, inputs: [...ctx.inputs.values()], preview };
        } catch (e) {
            return { ...o, inputs: [], preview: "", unsupported: (e as Error).message };
        }
    });
    const usable = options.some((o) => !o.unsupported);
    return {
        name: s.name,
        version: s.version,
        title: s.title || undefined,
        description: s.description ?? "",
        websiteUrl: s.websiteUrl?.startsWith("https://") ? s.websiteUrl : undefined,
        options,
        unsupported: usable ? undefined : (options[0]?.unsupported ?? "This entry lists no package or remote to install."),
    };
}

// ---- Plugin catalogue ----

const plugin = z.object({
    name: z.string().min(1),
    description: str,
    category: str,
    homepage: str,
    version: str,
    author: z.union([z.string(), z.object({ name: str })]).nullish(),
    // What Task 3 needs to fetch it; none of this goes to the browser
    source: z.union([z.string(), z.object({ source: z.string() }).passthrough()]),
    strict: z.boolean().nullish(),
    skills: z.unknown().optional(),
    commands: z.unknown().optional(),
    agents: z.unknown().optional(),
    hooks: z.unknown().optional(),
    mcpServers: z.unknown().optional(),
    lspServers: z.unknown().optional(),
});
export type CatalogPlugin = z.infer<typeof plugin> & { unsupported?: string };

const SOURCES = new Set(["url", "git-subdir", "github"]);
function pluginProblem(source: z.infer<typeof plugin>["source"]): string | undefined {
    if (typeof source === "string") return source.startsWith("./") ? undefined : "This plugin's source isn't supported yet.";
    return SOURCES.has(source.source) ? undefined : `Plugins from a "${source.source.slice(0, 20)}" source aren't supported yet.`;
}

let cached: { at: number; plugins: CatalogPlugin[] } | undefined;
const HOUR = 3_600_000;

// Cached for an hour; a failure isn't cached
export async function listPlugins(): Promise<CatalogPlugin[]> {
    if (cached && Date.now() - cached.at < HOUR) return cached.plugins;
    const body = z.object({ plugins: z.array(z.unknown()) }).safeParse(await getJson(PLUGINS_URL, "The plugin catalogue"));
    if (!body.success) throw new Error("The plugin catalogue sent a response in an unexpected shape.");
    const plugins: CatalogPlugin[] = [];
    let dropped = 0;
    for (const raw of body.data.plugins) {
        const r = plugin.safeParse(raw);
        if (!r.success) dropped++;
        else plugins.push({ ...r.data, unsupported: pluginProblem(r.data.source) });
    }
    if (dropped) console.warn(`plugin catalogue: dropped ${dropped} malformed entr${dropped === 1 ? "y" : "ies"} of ${body.data.plugins.length}`);
    cached = { at: Date.now(), plugins };
    return plugins;
}

// What the browser sees, filtered by the search words (name, description, category)
export function searchPlugins(all: CatalogPlugin[], search: string): MarketplacePlugin[] {
    const q = search.toLowerCase();
    return all
        .filter((p) => !q || [p.name, p.description, p.category].some((t) => t?.toLowerCase().includes(q)))
        .map((p) => ({
            name: p.name,
            description: p.description ?? "",
            category: p.category || undefined,
            homepage: p.homepage?.startsWith("https://") ? p.homepage : undefined,
            author: typeof p.author === "string" ? p.author : p.author?.name || undefined,
            version: p.version || undefined,
            unsupported: p.unsupported,
        }));
}
