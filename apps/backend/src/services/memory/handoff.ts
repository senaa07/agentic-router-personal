// What a provider hasn't seen of a chat: summaries of the older tasks, the newer ones line by line, the last exchanges
// in full. A bounded number of reads, however long the chat is.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentId, Task } from "commons/types";
import { SummaryModel } from "db/client";
import { messagesOfTasks, page, tasksOf, type StoredTask } from "../chat/store";
import { readSteps, type Dirs, type StepLine } from "./store";
import { UNDONE } from "./writer";

const TASKS = 60; // the most tasks read one by one
const DETAILED = 20; // step logs read, for the files that changed
const FULL = 2; // exchanges given in full

const flat = (s: string, max: number) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
const label = (t: Task) => `Task ${t.n} (${t.agent}, ${t.status}${t.reason ? `: ${flat(t.reason, 200)}` : ""})`;

export type Handoff = (room: number) => string;

// seen: the last task this provider was told of. own: it has a thread, so what it did itself is left out.
// continued: the task being continued, told even to a provider that is caught up
export async function handoffFor(a: { sessionId: string; dirs: Dirs; agent: AgentId; seen: number; own: boolean; lastTask: number; chain?: Task[] }): Promise<Handoff | undefined> {
    const { sessionId, dirs, seen } = a;
    const unseen: StoredTask[] = a.lastTask > seen ? await tasksOf(sessionId, { from: seen + 1, last: TASKS, ...(a.own && { notAgent: a.agent }) }) : [];
    const running = unseen.findIndex((t) => t.status === "running");
    if (running >= 0) unseen.splice(running); // the task about to run is not news
    const continued = a.chain?.[0];
    if (!unseen.length && !continued) return a.lastTask ? undefined : beforeTasks(sessionId);

    // Higher summaries cover the old part; what comes after them is told task by task
    const higher = async (level: number, after: number, limit: number) =>
        unseen.length ? (await SummaryModel.find({ s: sessionId, level, toN: { $gt: after } }).sort({ fromN: -1 }).limit(limit).lean<any[]>()).reverse() : [];
    const top = await higher(2, seen, 10);
    const upToTop: number = top.at(-1)?.toN ?? seen;
    const middle = await higher(1, upToTop, 50);
    const covered: number = middle.at(-1)?.toN ?? upToTop;

    const full: Task[] = [...new Map([...(continued ? [continued] : []), ...unseen.slice(-FULL)].map((t) => [t.n, t])).values()].sort((x, y) => x.n - y.n);
    const main = continued ?? full.at(-1); // the one whose state matters
    const inFull = new Set(full.map((t) => t.n));
    const rest = unseen.filter((t) => t.n > covered && !inFull.has(t.n));
    const lines0 = rest.length ? await SummaryModel.find({ s: sessionId, level: 0, fromN: { $in: rest.map((t) => t.n) } }).lean<any[]>() : [];
    const summary = new Map<number, string>(lines0.map((d) => [d.fromN, d.text]));
    // Without a summary (still queued): the newest few with their answers, older ones by their prompt
    const short = rest.filter((t) => !summary.has(t.n)).slice(-8);
    const messages = await messagesOfTasks(sessionId, [...new Set([...short, ...full].map((t) => t.n))]);
    const reply = (t: Task) => messages.findLast((m) => m.n === t.n && m.role === "assistant")?.payload.message ?? "";
    const asked = (t: Task) => (!t.continues && messages.find((m) => m.id === t.messageId)?.payload.message) || t.prompt;

    const changed = new Map<string, { added: number; removed: number }>();
    let latest: StepLine[] = [];
    const detailed = [...new Map([...unseen.slice(-DETAILED), ...(a.chain ?? [])].map((t) => [t.n, t])).values()];
    for (const t of detailed) {
        const steps = await readSteps(dirs.session, t).catch((e) => (console.warn("Couldn't read steps for the handoff:", e?.code ?? e?.name), [] as StepLine[]));
        if (t.n === main?.n) latest = steps;
        if (t.status === "undone") continue;
        for (const s of steps) {
            for (const f of s.files) {
                const c = changed.get(f.path) ?? { added: 0, removed: 0 };
                changed.set(f.path, { added: c.added + f.added, removed: c.removed + f.removed });
            }
        }
    }

    const state: string[] = [];
    const last = main;
    if (last && last.status !== "undone") {
        if (last.status === "interrupted") state.push(`${continued ? "The task being continued" : "Interrupted"}: ${label(last)}${last.undoneFrom ? `. Steps from ${last.undoneFrom} on were undone` : ""}`);
        const open = last.undoneFrom ? [] : last.todos.filter((t) => !t.done);
        if (open.length) state.push(`Open todos (${last.todos.length - open.length} of ${last.todos.length} done): ${open.slice(0, 20).map((t) => flat(t.text, 80)).join("; ")}`);
        const failed = latest.filter((s) => s.kind === "command" && s.command && (s.exitCode || !s.ok)).slice(-5);
        if (failed.length) state.push("Failed commands: " + failed.map((s) => `\`${flat(s.command!, 200)}\`${s.exitCode ? ` exit ${s.exitCode}` : " failed"}`).join("; "));
    }
    const undone = unseen.filter((t) => t.status === "undone").map((t) => t.n);
    if (undone.length) state.push(`The user undid task ${undone.slice(-20).join(", ")}: its changes are gone.`);

    const plan = await planFile(dirs.session, (unseen as Task[]).concat(a.chain ?? []));
    const where = [plan && `Plan: ${plan}`, await conversationFiles(dirs.session), `Checkpoints of each task: ${dirs.session}`].filter(Boolean).join("\n");

    // Oldest first, so what has to go for room goes from the old end
    const history = [
        ...[...top, ...middle].map((d) => `- Tasks ${d.fromN}-${d.toN}${undone.some((n) => n >= d.fromN && n <= d.toN) ? " (some since undone)" : ""}: ${d.text}`),
        // More tasks than are read one by one, and no summary reaches them
        ...(unseen.length === TASKS && unseen[0]!.n > covered + 1 ? ["(older tasks without a summary are left out; see the conversation files)"] : []),
        ...rest.map((t) => {
            const known = summary.get(t.n);
            const mark = t.status === "undone" && !known?.startsWith(UNDONE) ? UNDONE : "";
            if (known) return `- ${label(t)}: ${mark}${flat(known, 300)}`;
            const answer = short.includes(t) ? reply(t) : "";
            return `- ${label(t)}: ${mark}asked "${flat(t.prompt, 160)}"${answer ? `, answered "${flat(answer, 200)}"` : ""}`;
        }),
    ];

    return (room) => {
        const files = [...changed].slice(0, 30).map(([f, c]) => `${flat(f, 120)} +${c.added} -${c.removed}`);
        const tail = [
            ...state,
            files.length ? flat(`Files changed: ${files.join(", ")}${changed.size > 30 ? ` and ${changed.size - 30} more` : ""}`, Math.max(200, room / 5)) : "",
        ].filter(Boolean);
        const size = (parts: string[]) => parts.reduce((n, p) => n + p.length + 1, 0);
        let left = room - size(tail) - where.length - 40;
        // The exchanges get most of what is left, the newest first; an answer keeps its end
        const exchanges: string[] = [];
        let share = Math.floor(left * (history.length ? 0.6 : 1));
        for (const [i, t] of [...full].reverse().entries()) {
            const each = Math.floor(share / (full.length - i));
            const question = flat(asked(t), Math.max(80, Math.floor(each / 3)));
            const answer = reply(t).trim();
            const max = Math.max(80, each - question.length - 80);
            const text = `${label(t)}\nUser: ${question}${answer ? `\nAnswer: ${answer.length > max ? "…" + answer.slice(1 - max) : answer}` : ""}`;
            exchanges.unshift(text);
            share -= text.length + 1;
        }
        left -= size(exchanges);
        const shown: string[] = [];
        for (let i = history.length - 1; i >= 0 && size(shown) + history[i]!.length + 40 <= left; i--) shown.unshift(history[i]!);
        if (shown.length < history.length) shown.unshift("(older tasks are left out here; see the conversation files)");
        return [...(shown.length ? ["Earlier tasks:", ...shown] : []), ...exchanges, ...tail, where].join("\n").slice(0, Math.max(0, room));
    };
}

// The latest plan that still stands, among the tasks at hand
async function planFile(sessionDir: string, tasks: Task[]): Promise<string | undefined> {
    for (const t of [...tasks].reverse()) {
        const file = join(sessionDir, t.agent, `${String(t.n).padStart(3, "0")}.plan.md`);
        if (t.command === "plan" && t.status !== "undone" && (await Bun.file(file).exists())) return file;
    }
}

// The tool for old detail: conversation-0002.md holds tasks 501 to 1000
async function conversationFiles(sessionDir: string): Promise<string> {
    const files = (await readdir(sessionDir).catch(() => [] as string[])).filter((f) => /^conversation(-\d+)?\.md$/.test(f)).sort().slice(-10);
    if (!files.length) return "";
    const range = (f: string) => {
        const i = Number(/-(\d+)/.exec(f)?.[1]);
        return i ? ` (tasks ${(i - 1) * 500 + 1}-${i * 500})` : "";
    };
    return "The whole chat, to look up old detail: " + files.map((f) => join(sessionDir, f) + range(f)).join(", ");
}

// From before tasks were recorded: all there is to hand over is the last exchange
async function beforeTasks(sessionId: string): Promise<Handoff | undefined> {
    const { messages } = await page(sessionId, {}, 4);
    const last = (role: "user" | "assistant") => messages.findLast((m) => m.role === role)?.payload.message.replace(/\s+/g, " ").trim();
    const user = last("user");
    const assistant = last("assistant");
    if (!user && !assistant) return;
    return (room) => [user && `The user's last message: "${user.slice(0, 800)}"`, assistant && `The assistant's last message: "${assistant.slice(-800)}"`].filter(Boolean).join("\n").slice(0, room);
}
