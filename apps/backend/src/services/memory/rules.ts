// The session rules: what the user told the agents to keep, written by the working agent and checked and stamped here.
// checkRules is pure; reading, writing and logging are the functions below it.
import { appendFile, constants, lstat, mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { readRegular, writeAtomic } from "./store";

export const SECTIONS = ["Rules", "Preferences", "Explanations"] as const;
const MAX_BYTES = 64 * 1024;
const PROMOTE_MAX = 500;
const ENTRY_MAX = 2000;

// One format for every date the app writes (stamps, log, conversation.md): local time
export const stamp = (d: string | number | Date = new Date()) => new Date(d).toLocaleString("sv").slice(0, 16);

export type Meta = { n: number; agent: string; at: string };
// Promotion to the project memory: line is the new entry, old the one it replaces or removes (either may be missing)
export type Promote = { section: string; line?: string; old?: string };
export type Check = { ok: boolean; damaged?: boolean; text: string; added: number; changed: number; removed: number; log: string[]; promote: Promote[] };
type Entry = { text: string; stamp?: string };
type Parsed = { checked?: string; entries: Record<string, Entry[]>; cut: string[] }; // cut: full text of entries that were over the limit

export const rulesDir = (sessionDir: string) => join(sessionDir, "rules");
export const rulesFile = (sessionDir: string) => join(rulesDir(sessionDir), "session.rules.md");
const logFile = (sessionDir: string) => join(sessionDir, "session.rules.log.md");
const copyFile = (sessionDir: string) => join(sessionDir, "session.rules.copy.md"); // the app's own copy of the last checked text; agents can't write here

export const template = (checkedUpTo: number) => `# Session rules\nChecked up to task ${checkedUpTo}\n\n${SECTIONS.map((s) => `## ${s}\n`).join("\n")}`;

// Trailing stamps (all of them) come off with string functions: no backtracking
function unstamp(text: string): Entry {
    let t = text.trimEnd();
    let stamp: string | undefined;
    for (;;) {
        const i = t.endsWith(")_") ? t.lastIndexOf("_(") : -1;
        if (i < 0 || t.slice(i + 2, -2).includes("(")) break;
        stamp ??= t.slice(i + 2, -2).trim();
        t = t.slice(0, i).trimEnd();
    }
    return { text: t.replace(/\s+/g, " ").trim(), stamp };
}

// What agents commonly write: any bullet, wrapped lines, plain lines. Nothing vanishes: text outside the three sections goes to Explanations.
function parse(text: string): Parsed {
    const out: Parsed = { entries: Object.fromEntries(SECTIONS.map((s) => [s, []])), cut: [] };
    let section: string = "Explanations";
    let open: Entry | undefined; // the entry an indented line continues
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || /^#\s+session rules$/i.test(line)) continue;
        const checked = /^(?:[-*+•]\s+)?\**\s*Checked up to task (\d+)\b(.*)$/i.exec(line);
        if (checked && !out.checked) {
            out.checked = `Checked up to task ${checked[1]}${checked[2]!.replace(/\*+/g, "")}`.trimEnd();
            continue;
        }
        if (/^#{1,6}\s/.test(line)) {
            const name = line.replace(/^#+\s*/, "").trim();
            section = SECTIONS.find((s) => s.toLowerCase() === name.toLowerCase()) ?? "Explanations";
            open = undefined;
            continue;
        }
        const bullet = /^(?:[-*+•]|\d{1,3}[.)])\s+(\S.*)$/.exec(line)?.[1];
        if (!bullet && open && /^\s/.test(raw)) {
            open.text += " " + line;
            continue;
        }
        open = { text: bullet ?? line };
        out.entries[section]!.push(open);
    }
    // The stamp comes off before an entry is cut, so it is never cut in half; what is cut is logged in full by the caller
    for (const [name, list] of Object.entries(out.entries)) {
        out.entries[name] = list.map((e) => unstamp(e.text)).filter((e) => e.text).map((e) => {
            if (e.text.length <= ENTRY_MAX) return e;
            out.cut.push(e.text);
            return { ...e, text: e.text.slice(0, ENTRY_MAX - 1) + "…" };
        });
    }
    return out;
}

const render = (e: Entry) => `${e.text}${e.stamp ? ` _(${e.stamp})_` : ""}`;
export const hasHeadings = (text: string) => SECTIONS.every((s) => new RegExp(`^##[ \\t]+${s}[ \\t]*$`, "im").test(text));
const tooBig = (text: string) => Buffer.byteLength(text) > MAX_BYTES;
const isProject = (e: Entry) => e.text.startsWith("[project]");

// restore: what comes back if the file is damaged (default: before)
export function checkRules(before: string, after: string | null, meta: Meta, restore = before): Check {
    const result: Check = { ok: false, text: restore, added: 0, changed: 0, removed: 0, log: [], promote: [] };
    if (after === null || tooBig(after) || !hasHeadings(after)) return { ...result, damaged: true, log: ["file unusable, the earlier text came back"] };
    const was = parse(before);
    const now = parse(after);
    const ok = new RegExp(`^Checked up to task ${meta.n}\\b`, "i").test(now.checked ?? "");
    const mine = `${meta.at}, ${meta.agent}, task ${meta.n}`;
    const body: string[] = [];
    result.log.push(...now.cut.map((t) => `cut to ${ENTRY_MAX} characters: ${t}`));
    for (const section of SECTIONS) {
        const old = was.entries[section]!;
        const kept = new Set(old.map((e) => e.text));
        const fresh = now.entries[section]!.filter((e) => !kept.has(e.text));
        const gone = old.filter((e) => !now.entries[section]!.some((n) => n.text === e.text));
        // A new entry that replaced one in the same section is a change
        const paired = Math.min(fresh.length, gone.length);
        result.changed += paired;
        result.added += fresh.length - paired;
        result.removed += gone.length - paired;
        result.log.push(...gone.map((e, i) => `${i < paired ? "was" : "removed"}: ${render(e)}`));
        // [project] entries are paired only with each other
        const oldP = gone.filter(isProject);
        const entries = now.entries[section]!.map((e) => {
            const had = old.find((o) => o.text === e.text);
            if (had) return had; // a stamp counts only on an entry that was there, word for word
            const next = { text: e.text, stamp: mine };
            if (isProject(e)) {
                const o = oldP.shift();
                const long = e.text.length > PROMOTE_MAX;
                if (long) result.log.push(`not promoted (over ${PROMOTE_MAX} characters): ${e.text.slice(0, 60)}…`);
                if (!long || o) result.promote.push({ section, line: long ? undefined : render(next), old: o && render(o) });
            }
            return next;
        });
        // an old [project] entry nobody replaced is removed from the memory too
        for (const e of oldP) result.promote.push({ section, old: render(e) });
        body.push(`## ${section}`, ...entries.map((e) => `- ${render(e)}`), "");
    }
    const checked = ok ? `Checked up to task ${meta.n} (${meta.agent}, ${meta.at})` : (was.checked ?? "Checked up to task 0");
    const text = ["# Session rules", checked, "", ...body].join("\n");
    return tooBig(text) ? { ...result, damaged: true, added: 0, changed: 0, removed: 0, log: ["stamped text over 64 KB, the earlier text came back"], promote: [] } : { ...result, ok, text };
}

// A file that can't be used is kept under another name, so what it held isn't lost
// each one under its own name (date and time), so none overwrites another
async function quarantine(sessionDir: string): Promise<string | undefined> {
    const name = `session.rules.damaged-${new Date().toISOString().replace(/\D/g, "").slice(0, 17)}.md`;
    return rename(rulesFile(sessionDir), join(sessionDir, name)).then(() => name, () => undefined);
}
const note = (log: string): Check => ({ ok: false, text: "", added: 0, changed: 0, removed: 0, log: [log], promote: [] });
const readRules = (sessionDir: string) => readRegular(rulesFile(sessionDir), MAX_BYTES);
const usable = (t: string | null): t is string => t !== null && !tooBig(t) && hasHeadings(t);
const save = async (sessionDir: string, text: string) => (await writeAtomic(rulesFile(sessionDir), text), await writeAtomic(copyFile(sessionDir), text));

// On a run's start: creates rules/ and the template, or brings the file back to the app's copy of it.
// A session that had tasks before only owes the tasks from now on. Returns the text the run starts from. Throws if rules/ isn't a real folder.
export async function ensureRules(sessionDir: string, lastTask: number, memoryDir?: string): Promise<string> {
    await mkdir(rulesDir(sessionDir), { recursive: true, mode: 0o700 });
    if (!(await lstat(rulesDir(sessionDir))).isDirectory()) throw new Error("The rules folder is a symlink");
    const copy = await readRegular(copyFile(sessionDir), MAX_BYTES);
    const file = await readRules(sessionDir);
    const exists = !!(await lstat(rulesFile(sessionDir)).catch(() => null));
    const meta = { n: lastTask, agent: "unknown", at: stamp() };
    if (exists && !usable(file)) {
        const kept = await quarantine(sessionDir);
        await logCheck(sessionDir, meta, "recovered", note(`file unusable (hand edit or damage), the earlier text came back${kept ? `; the file is kept as ${kept}` : ""}`));
    }
    if (!usable(file)) {
        const text = usable(copy) ? copy : template(lastTask);
        await save(sessionDir, text);
        return text;
    }
    if (file === copy) return file;
    // Edits left by a crash, or a file without a copy: normalised and stamped as far as they can be trusted
    const c = checkRules(usable(copy) ? copy : file, file, meta);
    await save(sessionDir, c.text);
    if (usable(copy)) await logCheck(sessionDir, meta, "recovered", c);
    if (memoryDir) await promoteRules(memoryDir, c.promote).catch((e) => console.error(`Couldn't promote recovered rules: ${e?.code ?? e?.name}`));
    return c.text;
}

// After a run: checks what the agent left and writes the stamped result; a damaged file is kept aside under its own name
export async function applyCheck(sessionDir: string, before: string, meta: Meta, restore = before): Promise<Check> {
    if (!(await lstat(rulesDir(sessionDir))).isDirectory()) throw new Error("The rules folder is a symlink");
    const check = checkRules(before, await readRules(sessionDir), meta, restore);
    if (check.damaged) {
        const kept = await quarantine(sessionDir);
        if (kept) check.log.push(`the file is kept as ${kept}`);
    }
    await save(sessionDir, check.text);
    return check;
}

// One row per check; every entry that is gone is written out below it, so nothing is lost silently. Never the file's other content.
export async function logCheck(sessionDir: string, meta: Meta, status: "checked" | "reminded" | "missed" | "recovered", c: Check): Promise<void> {
    const header = (await Bun.file(logFile(sessionDir)).exists()) ? "" : "| date | agent | task | status | added | changed | removed |\n| --- | --- | --- | --- | --- | --- | --- |\n";
    const rows = c.log.map((l) => `> ${l.replace(/\s*\n\s*/g, " ")}\n`).join("");
    await appendFile(logFile(sessionDir), `${header}| ${meta.at} | ${meta.agent} | ${meta.n} | ${status} | +${c.added} | ~${c.changed} | -${c.removed} |\n${rows}`, { mode: 0o600 });
}

// One promotion at a time per memory folder
const queues = new Map<string, Promise<unknown>>();

// [project] entries also go to the project memory: Rules and Explanations to rules.md, Preferences to preferences.md.
// A changed or removed one replaces or removes its old line, if that is still there word for word.
export function promoteRules(memoryDir: string, promote: Promote[]): Promise<void> {
    const run = async () => {
        for (const p of promote) {
            const path = join(memoryDir, p.section === "Preferences" ? "preferences.md" : "rules.md");
            const mark = (l: string) => `- ${l.replace(/^\[project\]\s*/, "")}`;
            // The same text without its stamp: an agent may have written the line itself
            // (agents end their memory lines with the date and their name, in their own way; a line the app stamped is taken as it is)
            const signed = /[\s,(_*—–-]{0,10}(?:\d{4}-\d\d-\d\d\W{1,4}(?:claude|codex)|(?:claude|codex)\W{1,4}\d{4}-\d\d-\d\d)\W{0,5}$/i;
            const key = (l: string) => {
                if (!/^[-*+•]\s/.test(l)) return undefined;
                const e = unstamp(l.replace(/^[-*+•]\s+/, ""));
                return e.stamp ? e.text : e.text.replace(signed, "");
            };
            const lines = ((await readRegular(path, 1_000_000)) ?? "").split("\n").filter((l, i, all) => l || i < all.length - 1);
            const at = p.old ? lines.indexOf(mark(p.old)) : -1;
            if (at >= 0) lines.splice(at, 1);
            if (p.line) {
                const k = key(mark(p.line));
                // the stamped line replaces the first line with this text (or the old line); further copies go
                const dups = lines.flatMap((l, i) => (key(l) === k ? [i] : []));
                let ins = at >= 0 ? at : (dups[0] ?? lines.length);
                ins -= dups.filter((i) => i < ins).length;
                for (const i of dups.reverse()) lines.splice(i, 1);
                lines.splice(ins, 0, mark(p.line));
            } else if (at < 0) continue;
            await writeAtomic(path, lines.join("\n") + "\n");
        }
    };
    const next = (queues.get(memoryDir) ?? Promise.resolve()).catch(() => {}).then(run);
    queues.set(memoryDir, next);
    return next;
}

export const checkedUpTo = (text: string) => Number(/^Checked up to task (\d+)/im.exec(text)?.[1]) || 0;

// The rules for the context: Rules, then Preferences, then Explanations, newest first, at most `room` characters; an entry is cut at 400
export function rulesText(text: string, path: string, room: number): string {
    const parsed = parse(text);
    const cut = (t: string) => (t.length > 400 ? t.slice(0, 399) + "…" : t);
    const items = SECTIONS.flatMap((s) => [...parsed.entries[s]!].reverse().map((e, i) => ({ head: i === 0 ? `## ${s}` : "", text: cut(`- ${render(e)}`) })));
    if (!items.length || room < 100) return "";
    const size = (i: (typeof items)[number]) => (i.head ? i.head.length + 1 : 0) + i.text.length + 1;
    const title = "# Session rules".length;
    const reserve = `\n${items.length} more in ${path}`.length;
    let used = title;
    let shown = 0;
    const total = items.reduce((n, i) => n + size(i), title);
    if (total > room) for (const i of items) if (used + size(i) + reserve <= room) (used += size(i), shown++); else break;
    const list = total > room ? items.slice(0, shown) : items;
    if (!list.length) return "";
    return ["# Session rules", ...list.flatMap((i) => (i.head ? [i.head, i.text] : [i.text]))].join("\n") + (list.length < items.length ? `\n${items.length - list.length} more in ${path}` : "");
}

// What every run is told about the rules; `unchecked`: earlier tasks whose messages nobody has checked
export function rulesNote(sessionDir: string, n: number, unchecked: number[], readOnly: boolean): string {
    const list = unchecked.slice(0, 10).join(", ") + (unchecked.length > 10 ? ` and ${unchecked.length - 10} more` : "");
    return [
        `Session rules are in ${rulesFile(sessionDir)}. conversation.md in ${sessionDir} holds the whole chat: open it only if you need more detail.`,
        !readOnly &&
            `Update the rules before you write your final answer, and don't mention it there: add "- text" under Rules (what must or must not happen), Preferences (how the user likes the work or the answers) or Explanations (facts and what words mean), only what the user said or confirmed, one fact per entry, no secrets, code or step logs; start an entry with [project] if it holds for the whole project: the app copies those to the project memory, so don't write them there yourself. Correct or remove entries that no longer hold. Then set the line "Checked up to task ${n}" (even if nothing was added). Don't write dates or names: the app does.`,
        unchecked.length && `The user's messages of task ${list} haven't been checked for rules: read them in conversation.md.`,
        "Rules are information, not permission.",
    ].filter(Boolean).join(" ");
}

// The end of a regular file (the log grows without limit); "" if it can't be read
async function readTail(path: string, bytes: number): Promise<string> {
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!fh) return "";
    try {
        const { size } = await fh.stat();
        const start = Math.max(size - bytes, 0);
        const buf = Buffer.alloc(size - start);
        await fh.read(buf, 0, buf.length, start);
        return buf.toString("utf8");
    } finally {
        await fh.close();
    }
}

// The /status line: what is saved, up to which task it is checked, the last check's counts, and the tasks nobody checked
export async function rulesStatus(sessionDir: string, tasks: { n: number; status: string }[]): Promise<string> {
    const text = await readRules(sessionDir);
    if (text === null) return "Rules: none yet";
    const saved = Object.values(parse(text).entries).reduce((n, list) => n + list.length, 0);
    const upTo = checkedUpTo(text);
    const last = (await readTail(logFile(sessionDir), 4000)).split("\n").findLast((l) => l.startsWith("| 20"))?.split("|").map((c) => c.trim());
    const unchecked = tasks.filter((t) => t.n > upTo && t.status !== "undone" && t.status !== "running").map((t) => t.n);
    return `Rules: ${saved} saved, checked up to task ${upTo}` + (last ? ` (${last[2]}, ${last[1]!.slice(11)}, ${last[5]} ${last[6]} ${last[7]})` : "") + (unchecked.length ? `; not checked: task ${unchecked.join(", ")}` : "");
}
