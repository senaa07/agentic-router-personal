import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { integrationName } from "commons/types";
import { SKILL_FIELDS, assertClean, claudeFiles, cleanMarkdown, parseHeader, splitHeader } from "./clean";
import { MAX_BYTES, copyTree, treeBytes } from "./fetch";
import { codexCacheDir, codexHome, codexPluginKey, inside, safeVersion } from "./paths";
import { components, readJson, skillFile } from "./read";
import type { Cleaned } from "./clean";
import type { PluginConfig } from "./paths";

// What was taken out, counted over all files, for the notes
type Tally = { fields: Map<string, number>; bangs: number; fallbacks: number };
export const newTally = (): Tally => ({ fields: new Map(), bangs: 0, fallbacks: 0 });
export function addTo(t: Tally, c: Cleaned) {
    for (const f of new Set(c.dropped)) t.fields.set(f.slice(0, 40), (t.fields.get(f.slice(0, 40)) ?? 0) + 1);
    t.bangs += c.bangs;
    if (c.fallback) t.fallbacks++;
}
export function tallyNotes(t: Tally): string[] {
    const notes: string[] = [];
    if (t.fields.size) notes.push(`Dropped header fields: ${[...t.fields].map(([k, n]) => `${k} (${n} file${n === 1 ? "" : "s"})`).join(", ")}. A plugin can't grant tool permissions or run code from a skill, command or agent header.`);
    if (t.bangs) notes.push(`${t.bangs} "!" that could start a shell line became plain text, so nothing runs when a command loads.`);
    if (t.fallbacks) notes.push(`${t.fallbacks} header${t.fallbacks === 1 ? "" : "s"} couldn't be read; only the name and the first line were kept.`);
    return notes;
}

export async function cleanFile(file: string, allowed: Set<string>, tally: Tally, opts: Parameters<typeof cleanMarkdown>[2] = {}): Promise<void> {
    const src = await readFile(file, "utf8");
    const c = cleanMarkdown(src, allowed, { file, ...opts });
    addTo(tally, c);
    if (c.text !== src) await writeFile(file, c.text);
}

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

// The Codex setting that turns these plugins on for one run. Passed as a raw override with an inline table:
// the SDK's object form would write a quoted key in a dotted path, which Codex doesn't accept here.
export const codexPluginOverride = (names: string[]): string | undefined =>
    names.length ? `plugins={${names.map((n) => `${JSON.stringify(codexPluginKey(n))}={enabled=true}`).join(",")}}` : undefined;
