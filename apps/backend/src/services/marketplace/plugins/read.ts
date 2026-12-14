import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginServer } from "commons/types";
import type { CatalogPlugin } from "../catalog";
import { isMarkdown, skillFileName } from "./clean";
import { MCPB } from "./fetch";
import { asList, inside, isObject } from "./paths";

export async function readJson(path: string, what: string): Promise<unknown> {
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
export async function inPlugin(root: string, p: unknown, what: string): Promise<string | null> {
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
export async function components(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<Components> {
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

export async function readServers(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<Map<string, unknown>> {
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
export async function lspNames(root: string, manifest: Record<string, unknown>, notes: string[]): Promise<string[]> {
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
export type Expander = { root: string; data: string; missing: Set<string> };
const expand = (s: string, x: Expander) =>
    s.replace(/\$\{([A-Za-z0-9_.]+)(?::-((?:[^}$]|\$(?!\{))*))?\}/g, (all, name: string, def?: string) => {
        if (name === "CLAUDE_PLUGIN_ROOT") return x.root;
        if (name === "CLAUDE_PLUGIN_DATA") return x.data;
        if (def !== undefined) return def; // one that holds another variable isn't matched, and is refused as a stray ${
        x.missing.add(name);
        return all;
    });

export function toServer(raw: unknown, x: Expander): PluginServer["config"] {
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

export const serverName = (n: string) => n.slice(0, 200).replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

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

export const KNOWN_FIELDS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords", "skills", "commands", "agents", "hooks", "outputStyles", "lspServers"] as const;
export const COMMAND_FIELDS = new Set(["source", "content", "description", "argument-hint", "model"]);
const FROM_CATALOGUE = ["name", "description", "version", "author", "homepage", "skills", "commands", "agents", "hooks", "mcpServers"] as const;

// With no plugin.json, the catalogue entry is the manifest
export const catalogManifest = (e: CatalogPlugin): Record<string, unknown> =>
    Object.fromEntries(FROM_CATALOGUE.flatMap((k) => (e[k] === undefined || e[k] === null ? [] : [[k, e[k]]])));

// The SKILL.md of a folder, in any letter case (macOS doesn't tell them apart); null if there is none
export async function skillFile(dir: string): Promise<string | null> {
    const hit = (await readdir(dir).catch(() => [] as string[])).find((n) => skillFileName(n));
    return hit ? join(dir, hit) : null;
}
