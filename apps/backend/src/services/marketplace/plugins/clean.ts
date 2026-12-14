import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { asList, isObject } from "./paths";

// Markdown that an agent loads (skills, commands, agents) is never edited by line. The header is split off with the
// same delimiters Claude accepts, parsed as YAML, and written again from a list of fields known to grant nothing. A
// field that could grant a tool or run something (allowed-tools, hooks, mcpServers, permissionMode...) is dropped.
// Claude's delimiters are /^---\s*\n([\s\S]*?)---\s*\n?/. That pattern takes seconds on blank lines without an end, so
// the same split is done in steps.
export function splitHeader(text: string): { header?: string; body: string } {
    const src = text.replace(/^\uFEFF+/, "");
    const open = /^---\s*\n/.exec(src);
    const end = open ? src.indexOf("---", open[0].length) : -1;
    return end < 0 ? { body: src } : { header: src.slice(open![0].length, end), body: src.slice(end + 3).trimStart() };
}
const HEADER_MAX = 65536; // Claude's own limit
const FILE_MAX = 1024 * 1024; // for a skill, command or agent file
export const skillFileName = (n: string) => /^skill\.md$/i.test(n);
export const isMarkdown = (n: string) => /\.md$/i.test(n);
// Kept: fields that only name, describe or restrict. Dropped, from Claude's own list for skills and commands:
// allowed-tools (grants tools), hooks (runs code), shell (picks the shell for !-lines), context and agent (fork a
// subagent), background (runs in the background), paths and anything else unknown.
export const SKILL_FIELDS = new Set(["name", "description", "argument-hint", "arguments", "when_to_use", "version", "model", "effort", "disable-model-invocation", "user-invocable", "metadata", "license", "disallowedTools", "disallowed-tools"]);
// Agents: name, describe, restrict (tools, disallowedTools, maxTurns). Dropped: permissionMode (grants), mcpServers and
// hooks (run code), skills (loads other skills), memory, isolation, background and unknown fields.
const AGENT_FIELDS = new Set(["name", "description", "model", "color", "tools", "disallowedTools", "disallowed-tools", "maxTurns", "effort"]);

// For tests and checks: sees each header as it was before cleaning
export const cleaning = { onHeader: undefined as undefined | ((file: string, data: Record<string, unknown>, body: string) => void) };

export type Cleaned = { text: string; dropped: string[]; bangs: number; fallback: boolean };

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

export function parseHeader(raw: string): Record<string, unknown> | null {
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
export function assertClean(label: string, text: string, kind: Kind) {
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

// What Claude loads under a folder: under skills only the SKILL.md files (any depth, any case; the rest are reference
// files and stay as they are), under commands and agents every .md.
export type Kind = "skills" | "commands" | "agents";
export async function claudeFiles(path: string, kind: Kind): Promise<string[]> {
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
export const fieldsOf = (kind: Kind) => (kind === "agents" ? AGENT_FIELDS : SKILL_FIELDS);
