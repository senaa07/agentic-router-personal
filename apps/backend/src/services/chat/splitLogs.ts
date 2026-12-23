// Step logs are files named by task number. When two tasks had one number (the older app version counts from 1 again on a
// converted chat), their steps are in one file: the later task's are told apart by time and moved under its new number.
import { rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_IDS } from "commons/types";
import { writeAtomic } from "../memory/store";

const pad = (n: number) => String(n).padStart(3, "0");
const read = async (file: string) => (await Bun.file(file).text().catch(() => "")).split("\n").filter(Boolean);
const join_ = (lines: string[]) => lines.map((l) => `\n${l}\n`).join("");
const since = (line: string, from: string) => {
    try {
        return String(JSON.parse(line).at) >= from;
    } catch {
        return false; // a torn line stays where it is
    }
};

// keep: false for a task that gets no steps of its own (it can't be undone); its lines go to a file nothing reads.
// Done again after a stop, it changes nothing more. Call for the highest numbers first.
export async function moveSteps(sessionDir: string, task: { agent: string; startedAt?: string; command?: string }, from: number, to: number, keep: boolean) {
    if (!(AGENT_IDS as readonly string[]).includes(task.agent) || !task.startedAt) return;
    const file = (n: number, end: string) => join(sessionDir, task.agent, pad(n) + end);
    const lines = await read(file(from, ".jsonl"));
    const moved = lines.filter((l) => since(l, task.startedAt!));
    if (moved.length) {
        const target = keep ? file(to, ".jsonl") : file(to, ".set-aside.jsonl");
        const there = await read(target);
        await writeAtomic(target, join_([...there, ...moved.filter((l) => !there.includes(l))]));
        await writeAtomic(file(from, ".jsonl"), join_(lines.filter((l) => !moved.includes(l))));
    }
    if (task.command !== "plan") return;
    // The same rule as for the lines, by when the file was written; and never over one that is there
    const written = await stat(file(from, ".plan.md")).catch(() => null);
    if (!written || written.mtime.toISOString() < task.startedAt || (await Bun.file(file(to, ".plan.md")).exists())) return;
    await rename(file(from, ".plan.md"), file(to, ".plan.md"));
}
