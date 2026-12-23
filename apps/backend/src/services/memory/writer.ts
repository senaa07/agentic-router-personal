// The only thing that writes memory from chats: finished tasks queue up per chat and are read in batches by a small model,
// in the background, one update at a time in the whole app.
import { PIPED, redact, risky, unlinked } from "../../lib/secrets";
import { meaningModel, vectorsLater } from "./vectors";
import { UNDONE } from "./recall";
import type { MemoryStatus } from "commons/types";
import { MemoryModel, SessionModel, SummaryModel, WorkspaceModel } from "db/client";
import type { Client } from "../../lib/client";
import { errorKind } from "../../lib/errors";
import { record } from "../../lib/metrics";
import { modelsInUse } from "../../lib/running";
import { messagesOfTasks, tasksOf, type StoredTask } from "../chat/store";
import { applyOps, exportMemory, looksSecret, scopeIds, type Said } from "./entries";
import * as real from "./extract";
import type { Known, Turn } from "./extract";
import { dirsFor, readSteps } from "./store";

export type Extractor = Pick<typeof real, "extract" | "condense" | "memoryModel">;

const BATCH = 10; // tasks per model call, and how many queued tasks start an update
const IDLE_MS = 120_000;
const BUSY_MS = 30_000;
const TIMEOUT_MS = 300_000;
const BACKLOG = 200; // ponytail: a chat from before the memory starts this far back; older tasks stay in the conversation files
const GROUP = 50; // summaries of one level that make one of the next
const CUT = 4000; // characters of a prompt or an answer the model reads
const TRIES = 3; // failures of one task before it is skipped
const RETRY_MS = 60_000; // doubled after every failure in a row
const RETRY_MAX = 1_800_000;

// The model answered, and the answer can't be used (see extract.ts). Anything else (no memory, a timeout, a broken
// connection) is this computer's trouble, not the task's
class Failed extends Error {}
// It didn't answer in time: a task that does this on its own every time is passed over too, or it blocks the chat
class Slow extends Error {}
const late = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || /took too long/.test(e.message));
const UNUSABLE = /usable|unusable|empty summary|summary was empty/i;
// A long reply loses its middle: the conclusion is at the end
export const ends = (text: string) => (text.length <= CUT ? text : `${text.slice(0, 1500)}\n[...]\n${text.slice(-2500)}`);
const HIDDEN = "(left out: it looked like a secret)";
// The start of the prompt, to find the task by; nothing if it holds a secret
const askedBy = (prompt: string) => (looksSecret(prompt) ? "" : prompt.replace(/\s+/g, " ").trim().slice(0, 300));
const summaryText = (text: string, max: number) => {
    const line = text.replace(/\s+/g, " ").trim();
    return looksSecret(line) ? HIDDEN : line.slice(0, max);
};
// single: read task by task up to this one; tries: failures per task; row: failures in a row
type State = { running?: boolean; lastAt?: string; error?: string; skipped?: string; single?: number; tries?: Map<number, number>; timeouts?: Map<number, number>; row?: number };

export function makeWriter(extractor: Extractor = real) {
    const state = new Map<string, State>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const queued = new Map<string, Promise<void>>(); // waiting, not yet started
    let tail: Promise<unknown> = Promise.resolve();
    let current: AbortController | undefined;
    let pausedUntil = 0; // a local run takes a moment to claim its model
    let tabs: Client | undefined; // any tab's broadcast reaches all of them

    const changed = () => tabs?.broadcast({ type: "memories-changed", payload: {} });
    const of = (sessionId: string) => state.get(sessionId) ?? state.set(sessionId, {}).get(sessionId)!;
    const retry = (sessionId: string) => {
        const s = of(sessionId);
        later(sessionId, Math.min(RETRY_MAX, RETRY_MS * 2 ** (s.row ?? 0)));
        s.row = (s.row ?? 0) + 1;
    };

    function later(sessionId: string, ms: number) {
        clearTimeout(timers.get(sessionId));
        const timer = setTimeout(() => void update(sessionId), ms);
        timer.unref?.();
        timers.set(sessionId, timer);
    }

    // Queues an update; resolves when it is over. Never rejects: the reason is in the status
    function update(sessionId: string, client?: Client): Promise<void> {
        tabs = client ?? tabs;
        clearTimeout(timers.get(sessionId));
        const waiting = queued.get(sessionId);
        if (waiting) return waiting;
        const work = tail.then(async () => {
            queued.delete(sessionId);
            if (modelsInUse.length || Date.now() < pausedUntil) return later(sessionId, BUSY_MS);
            const s = of(sessionId);
            // Not an error to log: the turns stay queued until there is a model
            if (!(await extractor.memoryModel().catch(() => null))) return void ((s.error = "No model for the memory is set up."), retry(sessionId), changed());
            const t = performance.now();
            s.running = true;
            current = new AbortController();
            try {
                if (await readQueue(sessionId, current.signal)) {
                    s.lastAt = new Date().toISOString();
                    record("memory update", performance.now() - t);
                }
                delete s.error;
                delete s.row;
            } catch (e) {
                // Stopped to make room for a local model: not a failure
                if (current.signal.aborted) later(sessionId, BUSY_MS);
                else {
                    s.error = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
                    console.error(`Couldn't update the memory: ${errorKind(e)}`);
                    retry(sessionId);
                }
            } finally {
                s.running = false;
                current = undefined;
                changed();
            }
        });
        tail = work.catch((e) => console.error(`Couldn't update the memory: ${errorKind(e)}`));
        queued.set(sessionId, work);
        return work;
    }

    // True if anything was read. A batch is marked read only after all of it is saved
    async function readQueue(sessionId: string, signal: AbortSignal): Promise<boolean> {
        let read = false;
        while (!modelsInUse.length) {
            signal.throwIfAborted();
            const session = await SessionModel.findById(sessionId).select("workspace memoryUpTo lastTask").lean<any>();
            if (!session) return read;
            const last: number = session.lastTask ?? 0;
            const upTo: number = session.memoryUpTo ?? Math.max(0, last - BACKLOG);
            if (upTo >= last) break;
            const s = of(sessionId);
            const size = upTo < (s.single ?? 0) ? 1 : BATCH;
            const found = await tasksOf(sessionId, { ns: Array.from({ length: Math.min(size, last - upTo) }, (_, i) => upTo + 1 + i) });
            const running = found.find((t) => t.status === "running");
            const batch = found.filter((t) => t.status !== "undone" && (!running || t.n < running.n));
            const to = running ? running.n - 1 : Math.min(last, upTo + size);
            if (to <= upTo) break;
            try {
                if (batch.length) await readBatch(sessionId, session.workspace, batch, signal);
            } catch (e) {
                if (!(e instanceof Failed || e instanceof Slow) || signal.aborted) throw e;
                // One of several may be the cause: they are read one by one
                if (batch.length > 1) {
                    s.single = to;
                    continue;
                }
                const task = batch[0]!;
                const counts = e instanceof Slow ? (s.timeouts ??= new Map<number, number>()) : (s.tries ??= new Map<number, number>());
                const tries = counts.get(task.n) ?? 0;
                counts.set(task.n, tries + 1);
                if (tries + 1 < TRIES) {
                    s.single = Math.max(s.single ?? 0, to);
                    throw e;
                }
                await skip(sessionId, task);
                s.skipped = `Skipped task ${task.n}: the model ${e instanceof Slow ? "took too long on" : "failed on"} it ${TRIES} times. Its prompt stands as its summary.`;
            }
            await SessionModel.updateOne({ _id: sessionId }, { $max: { memoryUpTo: to } });
            read = true;
        }
        await condenseLevel(sessionId, 1, signal);
        await condenseLevel(sessionId, 2, signal);
        return read;
    }

    // The handoff still has something of a task the model can't read
    async function skip(sessionId: string, task: StoredTask) {
        await SummaryModel.updateOne({ s: sessionId, level: 0, fromN: task.n }, { $set: { plain: false, toN: task.n, text: summaryText(task.prompt, 400) || "(no prompt)", asked: askedBy(task.prompt) } }, { upsert: true });
    }

    async function readBatch(sessionId: string, workspace: unknown, tasks: StoredTask[], signal: AbortSignal) {
        const workspaceId = String(workspace);
        const name = (await WorkspaceModel.findById(workspaceId).select("name").lean<any>())?.name ?? "";
        const dirs = dirsFor({ id: workspaceId, name }, sessionId);
        const messages = await messagesOfTasks(sessionId, tasks.map((t) => t.n));
        const said: Said[] = [];
        const turns: Turn[] = [];
        for (const t of tasks) {
            const reply = messages.findLast((m) => m.n === t.n && m.role === "assistant");
            const steps = await readSteps(dirs.session, t).catch((e) => (console.warn("Couldn't read steps for the memory:", e?.code ?? e?.name), []));
            const files = [...new Set(steps.flatMap((s) => s.files.map((f) => f.path)))].slice(0, 30);
            const typed = messages.find((m) => m.id === t.messageId)?.payload.message ?? "";
            turns.push({ n: t.n, agent: t.agent, status: t.status, prompt: t.prompt.slice(0, CUT), reply: ends(reply?.payload.message ?? ""), files });
            // What the user wrote for this task: a continued one has the first prompt and what was typed now
            said.push({ n: t.n, agent: t.agent, at: t.startedAt, prompt: `${t.prompt}\n${typed}`, seq: messages.find((m) => m.id === t.messageId)?.seq });
        }
        const ids = { sessionId, workspaceId };
        const active = await MemoryModel.find({ scopeId: { $in: scopeIds(ids) }, status: "active" }).sort({ updatedAt: -1 }).limit(100).lean<any[]>();
        const known: Known[] = active.map((d) => ({ id: String(d._id), kind: d.kind, scope: d.scope, ...(d.key && { key: d.key }), text: d.text, saidBy: d.saidBy }));
        const got = await ask(signal, (limited) => extractor.extract({ known, turns }, limited));
        // The chat may have been deleted, or tasks undone, while the model worked
        if (!(await SessionModel.exists({ _id: sessionId }))) return;
        const now = await tasksOf(sessionId, { ns: tasks.map((t) => t.n) });
        const undone = new Set(now.filter((t) => t.status === "undone").map((t) => t.n));
        await applyOps(got.ops.filter((o) => !undone.has(o.n)), ids, said);
        for (const { n, text } of got.summaries) {
            if (!tasks.some((t) => t.n === n) || typeof text !== "string" || !text.trim()) continue;
            const line = summaryText(unlinked(text, tasks.find((t) => t.n === n)!.prompt), 400);
            await SummaryModel.updateOne({ s: sessionId, level: 0, fromN: n }, { $set: { w: workspaceId, plain: false, toN: n, text: undone.has(n) ? UNDONE + line : line, asked: askedBy(tasks.find((t) => t.n === n)!.prompt) } }, { upsert: true });
        }
        for (const w of scopeIds(ids)) vectorsLater(w);
        await exportMemory(workspaceId).catch((e) => console.error(`Couldn't write memories.md: ${errorKind(e)}`));
    }

    // One call of the model, with its own time limit. Throws Failed if the model's answer was no good
    async function ask<T>(signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
        try {
            return await call(AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]));
        } catch (e) {
            if (!signal.aborted && late(e)) throw new Slow((e as Error).message);
            if (signal.aborted || !(e instanceof SyntaxError || (e instanceof Error && UNUSABLE.test(e.message)))) throw e;
            throw new Failed((e as Error).message);
        }
    }

    async function condenseLevel(sessionId: string, level: 1 | 2, signal: AbortSignal) {
        for (;;) {
            const done = await SummaryModel.findOne({ s: sessionId, level }).sort({ fromN: -1 }).lean<any>();
            const below = await SummaryModel.find({ s: sessionId, level: level - 1, fromN: { $gt: done?.toN ?? 0 } }).sort({ fromN: 1 }).limit(GROUP).lean<any[]>();
            // A plain summary of a task the model hasn't read yet waits for it
            const read = (await SessionModel.findById(sessionId).select("memoryUpTo").lean<any>())?.memoryUpTo ?? 0;
            if (below.length < GROUP || below.some((d) => d.plain && d.fromN > read)) return;
            const text = summaryText(await ask(signal, (limited) => extractor.condense(below.map((d) => d.text), limited)), 1200);
            if (!text) throw new Error("The model's summary was empty.");
            await SummaryModel.updateOne({ s: sessionId, level, fromN: below[0].fromN }, { $set: { toN: below.at(-1).toN, text } }, { upsert: true });
        }
    }

    // A finished task can be found and told at once, without a model: what was asked and how the answer ended.
    // The model's summary takes its place later (the writer goes by memoryUpTo, not by what has a summary)
    async function plainSummaries(sessionId: string, workspace: unknown, after: number) {
        const tasks = (await tasksOf(sessionId, { from: after + 1, last: 5 })).filter((t) => t.status !== "running" && t.status !== "undone");
        if (!tasks.length) return;
        const messages = await messagesOfTasks(sessionId, tasks.map((t) => t.n));
        const flat = (text: string, typed: string) => unlinked(redact(text), typed).replace(/\s+/g, " ").trim(); // cleaned before it is cut
        for (const t of tasks) {
            const full = flat(messages.findLast((m) => m.n === t.n && m.role === "assistant")?.payload.message ?? "", t.prompt);
            // No model has read it: a command in it may come from a file, and would be told to other chats as if it were advice
            const answer = PIPED.test(full.slice(-1000)) || risky(full.slice(-1000), t.prompt) ? "" : full;
            const text = `Asked: ${flat(t.prompt, t.prompt).slice(0, 150)}${t.status === "done" ? "" : ` (${t.status})`}${answer && `. Answer ended: ${answer.slice(-220)}`}`;
            await SummaryModel.updateOne({ s: sessionId, level: 0, fromN: t.n }, { $setOnInsert: { toN: t.n, text, asked: askedBy(t.prompt), w: workspace, plain: true } }, { upsert: true });
        }
        vectorsLater(String(workspace));
    }

    return {
        update,
        // After a run: at once when enough tasks wait, else once the chat has been quiet
        async taskFinished(sessionId: string, client?: Client) {
            tabs = client ?? tabs;
            // Never rejects: it runs after the reply, and the next task tries again
            const session = await SessionModel.findById(sessionId).select("workspace memoryUpTo lastTask").lean<any>().catch((e) => void console.error(`Couldn't read the memory's queue: ${errorKind(e)}`));
            if (!session) return;
            await plainSummaries(sessionId, session.workspace, session.memoryUpTo ?? 0).catch((e) => console.error(`Couldn't keep a task's summary: ${errorKind(e)}`));
            if ((session.lastTask ?? 0) - (session.memoryUpTo ?? 0) >= BATCH) void update(sessionId);
            else later(sessionId, IDLE_MS);
        },
        // A local model is about to run
        pause() {
            pausedUntil = Date.now() + 10_000;
            current?.abort();
        },
        async status(sessionId?: string): Promise<MemoryStatus> {
            const model = await extractor.memoryModel();
            const session = sessionId ? await SessionModel.findById(sessionId).select("memoryUpTo lastTask").lean<any>() : null;
            const s: State = (sessionId && state.get(sessionId)) || {};
            const pending = session ? Math.min(BACKLOG, Math.max(0, (session.lastTask ?? 0) - (session.memoryUpTo ?? 0))) : 0;
            return { model, meaning: await meaningModel(), pending, running: !!s.running || (!!sessionId && queued.has(sessionId)), ...(s.lastAt && { lastAt: s.lastAt }), ...((s.error || s.skipped) && { error: s.error ?? s.skipped }) };
        },
    };
}

export { UNDONE };
export const memoryWriter = makeWriter();
