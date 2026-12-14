import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { integrationName, type IntegrationConfig, type PluginServer } from "commons/types";
import type { CatalogPlugin } from "./catalog";
import { assertNamesFree } from "./integrations";
import {  } from "../memory/store";
import { ROOT } from "../../lib/paths";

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
    const n = catalogName.slice(0, 200).replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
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
                if (!inside(root, real) || relative(root, real).split(sep).some((x) => x.toLowerCase() === ".git")) throw new Error(`The plugin has a symlink that leaves it: ${relative(root, p)}`);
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
        else if (e.isFile() && skillFileName(e.name) && prefix) out.push({ name: prefix.slice(0, -1), file: join(dir, e.name) }); // commands/c/SKILL.md is the command "c"
        else if (e.isFile() && isMarkdown(e.name)) out.push({ name: prefix + e.name.slice(0, -3), file: join(dir, e.name) });
    }
    return out;
}

type Components = {
    skills: { name: string; dir: string }[];
    bases: string[]; // folders the skills were listed from; what else is in them (shared files) goes along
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
    const bases = new Set<string>();
    for (const dir of await find("skills", "skills")) {
        if (!(await stat(dir)).isDirectory()) continue;
        if (dir !== rootReal && !(await skillFile(dir))) bases.add(dir);
        const candidates = (await skillFile(dir)) ? [dir] : (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
        for (const d of candidates) {
            if (!(await skillFile(d))) continue;
            if (d === rootReal) notes.push("A SKILL.md at the plugin's root isn't used.");
            else skills.set(d, { name: basename(d), dir: d });
        }
    }
    const md = async (field: string) => {
        const seen = new Map<string, { name: string; file: string }>();
        for (const p of await find(field, field)) {
            const s = await stat(p);
            for (const f of s.isDirectory() ? await mdFiles(p) : isMarkdown(p) ? [{ name: basename(p).slice(0, -3), file: p }] : []) {
                seen.set(f.file, f);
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
    return { skills: [...skills.values()], bases: [...bases], commands: [...(await md("commands")), ...(await mapped())], agents: await md("agents"), hooks: !!hooksFile || manifest.hooks !== undefined };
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

// The language servers Claude loads from the finished copy: .lsp.json, then plugin.json's lspServers (a file, a map of
// servers, or a list of those). One without a command or file types isn't started.
async function lspNames(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<string[]> {
    const names = new Set<string>();
    for (const item of [".lsp.json", ...asList(manifest.lspServers)]) {
        try {
            const real = typeof item === "string" ? await inPlugin(root, item, "lspServers") : null;
            const found = typeof item !== "string" ? item : real ? await readJson(real, item.slice(0, 60)) : {};
            for (const [k, v] of Object.entries(isObject(found) ? found : {})) {
                if (isObject(v) && typeof v.command === "string" && v.command && isObject(v.extensionToLanguage)) names.add(k);
                else notes.push(`Language server "${k.slice(0, 40)}" isn't used: it has no command or no file types.`);
            }
        } catch (e) {
            notes.push((e as Error).message);
        }
    }
    return [...names];
}

// ${CLAUDE_PLUGIN_ROOT} and ${CLAUDE_PLUGIN_DATA} are filled in, ${NAME:-default} takes its default,
// and any other ${NAME} stays as it is: it is a value to ask for. The app's own environment is never read.
type Expander = { root: string; data: string; missing: Set<string> };
const expand = (s: string, x: Expander) =>
    s.replace(/\$\{([A-Za-z0-9_.]+)(?::-((?:[^}$]|\$(?!\{))*))?\}/g, (all, name: string, def?: string) => {
        if (name === "CLAUDE_PLUGIN_ROOT") return x.root;
        if (name === "CLAUDE_PLUGIN_DATA") return x.data;
        if (def !== undefined) return def; // one that holds another variable isn't matched, and is refused as a stray ${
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

const serverName = (n: string) => n.slice(0, 200).replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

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
const COMMAND_FIELDS = new Set(["source", "content", "description", "argument-hint", "model"]);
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
        // The manifest is written from known fields only: no mcpServers, no channels, no monitors, nothing unknown
        const clean: Record<string, unknown> = Object.fromEntries(KNOWN_FIELDS.flatMap((k) => (manifest[k] === undefined ? [] : [[k, manifest[k]]])));
        const tally = newTally();
        if (isObject(clean.commands)) {
            clean.commands = Object.fromEntries(
                Object.entries(clean.commands).map(([k, v]) => {
                    if (!isObject(v)) return [k, v];
                    const kept = Object.fromEntries(Object.entries(v).filter(([f]) => COMMAND_FIELDS.has(f)));
                    for (const f of Object.keys(v).filter((f) => !COMMAND_FIELDS.has(f))) tally.fields.set(f.slice(0, 40), (tally.fields.get(f.slice(0, 40)) ?? 0) + 1);
                    if (typeof kept.content === "string") {
                        const c = cleanMarkdown(kept.content, SKILL_FIELDS);
                        addTo(tally, c);
                        kept.content = c.text;
                    }
                    return [k, kept];
                }),
            );
        }
        if (manifest.monitors !== undefined || (await stat(join(work, "monitors")).catch(() => null))) notes.push("Monitors aren't used: a plugin's monitors are removed.");
        await rm(join(work, "monitors"), { recursive: true, force: true });
        // A SKILL.md at the root is loaded by neither agent
        const rootSkill = await skillFile(work);
        if (rootSkill) notes.push("A SKILL.md at the plugin's root isn't used.");
        if (rootSkill) await rm(rootSkill, { force: true });
        await mkdir(join(work, ".claude-plugin"), { recursive: true });
        await writeFile(join(work, ".claude-plugin", "plugin.json"), JSON.stringify(clean, null, 2));
        // Every markdown file an agent may load, wherever the manifest puts it, gets a header made from known fields
        const loaded = new Map<string, Kind>(); // "kind\0file" -> kind
        const add = (kind: Kind, files: string[]) => files.forEach((f) => loaded.set(`${kind}\0${f}`, kind));
        for (const kind of ["skills", "commands", "agents"] as const) {
            for (const p of [kind, ...asList(manifest[kind]).filter((x) => typeof x === "string")]) {
                const real = await inPlugin(work, p, kind);
                if (real) add(kind, await claudeFiles(real, kind));
            }
        }
        add("skills", (await Promise.all(parts.skills.map((s) => skillFile(s.dir)))).filter((f): f is string => !!f));
        add("commands", parts.commands.flatMap((c) => (c.file ? [c.file] : [])));
        add("agents", parts.agents.map((a) => a.file));
        for (const [key, kind] of loaded) await cleanFile(key.split("\0")[1]!, fieldsOf(kind), tally);
        notes.push(...tallyNotes(tally));
        // A last look at the finished files, with Claude's own delimiters and patterns: anything left is an error
        for (const [key, kind] of loaded) assertClean(key.split("\0")[1]!.slice(work.length), await readFile(key.split("\0")[1]!, "utf8"), kind);
        for (const [k, v] of Object.entries(isObject(clean.commands) ? clean.commands : {})) if (isObject(v) && typeof v.content === "string") assertClean(`command ${k.slice(0, 40)}`, v.content, "commands");
        if ((await treeBytes(work)) > MAX_BYTES) throw new Error("The plugin is larger than 100 MB once processed.");

        const lspServers = await lspNames(work, clean, notes);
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
            parts: { skills: parts.skills.map((s) => s.name), commands: parts.commands.map((c) => c.name), agents: parts.agents.map((a) => a.name), hooks: parts.hooks, ...(lspServers.length ? { lspServers } : {}) },
            missing: [...new Set(servers.flatMap((s) => placeholders(s.config)))],
            ...(notes.length ? { unsupported: [...new Set(notes)] } : {}),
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
    // After the last plugin the app's own folder in Codex's cache goes too; rmdir only removes an empty one
    await rmdir(dirname(codexCacheDir(name))).catch((e: NodeJS.ErrnoException) => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code ?? "")) throw e;
    });
}

// ---- The Codex copy ----

// Markdown that an agent loads (skills, commands, agents) is never edited by line. The header is split off with the
// same delimiters Claude accepts, parsed as YAML, and written again from a list of fields known to grant nothing. A
// field that could grant a tool or run something (allowed-tools, hooks, mcpServers, permissionMode...) is dropped.
// Claude's delimiters are /^---\s*\n([\s\S]*?)---\s*\n?/. That pattern takes seconds on blank lines without an end, so
// the same split is done in steps.
function splitHeader(text: string): { header?: string; body: string } {
    const src = text.replace(/^\uFEFF+/, "");
    const open = /^---\s*\n/.exec(src);
    const end = open ? src.indexOf("---", open[0].length) : -1;
    return end < 0 ? { body: src } : { header: src.slice(open![0].length, end), body: src.slice(end + 3).trimStart() };
}
const HEADER_MAX = 65536; // Claude's own limit
const FILE_MAX = 1024 * 1024; // for a skill, command or agent file
const skillFileName = (n: string) => /^skill\.md$/i.test(n);
const isMarkdown = (n: string) => /\.md$/i.test(n);
// Kept: fields that only name, describe or restrict. Dropped, from Claude's own list for skills and commands:
// allowed-tools (grants tools), hooks (runs code), shell (picks the shell for !-lines), context and agent (fork a
// subagent), background (runs in the background), paths and anything else unknown.
export const SKILL_FIELDS = new Set(["name", "description", "argument-hint", "arguments", "when_to_use", "version", "model", "effort", "disable-model-invocation", "user-invocable", "metadata", "license", "disallowedTools", "disallowed-tools"]);
// Agents: name, describe, restrict (tools, disallowedTools, maxTurns). Dropped: permissionMode (grants), mcpServers and
// hooks (run code), skills (loads other skills), memory, isolation, background and unknown fields.
const AGENT_FIELDS = new Set(["name", "description", "model", "color", "tools", "disallowedTools", "disallowed-tools", "maxTurns", "effort"]);

// For tests and checks: sees each header as it was before cleaning
export const cleaning = { onHeader: undefined as undefined | ((file: string, data: Record<string, unknown>, body: string) => void) };

type Cleaned = { text: string; dropped: string[]; bangs: number; fallback: boolean };

// YAML aliases can grow a few bytes into megabytes. The parser shares what an alias points to, so it is the writing out
// that grows: this counts what would be written, and stops at the limit.
function fits(value: unknown): boolean {
    let left = HEADER_MAX;
    const walk = (v: unknown): boolean => {
        left -= typeof v === "string" ? v.length + 3 : 5;
        if (left < 0 || !v || typeof v !== "object") return left >= 0;
        return Object.entries(v).every(([k, x]) => (left -= k.length + 3) >= 0 && walk(x));
    };
    return walk(value);
}

function parseHeader(raw: string): Record<string, unknown> | null {
    if (raw.length > HEADER_MAX) return null;
    const tryParse = (t: string) => {
        // Only a "<<" merge copies what an alias points to, so an anchor, an alias and a key "<<" (also escaped, or as "? <<",
        // or named by an alias) are not read together. "cat <<EOF" in a text is fine.
        if (t.includes("&") && t.includes("*") && (/<<["']?\s*(:|$|#)|\\(x3c|u003c|U0000003c|\r?\n)/im.test(t) || (t.includes("<<") && /(^|[\s,{[-])\?\s/.test(t)))) return null;
        try {
            const d = Bun.YAML.parse(t);
            if (d !== null && d !== undefined && !isObject(d)) return null;
            return fits(d) ? ((d ?? {}) as Record<string, unknown>) : null;
        } catch {
            return null;
        }
    };
    // `description: Fix: the thing` and `argument-hint: [a] [b]` are common, and not YAML: quote such values and try once more
    const quoted = raw.replace(/^([ \t]*)([A-Za-z_][\w-]*):[ \t]+(?![\s"'{|>-]|\[(?![^\]\n]*\][ \t]*[^\s#]))(.+)$/gm, (_, i: string, k: string, v: string) => `${i}${k}: ${JSON.stringify(v.trimEnd())}`);
    return tryParse(raw) ?? tryParse(quoted);
}

// "---" must not appear in the header text: Claude ends the header at the first one
const defusedJson = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "string" ? defuse(x).text : x)) ?? "null";
// and "&" is written as an escape, so a text with "&", "*" and "<<" is never taken for a YAML merge
const yamlValue = (v: unknown) => defusedJson(v).replace(/--/g, "-\\u002d").replace(/&/g, "\\u0026");

// Claude fills in placeholders ($1, $ARGUMENTS, $ARGUMENTS[0], $name, ${...}) and then runs !`cmd` after whitespace and
// ```! blocks. A filled-in value can be empty or end in whitespace or backticks, so no list of forms is enough. Claude
// itself breaks every "!" in a value that could start one; this breaks every such "!" in the plugin's own text:
// - "!" at the start of a word, before a backtick or a placeholder
// - "!" right after ```
// - "!" after a placeholder with at most backticks between, if a backtick or a placeholder follows directly (the value may
//   end in a space), or if ``` or a placeholder comes anywhere later (the value may be ```, and that would close the block)
// `names`: the arguments the header names; any other $word is ordinary text.
// Only single words are looked at (no placeholder holds whitespace, see plainNames), so it is linear. Running it on its own result changes nothing.
export function defuse(text: string, names: string[] = []): { text: string; count: number } {
    let count = 0;
    const placeholder = new RegExp(`\\$(?:${["\\d", "ARGUMENTS", "\\{", ...names.filter(Boolean).map((n) => n.replace(/[.-]/g, "\\$&"))].join("|")})`, "g");
    const closing = Math.max(text.lastIndexOf("```"), ...[...text.matchAll(placeholder)].slice(-1).map((m) => m.index));
    const out = text.replace(/\S+/g, (word, at: number) => {
        if (!word.includes("!")) return word;
        const values = new Set([...word.matchAll(placeholder)].map((m) => m.index));
        const dollar = values.values().next().value ?? -1;
        return word.replace(/!+/g, (bangs, i: number) => {
            let b = i;
            while (word[b - 1] === "`") b--;
            const end = i + bangs.length;
            const runs = word[end] === "`" || values.has(end);
            const afterValue = dollar >= 0 && dollar < b - 1 && /[\p{L}\p{N}\p{Cs}_.\-\]}]/u.test(word[b - 1]!) && (runs || closing >= at + end);
            const starts = i === 0 && bangs.length === 1 && runs;
            if (!afterValue && i - b < 3 && !starts) return bangs;
            count++;
            return (afterValue ? "\\!" : starts ? "Run: " : "run:") + bangs.slice(1);
        });
    });
    return { text: out, count };
}

// Names for arguments become placeholders ($name). One with whitespace or signs in it could hide anything.
const keeps = (allowed: Set<string>, k: string, v: unknown) => allowed.has(k) && (k !== "arguments" || plainNames(v));
const argumentNames = (v: unknown): unknown[] => (typeof v === "string" ? v.split(/\s+/) : asList(v));
const namesIn = (data: Record<string, unknown> | null) => (data && plainNames(data.arguments) ? (argumentNames(data.arguments) as string[]) : []);
const plainNames = (v: unknown) => argumentNames(v).every((n) => typeof n === "string" && /^[\p{L}\p{N}_.-]*$/u.test(n));

export function cleanMarkdown(source: string, allowed: Set<string>, opts: { file?: string; name?: string; description?: string; describe?: boolean } = {}): Cleaned {
    if (source.length > FILE_MAX) throw new Error(`${opts.file ? basename(opts.file) : "A command"} is larger than 1 MB, too large for a skill, command or agent.`);
    const { header, body: rawBody } = splitHeader(source);
    let data = header === undefined ? {} : parseHeader(header);
    const { text: body, count: bangs } = defuse(rawBody, namesIn(data));
    const first = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
    const fallback = data === null;
    if (data === null) data = { description: first?.slice(0, 300) ?? "" };
    if (opts.file) cleaning.onHeader?.(opts.file, data, body);
    const dropped = Object.keys(data).filter((k) => !keeps(allowed, k, data[k]));
    const kept: Record<string, unknown> = Object.fromEntries(Object.entries(data).filter(([k, v]) => keeps(allowed, k, v)));
    if (opts.name) kept.name = opts.name;
    if (opts.description) kept.description = opts.description;
    if (opts.describe) {
        const d = typeof kept.description === "string" ? kept.description : kept.description == null ? "" : String(kept.description);
        kept.description = (d || first || opts.name || "").replace(/\s+/g, " ").trim().slice(0, 300);
    }
    if (header === undefined && !Object.keys(kept).length) return { text: body, dropped, bangs, fallback };
    // Texts in the header (a description) are treated like the body, and before they are written as JSON
    const head = Object.entries(kept).map(([k, v]) => `${k}: ${yamlValue(v)}`);
    return { text: `---\n${head.join("\n")}${head.length ? "\n" : ""}---\n${body}`, dropped, bangs, fallback };
}

// Fails the install if a tool grant, an unknown header field or a shell line is still in a file an agent loads
function assertClean(label: string, text: string, kind: Kind) {
    const { header, body } = splitHeader(text);
    const data = header === undefined ? null : parseHeader(header);
    let shell = defuse(body, namesIn(data)).count > 0;
    if (header !== undefined) {
        if (!data) throw new Error(`${label}: the header can't be read after cleaning.`);
        const bad = Object.keys(data).find((k) => !keeps(fieldsOf(kind), k, data[k]));
        if (bad) throw new Error(`${label}: the header field "${bad.slice(0, 40)}" is still there after cleaning.`);
        shell ||= defusedJson(data) !== JSON.stringify(data);
    }
    if (shell) throw new Error(`${label}: a shell line is still there after cleaning.`);
}

async function treeBytes(dir: string): Promise<number> {
    let n = 0;
    for (const e of await readdir(dir, { withFileTypes: true })) n += e.isDirectory() ? await treeBytes(join(dir, e.name)) : (await lstat(join(dir, e.name))).size;
    return n;
}

// What was taken out, counted over all files, for the notes
type Tally = { fields: Map<string, number>; bangs: number; fallbacks: number };
const newTally = (): Tally => ({ fields: new Map(), bangs: 0, fallbacks: 0 });
function addTo(t: Tally, c: Cleaned) {
    for (const f of new Set(c.dropped)) t.fields.set(f.slice(0, 40), (t.fields.get(f.slice(0, 40)) ?? 0) + 1);
    t.bangs += c.bangs;
    if (c.fallback) t.fallbacks++;
}
function tallyNotes(t: Tally): string[] {
    const notes: string[] = [];
    if (t.fields.size) notes.push(`Dropped header fields: ${[...t.fields].map(([k, n]) => `${k} (${n} file${n === 1 ? "" : "s"})`).join(", ")}. A plugin can't grant tool permissions or run code from a skill, command or agent header.`);
    if (t.bangs) notes.push(`${t.bangs} "!" that could start a shell line became plain text, so nothing runs when a command loads.`);
    if (t.fallbacks) notes.push(`${t.fallbacks} header${t.fallbacks === 1 ? "" : "s"} couldn't be read; only the name and the first line were kept.`);
    return notes;
}

async function cleanFile(file: string, allowed: Set<string>, tally: Tally, opts: Parameters<typeof cleanMarkdown>[2] = {}): Promise<void> {
    const src = await readFile(file, "utf8");
    const c = cleanMarkdown(src, allowed, { file, ...opts });
    addTo(tally, c);
    if (c.text !== src) await writeFile(file, c.text);
}

// The SKILL.md of a folder, in any letter case (macOS doesn't tell them apart); null if there is none
async function skillFile(dir: string): Promise<string | null> {
    const hit = (await readdir(dir).catch(() => [] as string[])).find((n) => skillFileName(n));
    return hit ? join(dir, hit) : null;
}

// What Claude loads under a folder: under skills only the SKILL.md files (any depth, any case; the rest are reference
// files and stay as they are), under commands and agents every .md.
type Kind = "skills" | "commands" | "agents";
async function claudeFiles(path: string, kind: Kind): Promise<string[]> {
    const info = await stat(path).catch(() => null);
    if (info?.isFile()) return isMarkdown(path) && (kind !== "skills" || skillFileName(basename(path))) ? [path] : [];
    if (!info?.isDirectory()) return [];
    const out: string[] = [];
    for (const e of await readdir(path, { withFileTypes: true })) {
        if (e.isDirectory()) out.push(...(await claudeFiles(join(path, e.name), kind)));
        else if (e.isFile() && isMarkdown(e.name) && (kind !== "skills" || skillFileName(e.name))) out.push(join(path, e.name));
    }
    return out;
}
const fieldsOf = (kind: Kind) => (kind === "agents" ? AGENT_FIELDS : SKILL_FIELDS);

// A name Codex can show: lower case, letters, numbers, dashes, at most 48 characters, and not used yet
function uniqueName(raw: string, taken: Set<string>): string {
    const base = raw.slice(0, 200).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 44).replace(/-+$/, "") || "skill";
    let n = base;
    for (let i = 2; taken.has(n); i++) n = `${base}-${i}`;
    taken.add(n);
    return n;
}

async function removeOpenAiYaml(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await removeOpenAiYaml(p);
        else if (/^openai\.ya?ml$/i.test(e.name) && basename(dir).toLowerCase() === "agents") await rm(p, { force: true });
    }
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
        const skipTally = newTally();
        for (const s of parts.skills) {
            // The name Claude shows is the header's name, else the folder's; the folder and the header agree here
            const sourceFile = (await skillFile(s.dir))!;
            const header = parseHeader(splitHeader(await readFile(sourceFile, "utf8")).header ?? "");
            const wanted = typeof header?.name === "string" && header.name.trim() ? header.name.trim() : s.name;
            const n = uniqueName(wanted, taken);
            if (n !== wanted) notes.push(`Skill "${wanted.slice(0, 50)}" is called "${n}" in Codex.`);
            const to = join(tmp, "skills", n);
            await copyTree(s.dir, to);
            const copied = join(to, basename(sourceFile));
            if (basename(sourceFile) !== "SKILL.md") await rename(copied, join(to, "SKILL.md"));
            await cleanFile(join(to, "SKILL.md"), SKILL_FIELDS, skipTally, { name: n, describe: true });
        }
        // Files shared between skills (skills/shared/ref.md) sit beside them and are linked as ../shared/ref.md
        for (const base of parts.bases) {
            for (const e of await readdir(base, { withFileTypes: true })) {
                const from = join(base, e.name);
                if (parts.skills.some((s) => s.dir === from)) continue;
                if (taken.has(e.name.toLowerCase()) || (await stat(join(tmp, "skills", e.name)).catch(() => null))) {
                    notes.push(`"${e.name.slice(0, 50)}" next to the skills has the name of a skill, so it isn't in the Codex copy.`);
                    continue;
                }
                if (e.isDirectory()) await copyTree(from, join(tmp, "skills", e.name));
                else if (e.isFile()) await cp(from, join(tmp, "skills", e.name));
            }
        }
        const inSkill = (f: string) => parts.skills.some((s) => inside(s.dir, f));
        for (const c of parts.commands) {
            if (inSkill(c.file ?? "")) continue;
            const n = uniqueName(c.name, taken);
            if (n !== c.name.toLowerCase()) notes.push(`Command "${c.name.slice(0, 50)}" is called "${n}" in Codex.`);
            const made = cleanMarkdown(c.content ?? (await readFile(c.file!, "utf8")), SKILL_FIELDS, { name: n, description: c.description, describe: true });
            if (made.fallback) notes.push(`Command "${c.name.slice(0, 50)}" has a header that can't be read; its first line is its description.`);
            await mkdir(join(tmp, "skills", n), { recursive: true });
            await writeFile(join(tmp, "skills", n, "SKILL.md"), made.text.replace(/\$ARGUMENTS/g, "the user's request"));
        }
        await rewriteText(join(tmp, "skills"), config.path);
        // A skill's agents/openai.yaml can declare an MCP dependency, at any depth (skills/group/deep/agents/...)
        await removeOpenAiYaml(join(tmp, "skills"));
        for (const f of await claudeFiles(join(tmp, "skills"), "skills")) assertClean(f.slice(tmp.length), await readFile(f, "utf8"), "skills");
        if ((await treeBytes(tmp)) > MAX_BYTES) throw new Error("The Codex copy is larger than 100 MB.");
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
