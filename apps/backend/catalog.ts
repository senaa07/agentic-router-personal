import { z, str, registryEntry, registryPage, registryServer, type CatalogServer, type MarketplacePlugin, type RegistryServer } from "commons/types";

export type { RegistryServer };
import { toCatalogServer } from "./registryConfig";

export { buildConfig, runtimeOf } from "./registryConfig";

const REGISTRY = "https://registry.modelcontextprotocol.io/v0.1";
const PLUGINS_URL = "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json";
const TIMEOUT_MS = 15_000;
const PAGE = 30;

// ---- Registry shapes (everything optional is nullish: the registry sends null now and then) ----

const server = registryServer;
const entry = registryEntry;
const page = registryPage;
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
    } catch (e) {
        // The timeout also covers reading the body
        if ((e as Error).name === "TimeoutError") throw new Error(`${what} stopped answering (timed out). Try again.`);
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
        items: withinBudget(parseEntries(body.data.servers, "registry").map(toCatalogServer).map((s) => ({ ...s, description: cut(s.description) }))),
        next: body.data.metadata?.nextCursor || undefined,
    };
}

// Descriptions are the registries' own text: cut here, so a page can't be made large by them
const cut = (s: string) => (s.length > 1_500 ? `${s.slice(0, 1_499)}…` : s);

// A page may send the browser at most this much of the registries' own text; entries past it are listed but can't be installed from here
const MAX_PAGE = 1_500_000;
function withinBudget(items: CatalogServer[]): CatalogServer[] {
    let used = 0;
    return items.map((s) => {
        used += JSON.stringify(s).length;
        if (used <= MAX_PAGE) return s;
        const unsupported = "This page of the registry is too large to show in full. Search for this server by name to install it.";
        return { ...s, options: s.options.map(({ raw: _raw, ...o }) => ({ ...o, inputs: [], preview: "", pairs: [], unsupported })), unsupported };
    });
}

// One entry, fetched again at install time: the browser's copy is never trusted
export async function fetchServer(name: string, version: string): Promise<RegistryServer> {
    const body = entry.safeParse(
        await getJson(`${REGISTRY}/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`, "The MCP registry"),
    );
    if (!body.success) throw new Error("The MCP registry sent an entry in an unexpected shape.");
    // Never install something other than what was asked for
    if (body.data.server.name !== name || (version !== "latest" && body.data.server.version !== version)) {
        throw new Error("The MCP registry answered with a different server than the one asked for.");
    }
    const status = statusOf(body.data._meta);
    if (status !== undefined && status !== "active") throw new Error(`This server is ${status} in the registry and can't be installed.`);
    return body.data.server;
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
    if (!plugins.length && dropped) throw new Error("Every entry in the plugin catalogue was in an unexpected shape.");
    cached = { at: Date.now(), plugins };
    return plugins;
}

// A repository address for the browser: https only, no user name, password, token or query. Short "owner/name" is GitHub.
function publicRepo(u: unknown): string | undefined {
    if (typeof u !== "string") return undefined;
    try {
        const url = new URL(/^[\w.-]+\/[\w.-]+$/.test(u) ? `https://github.com/${u}` : u);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
        return `${url.origin}${url.pathname.replace(/\.git$/, "").replace(/\/+$/, "")}`;
    } catch {
        return undefined;
    }
}
const MARKETPLACE_REPO = "https://github.com/anthropics/claude-plugins-official";
const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;

export function sourceOf(s: CatalogPlugin["source"]): MarketplacePlugin["source"] {
    if (typeof s === "string") return s.startsWith("./") ? { url: MARKETPLACE_REPO, path: s.slice(2).slice(0, 200) || undefined } : undefined;
    const o = s as Record<string, unknown>;
    const url = publicRepo(o.source === "github" ? o.repo : o.url);
    if (!url) return undefined;
    const commit = typeof o.sha === "string" && SHA.test(o.sha) ? o.sha.toLowerCase() : undefined;
    const path = typeof o.path === "string" ? o.path.slice(0, 200) : undefined;
    const ref = !commit && typeof o.ref === "string" && o.ref ? o.ref.slice(0, 100) : undefined;
    return { url, ...(commit && { commit }), ...(ref && { ref }), ...(path && { path }) };
}

// How many things an entry declares: a list, a path, or a map
const count = (v: unknown) => (Array.isArray(v) ? v.length : typeof v === "string" ? 1 : v && typeof v === "object" ? Object.keys(v).length : undefined);
const names = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).slice(0, 20).map((k) => k.slice(0, 60)) : undefined);

function declaresOf(p: CatalogPlugin): MarketplacePlugin["declares"] {
    const d = { skills: count(p.skills), commands: count(p.commands), agents: count(p.agents), mcpServers: names(p.mcpServers), lspServers: names(p.lspServers), hooks: p.hooks ? true : undefined };
    const out = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined && v !== 0));
    return Object.keys(out).length ? out : undefined;
}

// What the browser sees, filtered by the search words (name, description, category)
export function searchPlugins(all: CatalogPlugin[], search: string): MarketplacePlugin[] {
    const q = search.toLowerCase();
    return all
        .filter((p) => !q || [p.name, p.description, p.category].some((t) => t?.toLowerCase().includes(q)))
        .map((p) => ({
            name: p.name,
            description: cut(p.description ?? ""),
            category: p.category || undefined,
            homepage: p.homepage?.startsWith("https://") ? p.homepage : undefined,
            author: typeof p.author === "string" ? p.author : p.author?.name || undefined,
            version: p.version || undefined,
            source: sourceOf(p.source),
            declares: declaresOf(p),
            unsupported: p.unsupported,
        }));
}
