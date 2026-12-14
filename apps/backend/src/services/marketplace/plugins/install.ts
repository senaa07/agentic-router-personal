import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type PluginServer, integrationName } from "commons/types";
import type { CatalogPlugin } from "../catalog";
import { assertNamesFree } from "../names";
import { SKILL_FIELDS, assertClean, claudeFiles, cleanMarkdown, fieldsOf } from "./clean";
import { addTo, cleanFile, ensureCodexCopy, newTally, tallyNotes } from "./codexCopy";
import { MAX_BYTES, acquire, copyTree, treeBytes } from "./fetch";
import { asList, codexCacheDir, codexHome, dataDir, isObject, pluginsDir, safeVersion } from "./paths";
import { COMMAND_FIELDS, KNOWN_FIELDS, catalogManifest, components, hasStray, inPlugin, lspNames, placeholders, readJson, readServers, serverName, skillFile, toServer } from "./read";
import type { Kind } from "./clean";
import type { PluginConfig } from "./paths";
import type { Expander } from "./read";
import {  } from "../../memory/store";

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

// Folders a crash left behind; run at startup, before anything installs
export async function clearPluginTemp(): Promise<void> {
    const sweep = async (dir: string, prefix: string) => {
        for (const e of await readdir(dir).catch(() => [] as string[])) if (e.startsWith(prefix)) await rm(join(dir, e), { recursive: true, force: true });
    };
    await sweep(pluginsDir(), ".tmp-");
    await sweep(join(codexHome(), "plugins", "cache"), ".agenticrouter-tmp-");
}
