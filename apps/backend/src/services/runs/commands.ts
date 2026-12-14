import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_IDS, ALIASES, APP_COMMANDS, parseSlash, refusedHint, resolveCommand, type AgentId, type Message, type Resolved, type Task } from "commons/types";
import { getAdapter, type AgentAdapter, type RunIntegration } from "../../adapters/index";
import { errorKind } from "../../lib/errors";
import { stamp } from "../memory/rules";
import type { TaskRun } from "./tasks";
import type { Client } from "../../lib/client";

export const firstLine = (s: string) => s.split("\n")[0] ?? "";

// The continued task, then the one it continued, and so on back to the first; a loop in the data ends the walk
export function chainOf(tasks: Task[], from: Task): Task[] {
    const chain: Task[] = [];
    for (let t: Task | undefined = from; t && !chain.includes(t); t = t.continues ? tasks.find((x) => x.n === t!.continues) : undefined) chain.push(t);
    return chain;
}

// The first task's prompt, and what the user typed along with each Continue (oldest first)
export function originalPrompt(chain: Task[], conversation: Message[]): { prompt: string; added: string[] } {
    const added = chain
        .filter((t) => t.continues)
        .map((t) => conversation.find((m) => m.id === t.messageId)?.payload.message.trim() ?? "")
        .filter((text) => text && text !== "Continue")
        .reverse();
    return { prompt: chain[chain.length - 1]!.prompt, added };
}

// What the typed text asks of the provider: the name's own words after it, else the whole text
export const argOf = (message: string, command: string) => {
    const p = parseSlash(message);
    const typed = p?.name.toLowerCase();
    // The stored command is the resolved name: what was typed may be an alias of it
    return p && (typed === command.toLowerCase() || ALIASES[typed!] === command.toLowerCase()) ? p.arg : message.trim();
};

// The command for this provider, from its own map and live list. Known elsewhere: what the other providers list is asked for last.
export async function resolveFor(adapter: AgentAdapter, cwd: string, integrations: RunIntegration[], name: string, args: string): Promise<Resolved | null> {
    const listed = (a: AgentAdapter) => a.listCommands(cwd, integrations).catch((e) => (console.error(`Couldn't list ${a.name}'s commands: ${errorKind(e)}`), []));
    // The live list is read only for a name the map and the refused list don't settle
    const live = Object.hasOwn(adapter.commands, name.toLowerCase()) || refusedHint(name) || APP_COMMANDS.includes(name.toLowerCase()) ? [] : await listed(adapter);
    const own = { id: adapter.id, map: adapter.commands, live };
    const found = resolveCommand(own, name, args);
    if (found) return found;
    const others = (await Promise.all(AGENT_IDS.filter((id) => id !== adapter.id).map(getAdapter).filter((a) => a.capabilities.skills).map(listed))).flat();
    return resolveCommand({ ...own, others }, name, args);
}

// One row per command in the session folder's commands.log.md; a failure to write is logged, never fatal
export async function logCommand(sessionDir: string, row: { provider: string; name: string; route: string; sent: string; confirmed?: boolean; files: string[] }) {
    const file = join(sessionDir, "commands.log.md");
    const cell = (t: string) => t.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
    try {
        await mkdir(sessionDir, { recursive: true, mode: 0o700 });
        const head = (await Bun.file(file).exists()) ? "" : "| date | provider | command | route | sent | confirmed | files changed |\n|---|---|---|---|---|---|---|\n";
        await appendFile(file, `${head}| ${stamp()} | ${row.provider} | /${cell(row.name)} | ${row.route} | ${cell(row.sent).slice(0, 200)} | ${row.route === "prompt" ? "no built-in command, sent as a prompt" : row.route === "refused" ? "refused" : row.confirmed ? "yes" : "no"} | ${cell(row.files.join(", ")) || "none"} |\n`, { mode: 0o600 });
    } catch (e) {
        console.error(`Couldn't write commands.log.md: ${errorKind(e)}`);
    }
}

// /plan: the plan goes to <agent>/<n>.plan.md and is the chat reply. Claude may record no text (ExitPlanMode without a plan), then the reply is the plan.
export async function savePlan(client: Client, reply: Message, planned: string | undefined, run: TaskRun, agent: AgentId, note = ""): Promise<Message> {
    if (reply.role !== "assistant") return reply;
    const ok = reply.payload.type === "result";
    // The note about left-out servers is in the reply but not in the plan
    const text = note && reply.payload.message.startsWith(note) ? reply.payload.message.slice(note.length) : reply.payload.message;
    const plan = planned || (ok ? text.trim() : "");
    if (!plan) return reply;
    try {
        await mkdir(join(run.dirs.session, agent), { recursive: true, mode: 0o700 });
        await writeFile(join(run.dirs.session, agent, `${String(run.n).padStart(3, "0")}.plan.md`), plan + "\n", { mode: 0o600 });
    } catch (e) {
        console.error("Couldn't save the plan:", e);
        // No sessionId: with one the UI would take it as the end of a run
        client.send({ type: "error", payload: { message: `Couldn't save the plan file: ${firstLine(e instanceof Error ? e.message : String(e))}` } });
    }
    return planned && ok ? { ...reply, payload: { ...reply.payload, message: note + planned } } : reply;
}
