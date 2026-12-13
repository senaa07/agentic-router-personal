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
    let files = 0;
    let bytes = 0;
    const walk = async (from: string, to: string, depth: number): Promise<void> => {
        if (depth > 30) throw new Error("The plugin has folders nested more than 30 levels deep.");
        await mkdir(to, { recursive: true });
        for (const e of await readdir(from, { withFileTypes: true })) {
            if (e.name === ".git") continue;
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
            if (++files > MAX_FILES) throw new Error(`The plugin has more than ${MAX_FILES} files.`);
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

type Acquired = { dir: string; subpath: string; commit?: string; source: string; localId?: string };

// Shallow fetch of exactly one commit: the pinned sha, else the ref, else the default branch
async function fetchRepo(url: string, into: string, sha?: string, ref?: string): Promise<string> {
    if (sha !== undefined && !/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error("The catalogue's sha isn't a commit id.");
    if (ref !== undefined && !/^[\w][\w./@+-]{0,200}$/.test(ref)) throw new Error("The catalogue's ref isn't a plain branch or tag name.");
    await mkdir(into, { recursive: true });
    await git(into, ["init", "-q"]);
    await git(into, ["fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--", url, sha ?? ref ?? "HEAD"]);
    await git(into, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    return git(into, ["rev-parse", "HEAD"]);
}

async function acquire(entry: CatalogPlugin | { path: string }, tmp: string): Promise<Acquired> {
    if (!("source" in entry)) {
        const dir = resolve(entry.path);
        if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(`Plugin folder not found: ${dir}`);
        return { dir, subpath: "", source: `folder ${dir}`, localId: createHash("sha256").update(await realpath(dir)).digest("hex").slice(0, 8) };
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
    if (isAbsolute(subpath) || subpath.split(/[\\/]/).includes("..")) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" leaves the repository.`);
    const repo = join(tmp, "repo");
    const commit = await fetchRepo(url, repo, text(src.sha, "sha"), text(src.ref, "ref"));
    const dir = resolve(repo, subpath);
    const real = await realpath(dir).catch(() => null);
    if (!real || !inside(await realpath(repo), real)) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't in the repository.`);
    if (!(await stat(real)).isDirectory()) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't a folder.`);
    const shown = url.replace(/\.git$/, "") + (subpath && kind !== "marketplace" ? ` (${subpath})` : "");
    return { dir: real, subpath, commit, source: `${shown} @ ${commit.slice(0, 12)}` };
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
    if (isAbsolute(p) || !inside(root, full)) throw new Error(`The plugin's ${what} path "${p.slice(0, 80)}" leaves the plugin.`);
    const real = await realpath(full).catch(() => null);
    if (real && !inside(await realpath(root), real)) throw new Error(`The plugin's ${what} path "${p.slice(0, 80)}" leaves the plugin.`);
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
    commands: { name: string; file: string }[];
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
    const skills = new Map<string, { name: string; dir: string }>();
    for (const dir of await find("skills", "skills")) {
        if (!(await stat(dir)).isDirectory()) continue;
        const candidates = (await stat(join(dir, "SKILL.md")).catch(() => null)) ? [dir] : (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
        for (const d of candidates) if ((await stat(join(d, "SKILL.md")).catch(() => null))?.isFile()) skills.set(d, { name: basename(d), dir: d });
    }
    const md = async (field: string) => {
        const seen = new Map<string, { name: string; file: string }>();
        for (const p of await find(field, field)) {
            const s = await stat(p);
            for (const f of s.isDirectory() ? await mdFiles(p) : p.endsWith(".md") ? [{ name: basename(p, ".md"), file: p }] : []) seen.set(f.file, f);
        }
        return [...seen.values()];
    };
    const hooksFile = await stat(join(root, "hooks", "hooks.json")).catch(() => null);
    return { skills: [...skills.values()], commands: await md("commands"), agents: await md("agents"), hooks: !!hooksFile || manifest.hooks !== undefined };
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
        if (def !== undefined) return def;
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

// Fills the values the user typed in; null if one is still missing
export function fillServer(c: PluginServer["config"], values: Record<string, string>): PluginServer["config"] | null {
    if (placeholders(c).some((n) => !Object.hasOwn(values, n))) return null;
    const f = (s: string) => s.replace(/\$\{([A-Za-z0-9_.]+)\}/g, (all, n: string) => (Object.hasOwn(values, n) ? values[n]! : all));
    const map = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, f(v)]));
    return c.kind === "stdio" ? { ...c, command: f(c.command), args: c.args.map(f), env: map(c.env) } : { ...c, url: f(c.url), headers: map(c.headers) };
}

// ---- Installing ----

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
                servers.push({ name: sn, config: toServer(raw, sx) });
                sx.missing.forEach((m) => x.missing.add(m));
            } catch (e) {
                notes.push(`MCP server "${key.slice(0, 40)}" isn't used: ${(e as Error).message}.`);
            }
        }
        // The servers live on the integration only: the copy Claude loads has none, or they would start twice
        await rm(join(work, ".mcp.json"), { force: true });
        for (const item of asList(manifest.mcpServers)) {
            if (typeof item === "string" && item.endsWith(".json")) {
                const real = await inPlugin(work, item, "mcpServers");
                if (real) await rm(real, { force: true });
            }
        }
        delete manifest.mcpServers;
        await mkdir(join(work, ".claude-plugin"), { recursive: true });
        await writeFile(join(work, ".claude-plugin", "plugin.json"), JSON.stringify(manifest, null, 2));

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
            missing: [...x.missing],
            ...(notes.length ? { unsupported: notes } : {}),
        };
        await ensureCodexCopy(name, config);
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

// Codex loads skills only: commands become skills, and hooks (they need a trust step) and subagents are left out.
function commandToSkill(name: string, source: string): string {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
    const body = m ? source.slice(m[0].length) : source;
    const fm = /^description:\s*(.*)$/m.exec(m?.[1] ?? "")?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
    const first = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean);
    const description = (fm || first || name).slice(0, 300);
    // $ARGUMENTS was what the user typed after the command; here it is the user's request
    return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n${body.replace(/\$ARGUMENTS/g, "the user's request")}`;
}

// Copies the installed plugin into Codex's plugin cache (a real copy: a symlink isn't loaded). Nothing else in the
// Codex home is touched. Does nothing if the copy is there; the caller can call it before every run.
export async function ensureCodexCopy(name: string, config: PluginConfig): Promise<void> {
    if (!integrationName.safeParse(name).success) throw new Error("Names are letters, numbers and dashes (max 40).");
    const version = safeVersion(config.version || "local");
    const dest = join(codexCacheDir(name), version);
    if ((await stat(join(dest, ".claude-plugin", "plugin.json")).catch(() => null))?.isFile()) return;
    if (!(await stat(config.path).catch(() => null))?.isDirectory()) throw new Error(`The plugin's files are missing (${config.path}). Install it again.`);
    await rm(codexCacheDir(name), { recursive: true, force: true });
    const tmp = join(codexCacheDir(name), `.tmp-${randomUUID().slice(0, 8)}`);
    try {
        await copyTree(config.path, tmp);
        const manifest = ((await readJson(join(tmp, ".claude-plugin", "plugin.json"), "plugin.json")) ?? {}) as Record<string, unknown>;
        const notes: string[] = [];
        const parts = await components(tmp, manifest, notes);
        for (const hook of ["hooks", ...asList(manifest.hooks).filter((h) => typeof h === "string")]) {
            const real = await inPlugin(tmp, hook, "hooks");
            if (real) await rm(real, { recursive: true, force: true });
        }
        for (const f of parts.agents) await rm(f.file, { force: true });
        await rm(join(tmp, "agents"), { recursive: true, force: true });
        const taken = new Set(parts.skills.map((s) => s.name.toLowerCase()));
        for (const c of parts.commands) {
            const skill = c.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "command";
            if (taken.has(skill)) continue; // a skill of that name wins
            taken.add(skill);
            await mkdir(join(tmp, "skills", skill), { recursive: true });
            await writeFile(join(tmp, "skills", skill, "SKILL.md"), commandToSkill(skill, await readFile(c.file, "utf8")));
        }
        for (const c of parts.commands) await rm(c.file, { force: true });
        await rm(join(tmp, "commands"), { recursive: true, force: true });
        for (const k of ["hooks", "agents", "commands"]) delete manifest[k];
        if (manifest.skills !== undefined) manifest.skills = [...asList(manifest.skills), "./skills"];
        await writeFile(join(tmp, ".claude-plugin", "plugin.json"), JSON.stringify(manifest, null, 2));
        await rename(tmp, dest);
    } catch (e) {
        await rm(codexCacheDir(name), { recursive: true, force: true });
        throw e;
    }
}

// The Codex setting that turns these plugins on for one run. Passed as a raw override with an inline table:
// the SDK's object form would write a quoted key in a dotted path, which Codex doesn't accept here.
export const codexPluginOverride = (names: string[]): string | undefined =>
    names.length ? `plugins={${names.map((n) => `${JSON.stringify(codexPluginKey(n))}={enabled=true}`).join(",")}}` : undefined;
