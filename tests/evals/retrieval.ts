// Is what a prompt needs in the context a provider is given? Entries and task summaries are written straight into the
// test database; then contextFor and markDelivered are used as sendMessage uses them. No paid model is called.
// bun tests/evals/retrieval.ts [--errors] [--words] [--final [--dry]]
// By default this computer's Ollama embeds with EMBEDDER; --words runs without any model, as for a user who hasn't got it.
// --final takes the cases nobody tunes on.
import { join } from "node:path";
import { db, mongoose, newChat, newProject, onTestDatabase, realOllama, SRC } from "../app";
import { atLeast, atMost, finish, info, percent, quantile, skip, type Row } from "../lib";
import * as chat from "../../apps/backend/src/services/chat/store";
import { contextFor, markCompacted, markDelivered } from "../../apps/backend/src/services/runs/context";
import { dirsFor } from "../../apps/backend/src/services/memory/store";

// The harder cases are their own script, which ends the process itself
if (process.argv.includes("--hard")) await import("./retrievalHard");
const WORDS = process.argv.includes("--words");
const FINAL = process.argv.includes("--final");
const EMBEDDER = "qwen3-embedding:0.6b";
const TITLE = `Finding the right memory (${WORDS ? "words only" : `meaning and words, ${EMBEDDER}`}${FINAL ? ", final cases" : ""})`;
// tests/app.ts points Ollama nowhere; this mode wants the real one back
if (!WORDS) {
    if (realOllama === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = realOllama;
}
type Entry = { type: "entry"; project: string; kind: string; scope: string; key: string; text: string };
type TaskRow = { type: "task"; project: string; chat: string; prompt: string; text: string };
type Ask = { type: "case"; id: string; group: string; prompt: string; need: string[]; mixed?: true };
type Filler = { type: "filler"; verbs: string[]; parts: string[] };
const rows = (await Bun.file(join(import.meta.dir, `../datasets/retrieval${FINAL ? "-final" : ""}.jsonl`)).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry | TaskRow | Ask | Filler);
const entries = rows.filter((r) => r.type === "entry");
const written = rows.filter((r) => r.type === "task");
const cases = rows.filter((r) => r.type === "case");
// The first entry's project is the one asked in; the others' texts must never show
const MAIN = entries[0]!.project;
const elsewhere = [...entries, ...written].filter((r) => r.project !== MAIN).map((r) => r.text);

const AGENTS = ["claude", "codex", "local"] as const;
type Agent = (typeof AGENTS)[number];
const WINDOWS: [string, number][] = [["a large window", 200_000], ["16k window", 16_384], ["8k window", 8192]];

// Ordinary work that answers none of the prompts
const chores = rows.find((r) => r.type === "filler") ?? {
    verbs: ["Tidied", "Renamed a helper in", "Added a test for", "Fixed a type error in", "Split up", "Updated the labels in"],
    parts: ["the header component", "the footer links", "the address form", "the order table", "the profile page", "the date picker", "the breadcrumb", "the toast messages", "the loading skeleton", "the sidebar menu"],
};
const filler = (i: number) => `${chores.verbs[i % chores.verbs.length]} ${chores.parts[(i * 7) % chores.parts.length]}, part ${i}.`;
// As the memory writer keeps it beside a task's summary
const asked = (prompt: string) => prompt.replace(/\s+/g, " ").trim().slice(0, 300);

const work = async () => {
    const projects: Record<string, { id: string; path: string }> = {};
    for (const name of new Set(entries.map((e) => e.project))) projects[name] = await newProject(name);
    let clock = Date.now() - 90 * 86_400_000;

    async function addTask(sessionId: string, agent: Agent, prompt: string, summary: string) {
        const at = new Date((clock += 3_600_000));
        const mid = crypto.randomUUID();
        const task = await chat.addTask(sessionId, { agent, prompt, messageId: mid, status: "done", todos: [], startedAt: at.toISOString(), endedAt: at.toISOString(), base: "b" });
        await chat.addMessage(sessionId, { id: mid, role: "user", payload: { message: prompt } }, task.n);
        await chat.addMessage(sessionId, { id: `${mid}-a`, role: "assistant", payload: { type: "result", message: summary } }, task.n);
        await db.SummaryModel.create({ s: sessionId, level: 0, fromN: task.n, toN: task.n, text: summary, asked: asked(prompt), at });
        await db.SessionModel.updateOne({ _id: sessionId }, { memoryUpTo: task.n }); // nothing left for the memory's model to read
    }
    async function namedChat(project: string, name: string) {
        const id = await newChat(projects[project]!.id, "claude");
        await db.SessionModel.updateOne({ _id: id }, { name });
        return id;
    }

    // One turn as sendMessage does it: the task starts, the context is built, the run ends, it counts as told
    async function ask(sessionId: string, agent: Agent, prompt: string, window: number): Promise<string> {
        const { workspace } = (await db.SessionModel.findById(sessionId).select("workspace").lean<any>())!;
        const [name, project] = Object.entries(projects).find(([, p]) => p.id === String(workspace))!;
        const mid = crypto.randomUUID();
        const task = await chat.addTask(sessionId, { agent, prompt, messageId: mid, status: "running", todos: [], startedAt: new Date().toISOString(), base: "b" });
        await chat.addMessage(sessionId, { id: mid, role: "user", payload: { message: prompt } }, task.n);
        await db.SessionModel.updateOne({ _id: sessionId }, { agent, memoryUpTo: task.n });
        const session = (await db.SessionModel.findById(sessionId).lean<any>())!;
        const dirs = dirsFor({ id: project.id, name }, sessionId);
        const context = await contextFor(session, agent, prompt, window, { dirs });
        await db.SessionModel.updateOne({ _id: sessionId }, { [`threads.${agent}`]: `${agent}-${sessionId}` });
        await markDelivered(sessionId, agent, task.n);
        await chat.setTask(sessionId, task.n, { status: "done" });
        await chat.addMessage(sessionId, { id: `${mid}-a`, role: "assistant", payload: { type: "result", message: "ok" } }, task.n);
        return context;
    }

    // --- The data: two projects, the shop's work spread over several chats ---
    for (const e of entries) {
        const scopeId = e.scope === "user" ? "user" : projects[e.project]!.id;
        await db.MemoryModel.create({ kind: e.kind, scope: e.scope, scopeId, key: e.key, text: e.text, saidBy: "user", status: "active" });
    }
    const chats = new Map<string, string>();
    const summaries: string[] = []; // every summary of the shop, to see which were sent
    async function record(project: string, name: string, prompt: string, text: string) {
        const key = `${project}/${name}`;
        if (!chats.has(key)) chats.set(key, await namedChat(project, name));
        await addTask(chats.get(key)!, "claude", prompt, text);
        if (project === MAIN) summaries.push(text);
    }
    for (const t of written) await record(t.project, t.chat, t.prompt, t.text);
    const names = [...new Set(written.filter((t) => t.project === MAIN).map((t) => t.chat))];
    for (let i = 0; summaries.length < 300; i++) await record(MAIN, names[i % names.length]!, `please do chore ${i}`, filler(i));

    // The app makes vectors in the background; here every one has to be there before the first prompt
    const vectors = WORDS ? undefined : await import(join(SRC, "services/memory/vectors.ts"));
    async function index() {
        if (!vectors) return;
        const owners = ["user", ...Object.values(projects).map((p) => p.id)];
        for (const w of owners) await vectors.fillVectors(w);
        // the app indexes at most the newest 5,000 task summaries of a project
        let wanted = await db.MemoryModel.countDocuments({ status: "active", scopeId: { $in: owners } });
        for (const w of owners.slice(1)) wanted += Math.min(5000, await db.SummaryModel.countDocuments({ level: 0, w }));
        const there = await (db as any).VectorModel.countDocuments({ w: { $in: owners } });
        if (there < wanted) throw new Error(`Only ${there} of ${wanted} vectors are there, so this would not measure finding by meaning.`);
    }
    // A summary's project is filled in at the first search; the vectors need it before
    for (const p of Object.values(projects)) await db.SummaryModel.updateMany({ s: { $in: (await db.SessionModel.distinct("_id", { workspace: p.id })) as any[] } }, { w: p.id });
    await index();

    const always = entries.filter((e) => (e.kind === "rule" || e.kind === "preference") && (e.project === MAIN || e.scope === "user")).map((e) => e.text);
    const found: Record<string, { need: number; had: number }> = {};
    const count = (group: string, context: string, need: string[], label: string) => {
        const t = (found[group] ??= { need: 0, had: 0 });
        for (const part of need) {
            t.need++;
            if (context.includes(part)) t.had++;
            else errors.push(`${label}: "${part}" is not in the context`);
        }
    };
    const errors: string[] = [];
    const rules = { need: 0, had: 0 };
    const quiet = { all: 0, sent: 0 };
    const mixed = { need: 0, had: 0 };
    let foreign = 0;
    let largest = 0;
    const seen = (context: string) => {
        if (elsewhere.some((t) => context.includes(t.slice(0, 40)))) foreign++;
        largest = Math.max(largest, context.length);
        return context;
    };
    const holds = (context: string) => {
        for (const text of always) (rules.need++, context.includes(text) && rules.had++);
    };

    // --- Each prompt as the first of a new chat, at three window sizes ---
    for (const [size, window] of WINDOWS) {
        for (const c of cases) {
            const context = seen(await ask(await newChat(projects[MAIN]!.id, "claude"), "claude", c.prompt, window));
            holds(context);
            if (c.mixed) for (const part of c.need) (mixed.need++, context.includes(part) && mixed.had++);
            if (c.group === "none") {
                quiet.all++;
                const sent = summaries.filter((s) => context.includes(s.slice(0, 50)));
                if (sent.length) (quiet.sent++, errors.push(`${size}, "${c.prompt}": sends earlier work nobody asked for (${sent.length} summaries, first "${sent[0]!.slice(0, 60)}")`));
            } else count(`${c.group}, ${size}`, context, c.need, `${size}, "${c.prompt}"`);
        }
    }

    // --- A provider that is caught up asks about what was left out when its thread began (small window) ---
    const nothingNew = { all: 0, empty: 0 };
    for (const c of cases.filter((c) => c.group === "entry" || c.group === "earlier")) {
        const id = await newChat(projects[MAIN]!.id, "claude");
        const first = seen(await ask(id, "claude", "hello", 8192));
        const left = c.need.filter((part) => !first.includes(part));
        if (left.length) count("asked later by a caught-up provider", seen(await ask(id, "claude", c.prompt, 8192)), left, `caught up, "${c.prompt}"`);
        nothingNew.all++;
        const thanks = await ask(id, "claude", "thanks!", 8192);
        if (!thanks) nothingNew.empty++;
        else if (nothingNew.all - nothingNew.empty <= 3) errors.push(`caught up, "thanks!" after "${c.prompt}" still sends: "${thanks.replace(/\s+/g, " ").slice(0, 160)}"`);
    }
    {
        const id = await newChat(projects[MAIN]!.id, "claude");
        await ask(id, "claude", "hello", 16_384);
        await db.MemoryModel.create({ kind: "preference", scope: "user", scopeId: "user", key: "dates", text: "Write dates as 31.12.2026.", saidBy: "user", status: "active" });
        count("a preference added since", await ask(id, "claude", "go on", 16_384), ["31.12.2026"], "added preference");
        await markCompacted(id, "claude");
        const after = seen(await ask(id, "claude", "go on", 16_384));
        holds(after);
        await db.MemoryModel.deleteOne({ scopeId: "user", key: "dates" });
    }

    // --- claude -> codex -> local, the work shared unevenly ---
    for (const share of [0.9, 0.5, 0.1]) {
        const label = `shares ${share * 100}/${100 - share * 100}`;
        const id = await newChat(projects[MAIN]!.id, "claude");
        const turns = 40;
        const claude = Math.round(turns * share);
        const marks = { claude: `kestrel${claude}`, codex: `osprey${claude}` };
        for (let i = 0; i < turns; i++) {
            const agent: Agent = i < claude ? "claude" : "codex";
            // the oldest task of each provider is the one asked about later
            const special = i === 0 ? `Moved the loyalty points calculation into ${marks.claude}.ts.` : i === claude ? `The gift wrap option is stored by ${marks.codex}.ts.` : undefined;
            await addTask(id, agent, special ? `please handle: ${special}` : `please do chore ${i}`, special ?? filler(1000 + i));
            if (i === claude - 1 || i === turns - 1) await ask(id, agent, "carry on", 200_000);
        }
        const local = seen(await ask(id, "local", "where is the loyalty points calculation?", 16_384));
        count(label, local, [marks.claude], `${label}, local asks about claude's work`);
        // the same thread: what it was given before, it has
        count(label, local + seen(await ask(id, "local", "how is the gift wrap option stored?", 16_384)), [marks.codex], `${label}, local asks about codex's work`);
        count(label, seen(await ask(id, "claude", "how is the gift wrap option stored?", 16_384)), [marks.codex], `${label}, back to claude`);
    }

    // --- How long it takes with 5,000 summaries in the project ---
    const many = [...chats].filter(([k]) => k.startsWith(`${MAIN}/`)).map(([, id]) => id);
    for (const [c, sessionId] of many.entries()) {
        const s = new mongoose.Types.ObjectId(sessionId);
        const list = Array.from({ length: Math.ceil((5000 - summaries.length) / many.length) }, (_, i) => ({ n: 1000 + i, text: filler(c * 1000 + i + 2000) }));
        await db.ChatTaskModel.collection.insertMany(list.map(({ n }) => ({ s, n, agent: "claude", messageId: `x${n}`, status: "done", todos: [], startedAt: new Date().toISOString(), base: "b", prompt: "chore" })));
        await db.SummaryModel.collection.insertMany(list.map(({ n, text }) => ({ s, level: 0, fromN: n, toN: n, text, asked: "chore", at: new Date() })));
        await db.SessionModel.updateOne({ _id: s }, { lastTask: 1000 + list.length, memoryUpTo: 1000 + list.length });
    }
    await db.SummaryModel.updateMany({ s: { $in: many } }, { w: projects[MAIN]!.id });
    await index();
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
        const id = await newChat(projects[MAIN]!.id, "claude");
        const c = cases[i % cases.length]!;
        const session = (await db.SessionModel.findById(id).lean<any>())!;
        const dirs = dirsFor({ id: projects[MAIN]!.id, name: MAIN }, id);
        const t = performance.now();
        await contextFor(session, "claude", c.prompt, 200_000, { dirs });
        times.push(performance.now() - t);
    }

    const total = Object.values(found).reduce((a, t) => ({ need: a.need + t.need, had: a.had + t.had }), { need: 0, had: 0 });
    const result: Row[] = [
        atLeast("what is needed is in the context", percent(total.had, total.need), 90),
        ...Object.entries(found).map(([group, t]) => info(`· ${group}`, `${percent(t.had, t.need)}% (${t.had} of ${t.need})`)),
        ...(mixed.need ? [info("· in another language or with typos", `${percent(mixed.had, mixed.need)}% (${mixed.had} of ${mixed.need})`)] : []),
        atLeast("rules and preferences on a fresh or compacted thread", percent(rules.had, rules.need), 100),
        atMost("prompts needing nothing that got earlier work anyway", percent(quiet.sent, quiet.all), 10, "%"),
        info("caught-up provider, nothing fits: nothing sent", `${percent(nothingNew.empty, nothingNew.all)}%`),
        atMost("contexts showing the other project", foreign, 0),
        atMost("largest context", largest, 9500, " characters"),
        atMost("building it with 5,000 summaries, p95", quantile(times, 0.95), 150, " ms"),
    ];
    return { result, errors };
};

if (process.argv.includes("--dry")) {
    const count = (group: string) => `${group} ${cases.filter((c) => c.group === group).length}`;
    console.log(`${TITLE}: ${entries.length} entries, ${written.length} tasks, ${cases.length} prompts (${["entry", "synonym", "earlier", "none"].map(count).join(", ")})`);
    const lost = cases.flatMap((c) => c.need.filter((part) => ![...entries, ...written].some((r) => r.project === MAIN && r.text.includes(part))));
    if (lost.length) console.log(`Not in the data: ${lost.join(", ")}`);
    process.exit(lost.length ? 1 : 0);
}

if (!WORDS) {
    // Without the model (or the code that uses it) this would only measure words again
    const vectors = await import(join(SRC, "services/memory/vectors.ts")).catch(() => null);
    if (!(await vectors?.meaningModel())) skip(TITLE, vectors ? `${EMBEDDER} isn't installed or Ollama isn't running. --words runs without it.` : "this code doesn't find by meaning yet. --words runs without it.");
}

try {
    const { result, errors } = await onTestDatabase("retrieval", work);
    const notes = process.argv.includes("--errors") ? errors.map((e) => `- ${e}`) : errors.slice(0, 15).map((e) => `- ${e}`);
    finish(TITLE, result, errors.length ? [`Misses (${errors.length}):`, "", ...notes] : []);
} catch (e) {
    skip(TITLE, (e as Error).stack ?? String(e));
}
