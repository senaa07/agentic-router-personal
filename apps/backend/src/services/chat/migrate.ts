// Storage 1 kept a chat's messages and tasks inside its session document; storage 2 gives each its own.
// The old document is copied to sessions_v1 first, which is never deleted. Until one last update switches the chat over,
// the arrays stay the truth: a stop anywhere means the next start does the chat again from the beginning.
import { isDeepStrictEqual } from "node:util";
import mongoose from "mongoose";
import { ChatMessageModel, ChatTaskModel, MemoryModel, SessionModel, SummaryModel } from "db/client";
import { errorKind } from "../../lib/errors";

const BATCH = 1000;
const LIMIT = 16 * 1024 * 1024; // the largest document MongoDB takes
const ADDED = ["storage", "count", "lastSeq", "lastTask", "title", "totals", "updatedAt"];

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const v1 = () => mongoose.connection.collection("sessions_v1");
const inBatches = async (collection: typeof ChatMessageModel.collection, docs: object[]) => {
    for (let i = 0; i < docs.length; i += BATCH) await collection.insertMany(docs.slice(i, i + BATCH).map((d) => ({ ...d })));
};
const stored = async (s: unknown) => ({
    messages: (await ChatMessageModel.collection.find({ s: s as never }).sort({ seq: 1 }).toArray()).map((d) => ({ id: d.mid, role: d.role, payload: d.payload })),
    tasks: (await ChatTaskModel.collection.find({ s: s as never }).sort({ n: 1 }).toArray()).map(({ _id, s, ...t }) => t),
});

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
    for (const m of messages) {
        if (m.role === "user") asked = agentOf.get(m.id);
        else if (asked && typeof m.payload.usage?.costUsd === "number") last[asked] = m.payload.usage.costUsd;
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
            ...(context && { contextTokens: context.contextTokens, contextWindow: context.contextWindow }),
        },
        updatedAt: times.length ? new Date(Math.max(...times)) : doc._id.getTimestamp(),
        // A missing or damaged costTotals is replaced, not added to
        ...(Object.keys(costTotals).length && (doc.costTotals && typeof doc.costTotals === "object" ? Object.fromEntries(Object.entries(costTotals).map(([a, c]) => [`costTotals.${a}`, c])) : { costTotals })),
    };
}

async function convert(doc: any): Promise<void> {
    const conversation: any[] = doc.conversation ?? [];
    const tasks: any[] = doc.tasks ?? [];
    await v1().updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
    // Nothing in either: whatever the collections hold for this chat is its history
    if (!conversation.length && !tasks.length) {
        await SessionModel.collection.updateOne({ _id: doc._id, "conversation.0": { $exists: false }, "tasks.0": { $exists: false } }, { $set: { storage: 2 }, $unset: { conversation: "", tasks: "" } });
        return;
    }
    const taskOfMessage = new Map(tasks.map((t) => [t.messageId, t.n]));
    let n: number | undefined; // the task of the prompt before
    const messages = conversation.map((m, i) => {
        if (typeof m?.id !== "string" || (m.role !== "user" && m.role !== "assistant") || !m.payload) throw new Error(`message ${i + 1} is damaged`);
        if (m.role === "user") n = taskOfMessage.get(m.id);
        return { s: doc._id, seq: i + 1, mid: m.id, ...(n && { n }), role: m.role, payload: m.payload, at: new Date() };
    });
    if (tasks.some((t) => !Number.isInteger(t?.n))) throw new Error("a task is damaged");
    // What an earlier try left is made again from the arrays
    await ChatMessageModel.collection.deleteMany({ s: doc._id });
    await ChatTaskModel.collection.deleteMany({ s: doc._id });
    // A message is as old as its task; the ones before tasks, as the chat
    const started = new Map(tasks.map((t) => [t.n, new Date(t.startedAt)]));
    for (const m of messages) {
        const at = m.n ? started.get(m.n) : undefined;
        m.at = at && !Number.isNaN(at.getTime()) ? at : doc._id.getTimestamp();
    }
    await inBatches(ChatMessageModel.collection, messages);
    await inBatches(ChatTaskModel.collection as never, tasks.map((t) => ({ ...t, s: doc._id })));

    const back = await stored(doc._id);
    if (!isDeepStrictEqual(back.messages, conversation)) throw new Error("the copied messages differ from the chat's");
    if (!isDeepStrictEqual(back.tasks, [...tasks].sort((a, b) => a.n - b.n))) throw new Error("the copied tasks differ from the chat's");

    const unchanged = { _id: doc._id, ...(doc.conversation && { conversation }), ...(doc.tasks && { tasks }) };
    const r = await SessionModel.collection.updateOne(unchanged, { $set: { storage: 2, ...summary(doc, conversation, tasks) }, $unset: { conversation: "", tasks: "" } });
    if (!r.matchedCount) throw new Error("the chat changed while it was converted");
}

// At start. A chat that fails is left as it was and reported; the others go on
export async function migrateChats(): Promise<{ converted: number; failed: string[] }> {
    await Promise.all([ChatMessageModel, ChatTaskModel, SessionModel, MemoryModel, SummaryModel].map((m) => m.init()));
    const ids = await SessionModel.collection.find({ storage: { $ne: 2 } }, { projection: { _id: 1 } }).toArray();
    let converted = 0;
    const failed: string[] = [];
    for (const { _id } of ids) {
        try {
            const doc = await SessionModel.collection.findOne({ _id });
            if (!doc) continue;
            await convert(doc);
            converted++;
        } catch (e) {
            failed.push(String(_id));
            // Takes back a half-made copy, only while the chat still holds everything itself
            const still = await SessionModel.collection.findOne({ _id, storage: { $ne: 2 }, "conversation.0": { $exists: true } }, { projection: { _id: 1 } }).catch(() => null);
            if (still) await Promise.all([ChatMessageModel.collection.deleteMany({ s: _id }), ChatTaskModel.collection.deleteMany({ s: _id })]).catch((err) => console.error(`Couldn't remove the half-made copy: ${errorKind(err)}`));
            console.error(`Couldn't convert chat ${_id} to the new storage, it is left as it was: ${e instanceof Error && !("code" in e) ? e.message : errorKind(e)}`);
        }
    }
    return { converted, failed };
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
                const m = { id: d.mid, role: d.role, payload: d.payload };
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
