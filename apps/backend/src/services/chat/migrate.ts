// Storage 1 kept a chat's messages and tasks inside its session document; storage 2 gives each its own.
// The old document is copied to sessions_v1 first, which is never deleted. Until one last update switches the chat over,
// the arrays stay the truth: a stop anywhere means the next start does the chat again from the beginning.
import { isDeepStrictEqual } from "node:util";
import mongoose from "mongoose";
import { ChatMessageModel, ChatTaskModel, MemoryModel, SessionModel, SummaryModel, WorkspaceModel } from "db/client";
import { errorKind } from "../../lib/errors";
import { dirsFor, writeCheckpoint, writeSessionFile } from "../memory/store";
import { PART_TASKS, rebuildConversation } from "../memory/conversation";
import { repair, type OldMessage } from "./repair";
import { moveSteps } from "./splitLogs";

const BATCH = 1000;
const LIMIT = 16 * 1024 * 1024; // the largest document MongoDB takes
const ADDED = ["storage", "count", "lastSeq", "lastTask", "title", "totals", "updatedAt"];

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const v1 = () => mongoose.connection.collection("sessions_v1");
const inBatches = async (collection: typeof ChatMessageModel.collection, docs: object[]) => {
    for (let i = 0; i < docs.length; i += BATCH) await collection.insertMany(docs.slice(i, i + BATCH).map((d) => ({ ...d })));
};
const toDoc = (s: unknown, m: OldMessage, seq: number, n: number | undefined, at: Date) => ({ ...(m.extra && { extra: m.extra }), s, seq, mid: m.id, ...(n && { n }), role: m.role, payload: m.payload, at });
const asOld = (d: any) => ({ id: d.mid, role: d.role, payload: d.payload, ...(d.extra && { extra: d.extra }) });
const stored = async (s: unknown) => ({
    messages: (await ChatMessageModel.collection.find({ s: s as never }).sort({ seq: 1 }).toArray()).map(asOld),
    tasks: (await ChatTaskModel.collection.find({ s: s as never }).sort({ n: 1 }).toArray()).map(({ _id, s, ...t }) => t),
});

async function dirsOf(doc: any) {
    const workspace = await WorkspaceModel.findById(doc.workspace);
    return workspace && dirsFor({ id: String(workspace._id), name: workspace.name }, String(doc._id));
}

// The task of each message: the one of the prompt before it. A message is as old as its task; the ones before tasks, as the chat
function placed(messages: OldMessage[], tasks: any[], doc: any) {
    const byMessage = new Map(tasks.map((t) => [t.messageId, t]));
    let task: any;
    return messages.map((m) => {
        if (m.role === "user") task = byMessage.get(m.id);
        const at = new Date(task?.startedAt ?? NaN);
        return { m, n: task?.n as number | undefined, at: Number.isNaN(at.getTime()) ? (doc._id.getTimestamp() as Date) : at };
    });
}

// What the page shows of a chat, and what the app needs without loading it
function summary(doc: any, messages: any[], tasks: any[]) {
    const usage = messages.filter((m) => m.role === "assistant" && m.payload.usage).map((m) => m.payload.usage);
    const context = usage.findLast((u) => u.contextTokens != null && u.contextWindow);
    const costs = usage.filter((u) => typeof u.costUsd === "number");
    const first = messages.find((m) => m.role === "user")?.payload.message;
    const total = (f: (u: any) => number) => usage.reduce((sum, u) => sum + f(u), 0);
    // A thread from before totals were stored: its last reply's cost was the thread's total
    const agentOf = new Map(tasks.map((t) => [t.messageId, t.agent]));
    const last: Record<string, number> = {};
    let asked: string | undefined;
    let contextAgent: string | undefined;
    for (const m of messages) {
        if (m.role === "user") asked = agentOf.get(m.id);
        else if (asked && typeof m.payload.usage?.costUsd === "number") last[asked] = m.payload.usage.costUsd;
        if (context && m.payload.usage === context) contextAgent = asked;
    }
    const costTotals = Object.fromEntries(Object.entries(last).filter(([a]) => doc.threads?.[a] && typeof doc.costTotals?.[a] !== "number"));
    const times = tasks.flatMap((t) => [t.endedAt, t.startedAt]).map((t) => Date.parse(t)).filter(Number.isFinite);
    return {
        count: messages.length,
        lastSeq: messages.length,
        lastTask: tasks.reduce((max, t) => Math.max(max, num(t.n)), 0),
        ...(typeof first === "string" && { title: first.replace(/\s+/g, " ").trim().slice(0, 120) }),
        totals: {
            responses: usage.length,
            durationMs: total((u) => num(u.durationMs)),
            inputTokens: total((u) => num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheCreationTokens)),
            outputTokens: total((u) => num(u.outputTokens)),
            ...(costs.length && { costUsd: costs.reduce((sum, u) => sum + num(u.costUsd), 0) }),
            ...(context && { contextTokens: context.contextTokens, contextWindow: context.contextWindow, contextAgent }),
        },
        updatedAt: times.length ? new Date(Math.max(...times)) : doc._id.getTimestamp(),
        // A missing or damaged costTotals is replaced, not added to
        ...(Object.keys(costTotals).length && (doc.costTotals && typeof doc.costTotals === "object" ? Object.fromEntries(Object.entries(costTotals).map(([a, c]) => [`costTotals.${a}`, c])) : { costTotals })),
    };
}

async function convert(doc: any): Promise<void> {
    await v1().updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
    const { messages, tasks, renumbered, notes } = repair(doc.conversation, doc.tasks);
    const done = { $unset: { conversation: "", tasks: "", convertError: "" } };
    // Nothing in either: whatever the collections hold for this chat is its history
    if (!messages.length && !tasks.length && !notes.length) {
        await SessionModel.collection.updateOne({ _id: doc._id, "conversation.0": { $exists: false }, "tasks.0": { $exists: false } }, { $set: { storage: 2 }, ...done });
        return;
    }
    // What an earlier try left is made again from the arrays
    await ChatMessageModel.collection.deleteMany({ s: doc._id });
    await ChatTaskModel.collection.deleteMany({ s: doc._id });
    await inBatches(ChatMessageModel.collection, placed(messages, tasks, doc).map(({ m, n, at }, i) => toDoc(doc._id, m, i + 1, n, at)));
    await inBatches(ChatTaskModel.collection as never, tasks.map((t) => ({ ...t, s: doc._id })));

    const back = await stored(doc._id);
    if (!isDeepStrictEqual(back.messages, messages)) throw new Error("the copied messages differ from the chat's");
    if (!isDeepStrictEqual(back.tasks, [...tasks].sort((a, b) => a.n - b.n))) throw new Error("the copied tasks differ from the chat's");

    // A second task of one number has no steps of its own to undo: they leave the first one's log
    const dirs = renumbered.length ? await dirsOf(doc) : null;
    if (dirs) for (const r of [...renumbered].reverse()) await moveSteps(dirs.session, r.task, r.from, r.task.n, false);

    const unchanged = { _id: doc._id, ...(doc.conversation !== undefined && { conversation: doc.conversation }), ...(doc.tasks !== undefined && { tasks: doc.tasks }) };
    const r = await SessionModel.collection.updateOne(unchanged, { $set: { storage: 2, ...summary(doc, messages, tasks) }, ...done });
    if (!r.matchedCount) throw new Error("the chat changed while it was converted");
    if (notes.length) console.warn(`Repaired chat ${doc._id} while converting it: ${notes.join("; ")}`);
}

// A converted chat on which the older version ran: it wrote new arrays, numbering its tasks from 1 again, and logged
// their steps under those numbers. Messages and tasks get the next free numbers, and the logs move with them.
// Done again after a stop, what is already there is found by its id and left.
async function append(doc: any): Promise<void> {
    const s = doc._id;
    await v1().updateOne({ _id: `${s}:${num(doc.lastSeq)}` as never }, { $setOnInsert: { chat: s, conversation: doc.conversation, tasks: doc.tasks } }, { upsert: true });
    const { messages, tasks, notes } = repair(doc.conversation, doc.tasks, `repaired-after-${num(doc.lastSeq)}`);
    const known = new Map((await ChatMessageModel.collection.find({ s, mid: { $in: messages.map((m) => m.id) } }, { projection: { mid: 1, seq: 1 } }).toArray()).map((d) => [d.mid as string, d.seq as number]));
    const there = new Map((await ChatTaskModel.collection.find({ s, messageId: { $in: tasks.map((t) => t.messageId) } }, { projection: { messageId: 1, n: 1 } }).toArray()).map((d) => [d.messageId as string, d.n as number]));
    const highest = async (c: typeof ChatMessageModel.collection, key: string) => num((await c.find({ s }).sort({ [key]: -1 }).limit(1).next())?.[key]);
    let n = Math.max(num(doc.lastTask), await highest(ChatTaskModel.collection as never, "n"));
    let seq = Math.max(num(doc.lastSeq), await highest(ChatMessageModel.collection, "seq"));

    const numbers = new Map<number, number>(); // the older version's number -> ours
    const renamed = [...tasks]
        .sort((a, b) => a.n - b.n)
        .map((t) => {
            const to = there.get(t.messageId) ?? ++n;
            numbers.set(t.n, to);
            return { from: t.n as number, task: { ...t, n: to, ...(t.continues && { continues: numbers.get(t.continues) }) } };
        });
    const all = placed(messages, renamed.map((r) => r.task), doc);
    const missing = all.filter((p) => !known.has(p.m.id)).map((p) => toDoc(s, p.m, ++seq, p.n, p.at));
    await inBatches(ChatMessageModel.collection, missing);
    await inBatches(ChatTaskModel.collection as never, renamed.filter((r) => !there.has(r.task.messageId)).map((r) => ({ ...r.task, s })));

    // New to the chat's totals: not there at all, or put there by a try that stopped before the switch
    const fresh = all.filter((p) => !known.has(p.m.id) || known.get(p.m.id)! > num(doc.lastSeq)).map((p) => p.m);
    const wanted = new Map(fresh.map((m) => [m.id, m]));
    const copied = (await ChatMessageModel.collection.find({ s, mid: { $in: [...wanted.keys()] } }).toArray()).map(asOld);
    if (copied.length !== wanted.size || !copied.every((m) => isDeepStrictEqual(m, wanted.get(m.id)))) throw new Error("the copied messages differ from the chat's");

    const dirs = await dirsOf(doc);
    // Highest first: a new number may be an older one still to be moved
    if (dirs) for (const r of [...renamed].reverse()) await moveSteps(dirs.session, r.task, r.from, r.task.n, true);

    const more = summary(doc, fresh, renamed.map((r) => r.task));
    const totals: Record<string, number> = { ...doc.totals };
    for (const [k, v] of Object.entries(more.totals)) totals[k] = k.startsWith("context") ? (v as number) : num(totals[k]) + (v as number);
    const seen = Object.fromEntries(
        Object.entries(doc.seen ?? {}).flatMap(([agent, m]) => {
            const moved = renamed.find((r) => r.from === m && r.task.agent === agent);
            return moved ? [[`seen.${agent}`, moved.task.n]] : [];
        }),
    );
    const r = await SessionModel.collection.updateOne(
        { _id: s, ...(doc.conversation !== undefined && { conversation: doc.conversation }), ...(doc.tasks !== undefined && { tasks: doc.tasks }) },
        {
            $set: {
                count: num(doc.count) + fresh.length,
                lastSeq: seq,
                lastTask: n,
                totals,
                updatedAt: new Date(Math.max(more.updatedAt.getTime(), doc.updatedAt?.getTime() ?? 0)),
                ...(!doc.title && more.title && { title: more.title }),
                ...seen,
            },
            // The redo record names the older version's numbers
            $unset: { conversation: "", tasks: "", redo: "" },
        },
    );
    if (!r.matchedCount) throw new Error("the chat changed while it was converted");
    console.warn(`Chat ${s}: added ${fresh.length} message(s) and ${renamed.length} task(s) the older version wrote${notes.length ? `; repaired: ${notes.join("; ")}` : ""}`);
    if (!dirs) return;
    // The files named after tasks are made again; a failure only leaves them stale
    try {
        const now = (await ChatTaskModel.collection.find({ s }).sort({ n: 1 }).toArray()) as any[];
        const touched = new Set(renamed.flatMap((r) => [r.from, r.task.n]));
        for (const t of now.filter((t) => touched.has(t.n))) await writeCheckpoint(dirs.session, t, doc.threads?.[t.agent]);
        await writeSessionFile(dirs.session, now, doc.threads ?? {});
        const parts = new Map(renamed.map((r) => [Math.ceil(r.task.n / PART_TASKS), r.task.n]));
        for (const last of parts.values()) await rebuildConversation(String(s), dirs.session, last);
    } catch (e) {
        console.error(`Couldn't rewrite the files of chat ${s}: ${errorKind(e)}`);
    }
}

// At start. A chat that fails is left as it was and reported; the others go on
export async function migrateChats(): Promise<{ converted: number; failed: string[] }> {
    await Promise.all([ChatMessageModel, ChatTaskModel, SessionModel, MemoryModel, SummaryModel].map((m) => m.init()));
    // Also converted chats with arrays again: the version before storage 2 was used on them
    const old = { $or: [{ storage: { $ne: 2 } }, { "conversation.0": { $exists: true } }, { "tasks.0": { $exists: true } }] };
    const ids = await SessionModel.collection.find(old, { projection: { _id: 1 } }).toArray();
    let converted = 0;
    const failed: string[] = [];
    for (const { _id } of ids) {
        let doc: any;
        try {
            doc = await SessionModel.collection.findOne({ _id });
            if (!doc) continue;
            await (doc.storage === 2 ? append(doc) : convert(doc));
            converted++;
        } catch (e) {
            failed.push(String(_id));
            const reason = e instanceof Error && !("code" in e) ? e.message : errorKind(e);
            console.error(`Couldn't convert chat ${_id} to the new storage, it is left as it was: ${reason}`);
            await takeBack(doc ?? { _id }, reason).catch((err) => console.error(`Couldn't remove the half-made copy: ${errorKind(err)}`));
        }
    }
    return { converted, failed };
}

// Removes what a failed try added, so nothing is half there, and keeps the reason for whoever opens the chat
async function takeBack(doc: any, reason: string) {
    // Only while the chat's own arrays still hold it: a last write that did go through leaves nothing to take back
    const now = await SessionModel.collection.findOne({ _id: doc._id }, { projection: { storage: 1, conversation: { $slice: 1 }, tasks: { $slice: 1 } } });
    if (!now) return;
    const holds = !!(now.conversation?.length || now.tasks?.length);
    if (now.storage !== 2) {
        if (holds) await Promise.all([ChatMessageModel.collection.deleteMany({ s: doc._id }), ChatTaskModel.collection.deleteMany({ s: doc._id })]);
        await SessionModel.collection.updateOne({ _id: doc._id }, { $set: { convertError: reason } });
    } else if (holds) {
        // An append that didn't switch: its numbers are given out again
        await ChatMessageModel.collection.deleteMany({ s: doc._id, seq: { $gt: num(doc.lastSeq) } });
        await ChatTaskModel.collection.deleteMany({ s: doc._id, n: { $gt: num(doc.lastTask) } });
    }
}

// Back to storage 1, for the version before. A chat too large for one document is refused and stays as it is
export async function chatsToV1(): Promise<{ restored: number; refused: { id: string; reason: string }[] }> {
    const ids = await SessionModel.collection.find({ storage: 2 }, { projection: { _id: 1 } }).toArray();
    let restored = 0;
    const refused: { id: string; reason: string }[] = [];
    for (const { _id } of ids) {
        try {
            const doc = (await SessionModel.collection.findOne({ _id }))!;
            if (doc.conversation?.length || doc.tasks?.length) throw new Error("it holds messages the older version added after the conversion");
            let size = mongoose.mongo.BSON.calculateObjectSize(doc);
            // Counted while reading, so a chat of millions is not loaded whole to find it doesn't fit
            const fit = (x: object) => {
                size += mongoose.mongo.BSON.calculateObjectSize(x) + 8;
                if (size > LIMIT - 1024) throw new Error("it no longer fits one 16 MB document");
            };
            const conversation: object[] = [];
            for await (const d of ChatMessageModel.collection.find({ s: _id }).sort({ seq: 1 })) {
                const m = { ...d.extra, ...asOld({ ...d, extra: undefined }) };
                fit(m);
                conversation.push(m);
            }
            const tasks: object[] = [];
            for await (const { _id: own, s, ...t } of ChatTaskModel.collection.find({ s: _id }).sort({ n: 1 })) {
                fit(t);
                tasks.push(t);
            }
            await SessionModel.collection.updateOne({ _id }, { $set: { conversation, tasks }, $unset: Object.fromEntries(ADDED.map((k) => [k, ""])) });
            const now = (await SessionModel.collection.findOne({ _id }))!;
            if (!isDeepStrictEqual(now.conversation, conversation) || !isDeepStrictEqual(now.tasks, tasks)) throw new Error("what was written back differs; the messages collection still has it");
            await ChatMessageModel.collection.deleteMany({ s: _id });
            await ChatTaskModel.collection.deleteMany({ s: _id });
            restored++;
        } catch (e) {
            refused.push({ id: String(_id), reason: e instanceof Error ? e.message : String(e) });
        }
    }
    return { restored, refused };
}
