// What a provider hasn't seen of a chat: summaries of the older tasks, the newer ones line by line, the last exchanges
// in full. A bounded number of reads, however long the chat is.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentId, Task } from "commons/types";
import { redact } from "../../lib/secrets";
import { ChatTaskModel, SummaryModel } from "db/client";
import { messagesOfTasks, page, tasksOf, type StoredTask } from "../chat/store";
import { readSteps, type Dirs, type StepLine } from "./store";
import { UNDONE } from "./writer";

const TASKS = 60; // the most tasks read one by one
const DETAILED = 20; // step logs read, for the files that changed
const FULL = 2; // exchanges given in full

const flat = (s: string, max: number) => {
    const t = redact(s).replace(/\s+/g, " ").trim();
    return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
const label = (t: Task) => `Task ${t.n} (${t.agent}, ${t.status}${t.reason ? `: ${flat(t.reason, 200)}` : ""})`;

const OTHERS = 15; // a summary with this few tasks of other providers gives way to their own lines

// older: with the lines and summaries before the last exchanges. shown: the tasks of the last call's text that are told one by one
export type Handoff = ((room: number, older?: boolean) => string) & { shown?: Set<number> };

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

    // A summary of the provider's own tasks says nothing new; in a mixed one the others' own lines are better if they are few
    const groups: any[] = [];
    const theirs: StoredTask[] = [];
    for (const d of [...top, ...middle]) {
        const others = a.own ? await ChatTaskModel.find({ s: sessionId, n: { $gte: Math.max(d.fromN, seen + 1), $lte: d.toN }, agent: { $ne: a.agent } }).select("n").limit(OTHERS + 1).lean<any[]>() : undefined;
        if (!others || others.length > OTHERS) groups.push(d);
        else if (others.length) theirs.push(...(await tasksOf(sessionId, { ns: others.map((t) => t.n) })).filter((t) => !inFull.has(t.n)));
    }
    const lined = [...theirs, ...rest];
    const lines0 = lined.length ? await SummaryModel.find({ s: sessionId, level: 0, fromN: { $in: lined.map((t) => t.n) } }).lean<any[]>() : [];
    const summary = new Map<number, string>(lines0.map((d) => [d.fromN, d.text]));
    // Without a summary (still queued): the newest few with their answers, older ones by their prompt
    const short = lined.filter((t) => !summary.has(t.n)).slice(-8);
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
                if (t.reverted?.some((r) => r.path === f.path && s.n >= r.from)) continue; // put back by a partial undo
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

    // A summary may hold tasks undone since it was made, also ones long before those read here
    const shownRanges = groups;
    const gone = shownRanges.length ? (await tasksOf(sessionId, { status: "undone", from: Math.min(...shownRanges.map((d) => d.fromN)) })).map((t) => t.n) : [];
    const since = (d: any) => {
        const ns = gone.filter((n) => n >= d.fromN && n <= d.toN);
        return ns.length ? ` (since undone: task ${ns.slice(0, 20).join(", ")}${ns.length > 20 ? ` and ${ns.length - 20} more` : ""})` : "";
    };

    // A fork's chat, or one from before tasks were recorded, began with messages that belong to no task
    const first = !a.own && a.lastTask ? (await messagesOfTasks(sessionId, [1]))[0] : undefined;
    const earlier = first && (await beforeTasks(sessionId, first.seq));

    // Oldest first, so what has to go for room goes from the old end
    const line = (t: StoredTask) => {
        const known = summary.get(t.n);
        const mark = t.status === "undone" && !known?.startsWith(UNDONE) ? UNDONE : "";
        if (known) return { n: t.n, text: `- ${label(t)}: ${mark}${flat(known, 300)}` };
        const answer = short.includes(t) ? reply(t) : "";
        return { n: t.n, text: `- ${label(t)}: ${mark}asked "${flat(t.prompt, 160)}"${answer ? `, answered "${flat(answer, 200)}"` : ""}` };
    };
    const history: { n?: number; text: string }[] = [
        ...(earlier ? [{ text: `- Before the first task here:\n${earlier(1600)}` }] : []),
        ...[
            ...shownRanges.map((d) => ({ at: d.fromN as number, n: undefined, text: `- Tasks ${d.fromN}-${d.toN}${since(d)}: ${d.text}` })),
            ...theirs.map((t) => ({ at: t.n, ...line(t) })),
        ].sort((x, y) => x.at - y.at),
        // More tasks than are read one by one, and no summary reaches them
        ...(unseen.length === TASKS && unseen[0]!.n > covered + 1 ? [{ text: "(older tasks without a summary are left out; see the conversation files)" }] : []),
        ...rest.map(line),
    ];

    const handoff: Handoff = (room, older = true) => {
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
            const answer = redact(reply(t)).trim(); // before it is cut: part of a key would pass
            const max = Math.max(80, each - question.length - 80);
            const text = `${label(t)}\nUser: ${question}${answer ? `\nAnswer: ${answer.length > max ? "…" + answer.slice(1 - max) : answer}` : ""}`;
            exchanges.unshift(text);
            share -= text.length + 1;
        }
        left -= size(exchanges);
        const shown: string[] = [];
        handoff.shown = new Set(full.map((t) => t.n));
        for (let i = history.length - 1; older && i >= 0 && size(shown) + history[i]!.text.length + 40 <= left; i--) {
            shown.unshift(history[i]!.text);
            if (history[i]!.n !== undefined) handoff.shown.add(history[i]!.n!);
        }
        if (older && shown.length < history.length) shown.unshift("(older tasks are left out here; see the conversation files)");
        return [...(shown.length ? ["Earlier tasks:", ...shown] : []), ...exchanges, ...tail, where].join("\n").slice(0, Math.max(0, room));
    };
    return handoff;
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

// The last exchanges that belong to no task; `before`: the seq where the tasks begin
async function beforeTasks(sessionId: string, before?: number): Promise<Handoff | undefined> {
    const messages = (await page(sessionId, before === undefined ? {} : { before }, 4)).messages.filter((m) => !m.n);
    if (!messages.length) return;
    const lines = messages.map((m) => {
        const text = redact(m.payload.message).replace(/\s+/g, " ").trim();
        return m.role === "user" ? `User: ${flat(text, 400)}` : `Answer: ${text.length > 400 ? "…" + text.slice(-400) : text}`;
    });
    return (room) => lines.join("\n").slice(0, room);
}
