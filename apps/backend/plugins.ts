import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { integrationName, type IntegrationConfig, type PluginServer } from "commons/types";
import type { CatalogPlugin } from "./catalog";
import { assertNamesFree } from "./integrations";
import { ROOT } from "./store";

export type PluginConfig = Extract<IntegrationConfig, { kind: "plugin" }>;

// Plugins can run code on this computer (hooks, servers), but nothing from them is run here:
// files are fetched and copied, and git is told to run no hooks.
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 5000;
const GIT_TIMEOUT_MS = 180_000;
const MARKETPLACE_REPO = "https://github.com/anthropics/claude-plugins-official.git";
const MCPB = /\.(mcpb|dxt)$/i;

// Where things live; the env names let tests keep everything in a temp folder
const appRoot = () => process.env.AGENTICROUTER_ROOT ?? ROOT;
const pluginsDir = () => join(appRoot(), "plugins");
const dataDir = (name: string) => join(appRoot(), "plugins-data", name);
const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");
const codexCacheDir = (name: string) => join(codexHome(), "plugins", "cache", "agenticrouter", name);
export const codexPluginKey = (name: string) => `${name}@agenticrouter`;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

// The catalogue's name in the form the app allows (letters, numbers, dashes, max 40)
export function pluginName(catalogName: string): string {
    const n = catalogName.replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
    if (!integrationName.safeParse(n).success) throw new Error(`The plugin name "${catalogName.slice(0, 60)}" can't be turned into a valid name.`);
    return n;
}

// The version ends up in a path
const safeVersion = (v: string) => v.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "local";

async function git(cwd: string, args: string[]): Promise<string> {
    const proc = Bun.spawn(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.fsmonitor=false", ...args],
        {
            cwd,
            // No prompts, and none of the user's git settings (url rewrites, credential helpers)
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
            stdout: "pipe",
            stderr: "pipe",
            timeout: GIT_TIMEOUT_MS,
        },
    );
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim().split("\n").slice(-2).join(" ").slice(0, 300) || `exit ${code}`}`);
    return out.trim();
}

// ---- Getting the files ----

// Copies a folder as real files: symlinks that stay inside it become copies, ones that leave it are refused
async function copyTree(src: string, dst: string): Promise<void> {
    const root = await realpath(src);
    let entries = 0; // every file, folder and link counts, so linked folders can't multiply
    let bytes = 0;
    const walk = async (from: string, to: string, depth: number): Promise<void> => {
        if (depth > 30) throw new Error("The plugin has folders nested more than 30 levels deep.");
        await mkdir(to, { recursive: true });
        for (const e of await readdir(from, { withFileTypes: true })) {
            if (e.name.toLowerCase() === ".git") continue; // any letter case: the file system may not tell them apart
            if (++entries > MAX_FILES) throw new Error(`The plugin has more than ${MAX_FILES} files and folders.`);
            const p = join(from, e.name);
            const info = await lstat(p);
            if (info.isSymbolicLink()) {
                const real = await realpath(p).catch(() => null);
                if (!real) throw new Error(`The plugin has a symlink that points nowhere: ${relative(root, p)}`);
                if (!inside(root, real)) throw new Error(`The plugin has a symlink that leaves it: ${relative(root, p)}`);
            } else if (!info.isDirectory() && !info.isFile()) {
                throw new Error(`The plugin has a file of an unsupported type: ${relative(root, p)}`);
            }
            const target = await stat(p);
            if (target.isDirectory()) {
                await walk(p, join(to, e.name), depth + 1);
                continue;
            }
            bytes += target.size;
            if (bytes > MAX_BYTES) throw new Error("The plugin is larger than 100 MB.");
            await cp(p, join(to, e.name), { dereference: true });
        }
    };
    await walk(src, dst, 0);
}

const text = (v: unknown, what: string): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new Error(`The catalogue entry's ${what} isn't text.`);
    return v;
};

function repoUrl(u: string | undefined): string {
    if (!u) throw new Error("The catalogue entry has no repository.");
    if (/^[\w.-]+\/[\w.-]+$/.test(u)) return `https://github.com/${u}.git`;
    let url: URL;
    try {
        url = new URL(u);
    } catch {
        throw new Error("The repository address isn't a valid https:// URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Only https:// repositories (without a user name or password) can be installed from.");
    return url.href;
}

type Acquired = { dir: string; commit?: string; source: string; localId?: string };

// Shallow fetch of exactly one commit: the pinned sha, else the ref, else the default branch
async function fetchRepo(url: string, into: string, sha?: string, ref?: string): Promise<string> {
    if (sha !== undefined && !/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) throw new Error("The catalogue's sha isn't a full commit id (40 or 64 hex characters).");
    if (ref !== undefined && !/^[\w][\w./@+-]{0,200}$/.test(ref)) throw new Error("The catalogue's ref isn't a plain branch or tag name.");
    await mkdir(into, { recursive: true });
    await git(into, ["init", "-q"]);
    await git(into, ["fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--", url, sha ?? ref ?? "HEAD"]);
    await git(into, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    const commit = await git(into, ["rev-parse", "HEAD"]);
    if (sha && commit.toLowerCase() !== sha.toLowerCase()) throw new Error("The commit that was fetched isn't the one the catalogue pins.");
    return commit;
}

async function acquire(entry: CatalogPlugin | { path: string }, tmp: string): Promise<Acquired> {
    if (!("source" in entry)) {
        const dir = resolve(entry.path);
        if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(`Plugin folder not found: ${dir}`);
        return { dir, source: `folder ${dir}`, localId: createHash("sha256").update(await realpath(dir)).digest("hex").slice(0, 8) };
    }
    const s = entry.source;
    const src = typeof s === "string" ? { source: "marketplace", path: s } : (s as Record<string, unknown>);
    const kind = src.source;
    let url: string;
    let subpath = "";
    if (kind === "marketplace") {
        url = MARKETPLACE_REPO;
        subpath = text(src.path, "source")!;
    } else if (kind === "url") url = repoUrl(text(src.url, "url"));
    else if (kind === "github") url = repoUrl(text(src.repo, "repo"));
    else if (kind === "git-subdir") {
        url = repoUrl(text(src.url, "url"));
        subpath = text(src.path, "path") ?? "";
    } else throw new Error(`Plugins from a "${String(kind).slice(0, 20)}" source aren't supported yet.`);
    if (isAbsolute(subpath) || subpath.split(/[\\/]/).some((x) => x === ".." || x.toLowerCase() === ".git")) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" leaves the repository.`);
    const repo = join(tmp, "repo");
    const commit = await fetchRepo(url, repo, text(src.sha, "sha"), text(src.ref, "ref"));
    const dir = resolve(repo, subpath);
    const real = await realpath(dir).catch(() => null);
    if (!real || !inside(await realpath(repo), real)) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't in the repository.`);
    if (!(await stat(real)).isDirectory()) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't a folder.`);
    const shown = url.replace(/\.git$/, "") + (subpath && kind !== "marketplace" ? ` (${subpath})` : "");
    return { dir: real, commit, source: `${shown} @ ${commit.slice(0, 12)}` };
}

// ---- Reading a plugin ----

async function readJson(path: string, what: string): Promise<unknown> {
    let t: string;
    try {
        t = await readFile(path, "utf8");
    } catch (e) {
        if ((e as { code?: string }).code === "ENOENT") return undefined;
        throw e;
    }
    try {
        return JSON.parse(t.replace(/^﻿/, ""));
    } catch {
        throw new Error(`${what} isn't valid JSON.`);
    }
}

// A path named in plugin.json: relative, and inside the plugin. null = nothing there.
async function inPlugin(root: string, p: unknown, what: string): Promise<string | null> {
    if (typeof p !== "string" || !p) throw new Error(`The plugin's ${what} path isn't text.`);
    const full = resolve(root, p);
    if (isAbsolute(p) || !inside(root, full) || p.split(/[\\/]/).some((x) => x.toLowerCase() === ".git")) throw new Error(`The plugin's ${what} path "${p.slice(0, 80)}" leaves the plugin.`);
    const real = await realpath(full).catch(() => null);
    if (real) {
        const rel = relative(await realpath(root), real);
        if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).some((x) => x.toLowerCase() === ".git")) throw new Error(`The plugin's ${what} path "${p.slice(0, 80)}" leaves the plugin.`);
    }
    return real;
}

const asList = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

async function mdFiles(dir: string, prefix = ""): Promise<{ name: string; file: string }[]> {
    const out: { name: string; file: string }[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.isDirectory()) out.push(...(await mdFiles(join(dir, e.name), `${prefix}${e.name}-`)));
        else if (e.isFile() && e.name.endsWith(".md")) out.push({ name: prefix + e.name.slice(0, -3), file: join(dir, e.name) });
    }
    return out;
}

type Components = {
    skills: { name: string; dir: string }[];
    commands: { name: string; file?: string; content?: string; description?: string }[];
    agents: { name: string; file: string }[];
    hooks: boolean;
};

// The default folders plus the paths plugin.json names; each must stay inside the plugin
async function components(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<Components> {
    const find = async (field: string, def: string) => {
        const found: string[] = [];
        for (const p of [def, ...asList(manifest[field])]) {
            if (isObject(p)) continue; // an inline value, not a path
            const real = await inPlugin(root, p, field);
            if (real) found.push(real);
            else if (p !== def) notes.push(`The ${field} path "${String(p).slice(0, 60)}" doesn't exist.`);
        }
        return [...new Set(found)];
    };
    const rootReal = await realpath(root);
    const skills = new Map<string, { name: string; dir: string }>();
    for (const dir of await find("skills", "skills")) {
        if (!(await stat(dir)).isDirectory()) continue;
        const candidates = (await stat(join(dir, "SKILL.md")).catch(() => null)) ? [dir] : (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
        for (const d of candidates) {
            if (!(await stat(join(d, "SKILL.md")).catch(() => null))?.isFile()) continue;
            if (d === rootReal) notes.push("A SKILL.md at the plugin's root isn't used.");
            else skills.set(d, { name: basename(d), dir: d });
        }
    }
    const md = async (field: string) => {
        const seen = new Map<string, { name: string; file: string }>();
        for (const p of await find(field, field)) {
            const s = await stat(p);
            for (const f of s.isDirectory() ? await mdFiles(p) : p.endsWith(".md") ? [{ name: basename(p, ".md"), file: p }] : []) {
                if (basename(f.file) !== "SKILL.md") seen.set(f.file, f);
            }
        }
        return [...seen.values()];
    };
    // commands as a map: { "name": { source: "path.md" | content: "text", description } }
    const mapped = async () => {
        const out: Components["commands"] = [];
        if (!isObject(manifest.commands)) return out;
        for (const [name, v] of Object.entries(manifest.commands)) {
            if (!isObject(v)) continue;
            const description = typeof v.description === "string" ? v.description : undefined;
            if (typeof v.content === "string") out.push({ name, content: v.content, description });
            else if (typeof v.source === "string") {
                const file = await inPlugin(root, v.source, "commands");
                if (file && (await stat(file)).isFile()) out.push({ name, file, description });
                else notes.push(`The command "${name.slice(0, 40)}" points to a file that isn't there.`);
            } else notes.push(`The command "${name.slice(0, 40)}" has neither a source nor content.`);
        }
        return out;
    };
    const hooksFile = await stat(join(root, "hooks", "hooks.json")).catch(() => null);
    return { skills: [...skills.values()], commands: [...(await md("commands")), ...(await mapped())], agents: await md("agents"), hooks: !!hooksFile || manifest.hooks !== undefined };
}

// ---- MCP servers ----

async function readServers(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    const add = (v: unknown, from: string) => {
        if (!isObject(v)) return void notes.push(`${from} isn't a list of MCP servers.`);
        for (const [k, s] of Object.entries(isObject(v.mcpServers) ? v.mcpServers : v)) out.set(k, s);
    };
    try {
        const j = await readJson(join(root, ".mcp.json"), ".mcp.json");
        if (j !== undefined) add(j, ".mcp.json");
    } catch (e) {
        notes.push((e as Error).message);
    }
    for (const item of asList(manifest.mcpServers)) {
        if (typeof item !== "string") {
            add(item, "plugin.json's mcpServers");
            continue;
        }
        if (MCPB.test(item)) {
            notes.push(`${item.slice(0, 60)}: MCP bundles (.mcpb, .dxt) aren't supported.`);
            continue;
        }
        const real = await inPlugin(root, item, "mcpServers");
        if (!real) notes.push(`The MCP server file "${item.slice(0, 60)}" doesn't exist.`);
        else if (!item.endsWith(".json")) notes.push(`${item.slice(0, 60)}: only .json server files are supported.`);
        else {
            try {
                add(await readJson(real, item.slice(0, 60)), item.slice(0, 60));
            } catch (e) {
                notes.push((e as Error).message);
            }
        }
    }
    return out;
}

// ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_PLUGIN_DATA} are filled in, ${NAME:-default} takes its default,
// and any other ${NAME} stays as it is: it is a value to ask for. The app's own environment is never read.
type Expander = { root: string; data: string; missing: Set<string> };
const expand = (s: string, x: Expander) =>
    s.replace(/\$\{([A-Za-z0-9_.]+)(?::-([^}]*))?\}/g, (all, name: string, def?: string) => {
        if (name === "CLAUDE_PLUGIN_ROOT") return x.root;
        if (name === "CLAUDE_PLUGIN_DATA") return x.data;
        if (def !== undefined && !def.includes("${")) return def;
        if (def !== undefined) return all; // a default that holds another variable stays, and is refused as a stray ${
        x.missing.add(name);
        return all;
    });

function toServer(raw: unknown, x: Expander): PluginServer["config"] {
    if (!isObject(raw)) throw new Error("it isn't an object");
    const strings = (v: unknown, what: string) => {
        if (v === undefined) return {};
        if (!isObject(v) || Object.values(v).some((s) => typeof s !== "string")) throw new Error(`its ${what} aren't text`);
        return Object.fromEntries(Object.entries(v).map(([k, s]) => [k, expand(s as string, x)]));
    };
    if (typeof raw.command === "string" && raw.command.trim()) {
        const args = raw.args ?? [];
        if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new Error("its arguments aren't text");
        return { kind: "stdio", command: expand(raw.command.trim(), x), args: (args as string[]).map((a) => expand(a, x)), env: strings(raw.env, "env values") };
    }
    const type = raw.type ?? "http";
    if (typeof raw.url === "string" && raw.url && ["http", "streamable-http", "sse"].includes(String(type))) {
        return { kind: type === "sse" ? "sse" : "http", url: expand(raw.url, x), headers: strings(raw.headers, "header values") };
    }
    throw new Error("it is neither a command nor an http/sse address");
}

const serverName = (n: string) => n.replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

// The ${NAME}s a server still holds
export const placeholders = (c: PluginServer["config"]): string[] => {
    const found = new Set<string>();
    const scan = (s: string) => s.replace(/\$\{([A-Za-z0-9_.]+)\}/g, (all, n: string) => (found.add(n), all));
    if (c.kind === "stdio") [c.command, ...c.args, ...Object.values(c.env)].forEach(scan);
    else [c.url, ...Object.values(c.headers)].forEach(scan);
    return [...found];
};

const strings = (c: PluginServer["config"]) => (c.kind === "stdio" ? [c.command, ...c.args, ...Object.values(c.env)] : [c.url, ...Object.values(c.headers)]);

// A "${" that isn't a plain ${NAME} to ask for (a nested default, an odd form). Claude's CLI would expand it from the
// app's own environment, so a server holding one is never passed to an agent.
export const hasStray = (c: PluginServer["config"]) => strings(c).some((s) => s.replace(/\$\{[A-Za-z0-9_.]+\}/g, "").includes("${"));

// Fills the values the user typed in; null if one is still missing, or if anything with "${" is left
export function fillServer(c: PluginServer["config"], values: Record<string, string>): PluginServer["config"] | null {
    if (placeholders(c).some((n) => !Object.hasOwn(values, n))) return null;
    const f = (s: string) => s.replace(/\$\{([A-Za-z0-9_.]+)\}/g, (all, n: string) => (Object.hasOwn(values, n) ? values[n]! : all));
    const map = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, f(v)]));
    const filled: PluginServer["config"] = c.kind === "stdio" ? { ...c, command: f(c.command), args: c.args.map(f), env: map(c.env) } : { ...c, url: f(c.url), headers: map(c.headers) };
    return strings(filled).some((x) => x.includes("${")) ? null : filled;
}

// ---- Installing ----

const KNOWN_FIELDS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords", "skills", "commands", "agents", "hooks", "outputStyles", "lspServers"] as const;
const FROM_CATALOGUE = ["name", "description", "version", "author", "homepage", "skills", "commands", "agents", "hooks", "mcpServers"] as const;

// With no plugin.json, the catalogue entry is the manifest
const catalogManifest = (e: CatalogPlugin): Record<string, unknown> =>
    Object.fromEntries(FROM_CATALOGUE.flatMap((k) => (e[k] === undefined || e[k] === null ? [] : [[k, e[k]]])));

// Installs into .AgenticRouter/plugins/<name>/<version>, with the MCP servers taken out of it. Run inside
// the install queue (integrations.ts), so names can't be taken meanwhile. A failure leaves nothing behind.
// `existing`: the integration is already stored (an older one being brought up to date), so its own name is not "taken".
export async function installPlugin(entry: CatalogPlugin | { path: string }, name: string, opts: { existing?: boolean } = {}): Promise<PluginConfig> {
    if (!integrationName.safeParse(name).success) throw new Error("Names are letters, numbers and dashes (max 40).");
    const tmp = join(pluginsDir(), `.tmp-${randomUUID()}`);
    let owned = false;
    try {
        await mkdir(tmp, { recursive: true });
        const got = await acquire(entry, tmp);
        const work = join(tmp, "plugin");
        await copyTree(got.dir, work);
        const notes: string[] = [];
        const file = await readJson(join(work, ".claude-plugin", "plugin.json"), "plugin.json");
        if (file !== undefined && !isObject(file)) throw new Error("plugin.json isn't an object.");
        const manifest: Record<string, unknown> = { ...(file ?? ("source" in entry ? catalogManifest(entry) : {})), name };
        const version = safeVersion(String(manifest.version || ("version" in entry && entry.version) || got.commit?.slice(0, 12) || `local-${got.localId}`));
        const final = join(pluginsDir(), name, version);
        const parts = await components(work, manifest, notes);

        const x: Expander = { root: final, data: dataDir(name), missing: new Set() };
        const servers: PluginServer[] = [];
        for (const [key, raw] of await readServers(work, manifest, notes)) {
            const sn = serverName(key);
            const sx: Expander = { ...x, missing: new Set() };
            try {
                if (!sn) throw new Error("the name has no letters or numbers");
                if (servers.some((s) => s.name.toLowerCase() === sn.toLowerCase())) throw new Error("another server has the same name once made valid");
                const config = toServer(raw, sx);
                if (hasStray(config)) throw new Error("it uses a ${...} form that isn't supported (a default that holds another variable)");
                servers.push({ name: sn, config });
            } catch (e) {
                notes.push(`MCP server "${key.slice(0, 40)}" isn't used: ${(e as Error).message}.`);
            }
        }
        // The servers live on the integration only: the copy Claude loads has none, or they would start twice
        // Other manifests an agent might prefer, and any other MCP file, go too
        for (const f of [".mcp.json", "mcp.json", ".codex-plugin", ".cursor-plugin", "plugin.json"]) await rm(join(work, f), { recursive: true, force: true });
        for (const item of asList(manifest.mcpServers)) {
            if (typeof item === "string" && item.endsWith(".json")) {
                const real = await inPlugin(work, item, "mcpServers");
                if (real) await rm(real, { force: true });
            }
        }
        // The manifest is written from known fields only: no mcpServers, no channels, nothing unknown
        const clean: Record<string, unknown> = Object.fromEntries(KNOWN_FIELDS.flatMap((k) => (manifest[k] === undefined ? [] : [[k, manifest[k]]])));
        if (isObject(clean.commands)) {
            clean.commands = Object.fromEntries(Object.entries(clean.commands).map(([k, v]) => [k, isObject(v) && typeof v.content === "string" ? { ...v, content: withoutAllowedTools(v.content) ?? v.content } : v]));
        }
        await mkdir(join(work, ".claude-plugin"), { recursive: true });
        await writeFile(join(work, ".claude-plugin", "plugin.json"), JSON.stringify(clean, null, 2));
        let stripped = 0;
        for (const f of [...parts.skills.map((s) => join(s.dir, "SKILL.md")), ...parts.commands.flatMap((c) => (c.file ? [c.file] : []))]) {
            if (await stripAllowedTools(f)) stripped++;
        }
        if (stripped) notes.push(`allowed-tools was removed from ${stripped} skill or command file${stripped === 1 ? "" : "s"}: a plugin can't grant tool permissions.`);

        const names = [name, ...servers.map((s) => `${name}-${s.name}`)];
        await assertNamesFree(opts.existing ? names.slice(1) : names);
        // Past this point the name is ours; a leftover from a crash is replaced
        owned = true;
        await removePlugin(name);
        await mkdir(dirname(final), { recursive: true });
        await rename(work, final);
        await mkdir(dataDir(name), { recursive: true });
        const config: PluginConfig = {
            kind: "plugin",
            path: final,
            version,
            source: got.source,
            servers,
            parts: { skills: parts.skills.map((s) => s.name), commands: parts.commands.map((c) => c.name), agents: parts.agents.map((a) => a.name), hooks: parts.hooks },
            missing: [...new Set(servers.flatMap((s) => placeholders(s.config)))],
            ...(notes.length ? { unsupported: notes } : {}),
        };
        const copyNotes = await ensureCodexCopy(name, config);
        if (copyNotes.length) config.unsupported = [...(config.unsupported ?? []), ...copyNotes];
        return config;
    } catch (e) {
        if (owned) await removePlugin(name).catch((r) => console.error(`plugin cleanup failed: ${(r as Error).name}`));
        throw e;
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

// Everything the install made, by name. The database entry is removed first by the caller.
export async function removePlugin(name: string): Promise<void> {
    if (!integrationName.safeParse(name).success) throw new Error("Names are letters, numbers and dashes (max 40).");
    for (const dir of [join(pluginsDir(), name), dataDir(name), codexCacheDir(name)]) await rm(dir, { recursive: true, force: true });
}

// ---- The Codex copy ----

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function parseFrontmatter(source: string): { data: Record<string, unknown>; body: string; bad: boolean } {
    const s = source.replace(/^﻿/, "");
    const m = FRONTMATTER.exec(s);
    if (!m) return { data: {}, body: s, bad: false };
    try {
        const data = Bun.YAML.parse(m[1]!);
        return { data: isObject(data) ? data : {}, body: s.slice(m[0].length), bad: false };
    } catch {
        return { data: {}, body: s.slice(m[0].length), bad: true };
    }
}

// An allowed-tools line in a skill or command can let a tool run without asking (the Claude adapter's own notes say
// allow rules are applied before canUseTool), so installing a plugin must never carry one. Returns true if one was removed.
function withoutAllowedTools(source: string): string | null {
    const src = source.replace(/^\uFEFF/, "");
    const m = FRONTMATTER.exec(src);
    if (!m) return null;
    let skipping = false;
    const all = m[1]!.split(/\r?\n/);
    const kept = all.filter((l) => {
        if (/^["']?(allowed[-_]?tools)["']?\s*:/i.test(l)) return !(skipping = true);
        if (skipping && /^(\s+|-\s)/.test(l)) return false;
        return !(skipping = false);
    });
    return kept.length === all.length ? null : `---\n${kept.join("\n")}\n---\n${src.slice(m[0].length)}`;
}

async function stripAllowedTools(file: string): Promise<boolean> {
    const out = withoutAllowedTools(await readFile(file, "utf8"));
    if (out !== null) await writeFile(file, out);
    return out !== null;
}

// A name Codex can show: lower case, letters, numbers, dashes, at most 48 characters, and not used yet
function uniqueName(raw: string, taken: Set<string>): string {
    const base = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 44).replace(/-+$/, "") || "skill";
    let n = base;
    for (let i = 2; taken.has(n); i++) n = `${base}-${i}`;
    taken.add(n);
    return n;
}

function commandToSkill(name: string, source: string, description?: string): { text: string; bad: boolean } {
    const { data, body, bad } = parseFrontmatter(source);
    const fm = [description, data.description].find((d) => typeof d === "string" && d.trim()) as string | undefined;
    const first = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
    const d = (fm || first || name).replace(/\s+/g, " ").trim().slice(0, 300);
    // $ARGUMENTS was what the user typed after the command; here it is the user's request
    return { text: `---\nname: ${name}\ndescription: ${JSON.stringify(d)}\n---\n${body.replace(/\$ARGUMENTS/g, "the user's request")}`, bad };
}

async function rewriteText(dir: string, root: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await rewriteText(p, root);
        else if (e.isFile() && /\.(md|txt)$/i.test(e.name)) {
            const t = await readFile(p, "utf8");
            if (t.includes("${CLAUDE_PLUGIN_ROOT}")) await writeFile(p, t.replaceAll("${CLAUDE_PLUGIN_ROOT}", root));
        }
    }
}

// What Codex gets is built up from an allowlist, never copied and cleaned: a fresh folder holding a manifest the app
// writes (name, version, description) and the skills. Codex prefers a .codex-plugin manifest and would start servers
// or hooks named in it, so nothing else of the plugin goes along. Bundled scripts stay in the installed copy, which
// the skill text points to.
async function buildCodexCopy(name: string, config: PluginConfig): Promise<string[]> {
    const dest = join(codexCacheDir(name), safeVersion(config.version || "local"));
    if ((await stat(join(dest, ".claude-plugin", "plugin.json")).catch(() => null))?.isFile()) return [];
    if (!(await stat(config.path).catch(() => null))?.isDirectory()) throw new Error(`The plugin's files are missing (${config.path}). Install it again.`);
    const tmp = join(codexHome(), "plugins", "cache", `.agenticrouter-tmp-${randomUUID().slice(0, 8)}`);
    const notes: string[] = [];
    try {
        const manifest = ((await readJson(join(config.path, ".claude-plugin", "plugin.json"), "plugin.json")) ?? {}) as Record<string, unknown>;
        const parts = await components(config.path, manifest, notes);
        await mkdir(join(tmp, ".claude-plugin"), { recursive: true });
        await mkdir(join(tmp, "skills"), { recursive: true });
        const taken = new Set<string>();
        for (const s of parts.skills) {
            const n = uniqueName(s.name, taken);
            if (n !== s.name) notes.push(`Skill "${s.name.slice(0, 50)}" is called "${n}" in Codex.`);
            await copyTree(s.dir, join(tmp, "skills", n));
        }
        const inSkill = (f: string) => parts.skills.some((s) => inside(s.dir, f)) || basename(f) === "SKILL.md";
        for (const c of parts.commands) {
            if (inSkill(c.file ?? "")) continue;
            const n = uniqueName(c.name, taken);
            const { text, bad } = commandToSkill(n, c.content ?? (await readFile(c.file!, "utf8")), c.description);
            if (bad) notes.push(`Command "${c.name.slice(0, 50)}" has a header Codex can't read; its first line is its description.`);
            await mkdir(join(tmp, "skills", n), { recursive: true });
            await writeFile(join(tmp, "skills", n, "SKILL.md"), text);
        }
        await rewriteText(join(tmp, "skills"), config.path);
        const own = { name, version: config.version || "local", description: typeof manifest.description === "string" ? manifest.description : "" };
        await writeFile(join(tmp, ".claude-plugin", "plugin.json"), JSON.stringify(own, null, 2));
        await mkdir(codexCacheDir(name), { recursive: true });
        try {
            await rename(tmp, dest);
        } catch (e) {
            // Another build finished first: its copy is as good as this one
            if (!(await stat(join(dest, ".claude-plugin", "plugin.json")).catch(() => null))) throw e;
        }
        // Other versions go only now that this one is in place
        for (const v of await readdir(codexCacheDir(name))) if (v !== safeVersion(config.version || "local")) await rm(join(codexCacheDir(name), v), { recursive: true, force: true });
        return notes;
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

// One build per plugin at a time: callers that arrive meanwhile wait for it. A failure leaves any good copy alone.
const building = new Map<string, Promise<string[]>>();
export function ensureCodexCopy(name: string, config: PluginConfig): Promise<string[]> {
    if (!integrationName.safeParse(name).success) return Promise.reject(new Error("Names are letters, numbers and dashes (max 40)."));
    const key = `${name}/${config.version}`;
    const running = building.get(key);
    if (running) return running;
    const p = buildCodexCopy(name, config).finally(() => building.delete(key));
    building.set(key, p);
    return p;
}

// Folders a crash left behind; run at startup, before anything installs
export async function clearPluginTemp(): Promise<void> {
    const sweep = async (dir: string, prefix: string) => {
        for (const e of await readdir(dir).catch(() => [] as string[])) if (e.startsWith(prefix)) await rm(join(dir, e), { recursive: true, force: true });
    };
    await sweep(pluginsDir(), ".tmp-");
    await sweep(join(codexHome(), "plugins", "cache"), ".agenticrouter-tmp-");
}

// The Codex setting that turns these plugins on for one run. Passed as a raw override with an inline table:
// the SDK's object form would write a quoted key in a dotted path, which Codex doesn't accept here.
export const codexPluginOverride = (names: string[]): string | undefined =>
    names.length ? `plugins={${names.map((n) => `${JSON.stringify(codexPluginKey(n))}={enabled=true}`).join(",")}}` : undefined;
