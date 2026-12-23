// The files the app used before the memory: session rules as agents wrote them. Only read, for the import.
import { join } from "node:path";

export const SECTIONS = ["Rules", "Preferences", "Explanations"] as const;
type Entry = { text: string; stamp?: string };

// One format for every date the app writes (logs, conversation.md): local time
export const stamp = (d: string | number | Date = new Date()) => new Date(d).toLocaleString("sv").slice(0, 16);

export const rulesDir = (sessionDir: string) => join(sessionDir, "rules");
export const rulesFile = (sessionDir: string) => join(rulesDir(sessionDir), "session.rules.md");

// Trailing stamps (all of them) come off with string functions: no backtracking
export function unstamp(text: string): Entry {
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

// What agents commonly wrote: any bullet, wrapped lines, plain lines. Text outside the three sections goes to Explanations.
export function parseRules(text: string): Record<string, Entry[]> {
    const entries: Record<string, Entry[]> = Object.fromEntries(SECTIONS.map((s) => [s, []]));
    let section: string = "Explanations";
    let open: Entry | undefined; // the entry an indented line continues
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line || /^#\s+session rules$/i.test(line) || /^(?:[-*+•]\s+)?\**\s*Checked up to task \d+/i.test(line)) continue;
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
        entries[section]!.push(open);
    }
    for (const [name, list] of Object.entries(entries)) entries[name] = list.map((e) => unstamp(e.text)).filter((e) => e.text);
    return entries;
}
