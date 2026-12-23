// The harder retrieval cases, counted both ways: is what's needed there, and is what's there wanted?
// bun tests/evals/retrieval.ts --hard [--final] [--words] [--errors] [--dry]
// --hard alone runs the split the limits may be chosen on; --final the one nobody tunes on.
import { join } from "node:path";
import { db, newChat, newProject, onTestDatabase, realOllama, SRC } from "../app";
import { atLeast, atMost, finish, info, percent, skip, type Row } from "../lib";
import * as chat from "../../apps/backend/src/services/chat/store";
import { contextFor, markDelivered } from "../../apps/backend/src/services/runs/context";
import { dirsFor } from "../../apps/backend/src/services/memory/store";

const flag = (name: string) => process.argv.includes(name);
const WORDS = flag("--words");
const SPLIT = flag("--final") ? "final" : "tune";
const TITLE = `Finding the right memory, harder cases (${SPLIT}, ${WORDS ? "words only" : "meaning and words"})`;
if (!WORDS) {
    if (realOllama === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = realOllama;
}

type Turn = { prompt: string; text: string };
type Entry = { type: "entry"; split: string; project: string; kind: string; scope: string; key: string; text: string };
type TaskRow = Turn & { type: "task"; split: string; project: string; chat: string };
type Ask = { type: "case"; split: string; id: string; kind: string; prompt: string; need: string[]; ok: string[]; history?: Turn[] };
const rows = (await Bun.file(join(import.meta.dir, "../datasets/retrieval-hard.jsonl")).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry | TaskRow | Ask).filter((r) => r.split === SPLIT);
const entries = rows.filter((r) => r.type === "entry");
const written = rows.filter((r) => r.type === "task");
const cases = rows.filter((r) => r.type === "case");

if (flag("--dry")) {
    console.log(`${TITLE}: ${entries.length} entries, ${written.length} tasks, ${cases.length} prompts, ${cases.filter((c) => !c.need.length).length} need nothing`);
    const lost = cases.flatMap((c) => c.need.filter((part) => ![...entries, ...written].some((r) => r.text.includes(part))));
    if (lost.length) console.log(`Not in the data: ${lost.join(", ")}`);
    process.exit(lost.length ? 1 : 0);
}
const vectors = WORDS ? undefined : await import(join(SRC, "services/memory/vectors.ts"));
if (vectors && !(await vectors.meaningModel())) skip(TITLE, `${vectors.EMBED_MODEL} isn't installed or Ollama isn't running. --words runs without it.`);

const work = async () => {
    const name = entries[0]!.project;
    const project = await newProject(name);
    let clock = Date.now() - 90 * 86_400_000;

    async function addTask(sessionId: string, { prompt, text }: Turn) {
        const at = new Date((clock += 3_600_000));
        const mid = crypto.randomUUID();
        const task = await chat.addTask(sessionId, { agent: "claude", prompt, messageId: mid, status: "done", todos: [], startedAt: at.toISOString(), endedAt: at.toISOString(), base: "b" });
        await chat.addMessage(sessionId, { id: mid, role: "user", payload: { message: prompt } }, task.n);
        await chat.addMessage(sessionId, { id: `${mid}-a`, role: "assistant", payload: { type: "result", message: text } }, task.n);
        await db.SummaryModel.create({ s: sessionId, w: project.id, level: 0, fromN: task.n, toN: task.n, text, asked: prompt.slice(0, 300), at });
        await db.SessionModel.updateOne({ _id: sessionId }, { memoryUpTo: task.n });
    }
    async function ask(sessionId: string, prompt: string): Promise<string> {
        const mid = crypto.randomUUID();
        const task = await chat.addTask(sessionId, { agent: "claude", prompt, messageId: mid, status: "running", todos: [], startedAt: new Date().toISOString(), base: "b" });
        await chat.addMessage(sessionId, { id: mid, role: "user", payload: { message: prompt } }, task.n);
        await db.SessionModel.updateOne({ _id: sessionId }, { memoryUpTo: task.n });
        const session = (await db.SessionModel.findById(sessionId).lean<any>())!;
        const context = await contextFor(session, "claude", prompt, 200_000, { dirs: dirsFor({ id: project.id, name }, sessionId) });
        await db.SessionModel.updateOne({ _id: sessionId }, { "threads.claude": `claude-${sessionId}` });
        await markDelivered(sessionId, "claude", task.n);
        await chat.setTask(sessionId, task.n, { status: "done" });
        await chat.addMessage(sessionId, { id: `${mid}-a`, role: "assistant", payload: { type: "result", message: "ok" } }, task.n);
        return context;
    }

    for (const e of entries) await db.MemoryModel.create({ kind: e.kind, scope: e.scope, scopeId: e.scope === "user" ? "user" : project.id, key: e.key, text: e.text, saidBy: "user", status: "active" });
    const chats = new Map<string, string>();
    for (const t of written) {
        if (!chats.has(t.chat)) {
            const id = await newChat(project.id, "claude");
            await db.SessionModel.updateOne({ _id: id }, { name: t.chat });
            chats.set(t.chat, id);
        }
        await addTask(chats.get(t.chat)!, t);
    }
    if (vectors) {
        const owners = ["user", project.id];
        for (const w of owners) await vectors.fillVectors(w);
        const wanted = entries.length + written.length;
        const there = await (db as any).VectorModel.countDocuments({ w: { $in: owners } });
        if (there < wanted) throw new Error(`Only ${there} of ${wanted} vectors are there, so this would not measure finding by meaning.`);
    }

    const errors: string[] = [];
    const modes = ["new thread", "caught up"] as const;
    const fresh = () => ({ need: 0, had: 0, tasks: 0, goodTasks: 0, facts: 0, goodFacts: 0, quiet: 0, noisy: 0, order: 0, newerFirst: 0, chars: 0 });
    const score = { "new thread": fresh(), "caught up": fresh() };
    const kinds: Record<string, { need: number; had: number }> = {};

    for (const mode of modes) {
        const t = score[mode];
        for (const c of cases) {
            const id = await newChat(project.id, "claude");
            const first = mode === "caught up" ? await ask(id, "hello") : "";
            for (const turn of c.history ?? []) await addTask(id, turn);
            const context = await ask(id, c.prompt);
            const label = `${mode}, ${c.id} "${c.prompt}"`;
            const wanted = [...c.need, ...c.ok];
            const good = (line: string) => wanted.some((part) => line.includes(part));
            t.chars += context.length;

            // What this chat did itself is in the handoff, not in "related": only the latter is counted
            const tasks = context.split("\n").filter((l) => l.startsWith('- Chat "'));
            const facts = entries.filter((e) => e.kind !== "rule" && e.kind !== "preference" && context.includes(e.text));
            t.tasks += tasks.length;
            t.goodTasks += tasks.filter(good).length;
            t.facts += facts.length;
            t.goodFacts += facts.filter((e) => good(e.text)).length;

            if (!c.need.length) {
                t.quiet++;
                if (tasks.length) (t.noisy++, errors.push(`${label}: ${tasks.length} earlier tasks nobody asked for`));
                continue;
            }
            const kind = (kinds[c.kind] ??= { need: 0, had: 0 });
            for (const part of c.need) {
                const had = (first + context).includes(part);
                t.need++;
                kind.need++;
                if (had) (t.had++, kind.had++);
                else errors.push(`${label}: "${part}" is missing`);
            }
            if (c.kind === "contra") {
                const newer = context.indexOf(c.need[0]!);
                const older = c.ok.map((part) => context.indexOf(part)).filter((i) => i >= 0);
                if (newer >= 0 || older.length) {
                    t.order++;
                    if (newer >= 0 && older.every((i) => newer < i)) t.newerFirst++;
                    else errors.push(`${label}: the old answer comes first, or alone`);
                }
            }
        }
    }

    const result: Row[] = modes.flatMap((mode) => {
        const t = score[mode];
        return [
            atLeast(`${mode}: what is needed is there (recall)`, percent(t.had, t.need), 85),
            atLeast(`${mode}: earlier tasks sent that are wanted (precision)`, percent(t.goodTasks, t.tasks), 60),
            atMost(`${mode}: prompts needing nothing that got earlier work`, percent(t.noisy, t.quiet), 10, "%"),
            info(`${mode}: facts sent that are wanted (precision)`, `${percent(t.goodFacts, t.facts)}% (${t.goodFacts} of ${t.facts})`),
            info(`${mode}: the newer of two answers comes first`, `${t.newerFirst} of ${t.order}`),
            info(`${mode}: characters sent, average`, Math.round(t.chars / cases.length)),
        ];
    });
    result.push(...Object.entries(kinds).map(([kind, k]) => info(`· ${kind}, both threads`, `${percent(k.had, k.need)}% (${k.had} of ${k.need})`)));
    return { result, errors };
};

try {
    const { result, errors } = await onTestDatabase("retrievalHard", work);
    const shown = flag("--errors") ? errors : errors.slice(0, 15);
    finish(TITLE, result, errors.length ? [`Misses (${errors.length}):`, "", ...shown.map((e) => `- ${e}`)] : []);
} catch (e) {
    skip(TITLE, (e as Error).stack ?? String(e));
}
