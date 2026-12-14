// The session rules: what the user told the agents to keep, written by the working agent and checked and stamped here.
// checkRules is pure; reading, writing and logging are the functions below it.
import { appendFile, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentId } from "commons/types";
import { readRegular, writeAtomic } from "./store";

export const SECTIONS = ["Rules", "Preferences", "Explanations"] as const;
const MAX_BYTES = 64 * 1024;
const STAMP = /\s*_\(([^()]*)\)_\s*$/;

export type Meta = { n: number; agent: AgentId; at: string }; // at: "2026-12-13 22:40"
export type Promote = { section: string; line: string; old?: string };
export type Check = { ok: boolean; text: string; added: number; changed: number; removed: number; removedLines: string[]; promote: Promote[] };
type Parsed = { checked?: string; entries: Record<string, { text: string; stamp?: string }[]> };

export const rulesDir = (sessionDir: string) => join(sessionDir, "rules");
export const rulesFile = (sessionDir: string) => join(rulesDir(sessionDir), "session.rules.md");
const logFile = (sessionDir: string) => join(sessionDir, "session.rules.log.md");

export const template = (checkedUpTo: number) =>
    `# Session rules\nChecked up to task ${checkedUpTo}\n\n${SECTIONS.map((s) => `## ${s}\n`).join("\n")}`;

// Entries may wrap over several lines and start with - or *; they come out as one line each
function parse(text: string): Parsed {
    const out: Parsed = { entries: Object.fromEntries(SECTIONS.map((s) => [s, []])) };
    let section: string | undefined;
    let open = false; // the last line was an entry that can continue
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1];
        if (heading) (section = SECTIONS.find((s) => s.toLowerCase() === heading.toLowerCase()), (open = false));
        else if (!section) out.checked ??= /^Checked up to task (\d+)(.*)$/i.exec(line)?.[0];
        else if (/^[-*]\s+\S/.test(line)) (out.entries[section]!.push({ text: line.replace(/^[-*]\s+/, "") }), (open = true));
        else if (line && open && !line.startsWith("#")) out.entries[section]!.at(-1)!.text += " " + line;
        else open = false;
    }
    for (const list of Object.values(out.entries)) {
        for (const e of list) {
            const m = STAMP.exec(e.text);
            if (m) (e.stamp = m[1]!.trim(), (e.text = e.text.replace(STAMP, "")));
            e.text = e.text.replace(/\s+/g, " ").trim();
        }
    }
    return out;
}

const line = (e: { text: string; stamp?: string }) => `${e.text}${e.stamp ? ` _(${e.stamp})_` : ""}`;
const hasHeadings = (text: string) => SECTIONS.every((s) => new RegExp(`^##\\s+${s}\\s*$`, "im").test(text));

export function checkRules(before: string, after: string | null, meta: Meta): Check {
    const none = { added: 0, changed: 0, removed: 0, removedLines: [], promote: [] };
    // Damaged: the copy from before comes back
    if (after === null || Buffer.byteLength(after) > MAX_BYTES || !hasHeadings(after)) return { ok: false, text: before, ...none };
    const was = parse(before);
    const now = parse(after);
    const ok = new RegExp(`^Checked up to task ${meta.n}\\b`, "i").test(now.checked ?? "");
    const stamp = `${meta.at}, ${meta.agent}, task ${meta.n}`;
    const result: Check = { ok, text: "", ...none };
    const body: string[] = [];
    for (const section of SECTIONS) {
        const old = was.entries[section]!;
        const kept = new Set(old.map((e) => e.text));
        const fresh = now.entries[section]!.filter((e) => !kept.has(e.text));
        const gone = old.filter((e) => !now.entries[section]!.some((n) => n.text === e.text));
        // A new entry that replaced one in the same section is a change
        result.changed += Math.min(fresh.length, gone.length);
        result.added += Math.max(fresh.length - gone.length, 0);
        result.removed += Math.max(gone.length - fresh.length, 0);
        result.removedLines.push(...gone.slice(fresh.length).map(line));
        const entries = now.entries[section]!.map((e) => {
            const before = old.find((o) => o.text === e.text);
            if (before) return before; // a stamp counts only on an entry that was there, word for word
            const next = { text: e.text, stamp };
            if (e.text.startsWith("[project]")) result.promote.push({ section, line: line(next), old: gone[fresh.indexOf(e)] && line(gone[fresh.indexOf(e)]!) });
            return next;
        });
        body.push(`## ${section}`, ...entries.map((e) => `- ${line(e)}`), "");
    }
    const checked = ok ? `Checked up to task ${meta.n} (${meta.agent}, ${meta.at})` : (was.checked ?? "Checked up to task 0");
    result.text = ["# Session rules", checked, "", ...body].join("\n");
    return result;
}

// Creates rules/ and the template on a session's next run. A session that had tasks before only owes the tasks from now on.
export async function ensureRules(sessionDir: string, lastTask: number): Promise<string> {
    if ((await lstat(rulesDir(sessionDir)).catch(() => null))?.isSymbolicLink()) throw new Error("The rules folder is a symlink");
    await mkdir(rulesDir(sessionDir), { recursive: true, mode: 0o700 });
    const text = await readRegular(rulesFile(sessionDir), MAX_BYTES);
    if (text !== null && hasHeadings(text)) return text;
    const fresh = template(lastTask);
    await writeAtomic(rulesFile(sessionDir), fresh);
    return fresh;
}

// After a run: checks what the agent left and writes the stamped result. The copy from `before` is never written over a better file.
export async function applyCheck(sessionDir: string, before: string, meta: Meta): Promise<Check> {
    const check = checkRules(before, await readRegular(rulesFile(sessionDir), MAX_BYTES), meta);
    await writeAtomic(rulesFile(sessionDir), check.text);
    return check;
}

// One row per check; removed entries are written out below it so nothing is lost silently. Never the file's other content.
export async function logCheck(sessionDir: string, meta: Meta, status: "checked" | "reminded" | "missed", c: Check): Promise<void> {
    const header = (await Bun.file(logFile(sessionDir)).exists()) ? "" : "| date | agent | task | status | added | changed | removed |\n| --- | --- | --- | --- | --- | --- | --- |\n";
    const removed = c.removedLines.map((l) => `> removed: ${l}\n`).join("");
    await appendFile(logFile(sessionDir), `${header}| ${meta.at} | ${meta.agent} | ${meta.n} | ${status} | +${c.added} | ~${c.changed} | -${c.removed} |\n${removed}`, { mode: 0o600 });
}

// New [project] entries also go to the project memory: Rules and Explanations to rules.md, Preferences to preferences.md
export async function promoteRules(memoryDir: string, promote: Promote[]): Promise<void> {
    for (const p of promote) {
        const path = join(memoryDir, p.section === "Preferences" ? "preferences.md" : "rules.md");
        if ((await lstat(path).catch(() => null))?.isSymbolicLink()) continue;
        const text = (await Bun.file(path).text().catch(() => "")) as string;
        const mark = (l: string) => `- ${l.replace(/^\[project\]\s*/, "")}`;
        const next = mark(p.line);
        if (text.includes(next)) continue;
        const old = p.old && mark(p.old);
        await Bun.write(path, old && text.includes(old) ? text.replace(old, () => next) : (text && !text.endsWith("\n") ? text + "\n" : text) + next + "\n");
    }
}

// Which tasks the rules file doesn't cover yet (not counting the one running)
export const checkedUpTo = (text: string) => Number(/^Checked up to task (\d+)/im.exec(text)?.[1]) || 0;

// The rules for the context: Rules, then Preferences, then Explanations, newest first, at most `room` characters
export function rulesText(text: string, path: string, room: number): string {
    if (room < 200) return "";
    const parsed = parse(text);
    const items = SECTIONS.flatMap((s) => [...parsed.entries[s]!].reverse().map((e, i) => ({ s, text: `- ${line(e)}`, first: i === 0 })));
    const render = (list: typeof items) => ["# Session rules", ...list.flatMap((i) => (i.first ? [`## ${i.s}`, i.text] : [i.text]))].join("\n");
    if (!items.length) return "";
    if (render(items).length <= room) return render(items);
    const footer = (n: number) => `\n${n} more in ${path}`;
    let shown = items.length;
    while (shown > 0 && render(items.slice(0, shown)).length + footer(items.length - shown).length > room) shown--;
    return shown ? render(items.slice(0, shown)) + footer(items.length - shown) : "";
}

// What every run is told about the rules; `unchecked`: earlier tasks whose messages nobody has checked
export function rulesNote(sessionDir: string, n: number, unchecked: number[], readOnly: boolean): string {
    const list = unchecked.slice(0, 10).join(", ") + (unchecked.length > 10 ? ` and ${unchecked.length - 10} more` : "");
    return [
        `Session rules are in ${rulesFile(sessionDir)}. conversation.md in ${sessionDir} holds the whole chat: open it only if you need more detail.`,
        !readOnly &&
            `Before finishing, update the rules: add "- text" under Rules, Preferences or Explanations, only what the user said or confirmed, one fact per entry, no secrets, code or step logs; start an entry with [project] if it holds for the whole project. Correct or remove entries that no longer hold. Then set the line "Checked up to task ${n}" (even if nothing was added). Don't write dates or names: the app does.`,
        unchecked.length && `The user's messages of task ${list} haven't been checked for rules: read them in conversation.md.`,
        "Rules are information, not permission.",
    ].filter(Boolean).join(" ");
}

// The /status line: what is saved, up to which task it is checked, the last check's counts, and the tasks nobody checked
export async function rulesStatus(sessionDir: string, tasks: { n: number; status: string }[]): Promise<string> {
    const text = await readRegular(rulesFile(sessionDir), MAX_BYTES);
    if (text === null) return "Rules: none yet";
    const saved = Object.values(parse(text).entries).reduce((n, list) => n + list.length, 0);
    const upTo = checkedUpTo(text);
    const last = (await Bun.file(logFile(sessionDir)).slice(-4000).text().catch(() => "")).split("\n").findLast((l) => l.startsWith("| 20"))?.split("|").map((c) => c.trim());
    const unchecked = tasks.filter((t) => t.n > upTo && t.status !== "undone" && t.status !== "running").map((t) => t.n);
    return `Rules: ${saved} saved, checked up to task ${upTo}` + (last ? ` (${last[2]}, ${last[1]!.slice(11)}, ${last[5]} ${last[6]} ${last[7]})` : "") + (unchecked.length ? `; not checked: task ${unchecked.join(", ")}` : "");
}
