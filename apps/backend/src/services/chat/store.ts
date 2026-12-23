// The only place that reads and writes the messages and tasks of a chat. One document each, ordered by a number per chat,
// so no read or write depends on how long the chat is.
import { deleteVectors } from "../memory/vectors";
import { ChatMessageModel as Messages, ChatTaskModel as Tasks, MemoryModel, SessionModel, SummaryModel } from "db/client";
import { PAGE_SIZE, type ChatMessage, type Message, type SearchHit, type Task } from "commons/types";

export type StoredTask = Task & { base: string }; // base: the snapshot before step 1, never sent to the browser
export const clientTasks = (tasks: StoredTask[]): Task[] => tasks.map(({ base, ...t }) => t);

const gone = () => new Error("Session not found. It may have been deleted.");
// While a chat's own arrays hold messages that aren't moved (a conversion, or taking over the older version's, that failed),
// nothing may be written: a new task would get a number whose logs may already have moved
const writable = (sessionId: string) => ({ _id: sessionId, "conversation.0": { $exists: false }, "tasks.0": { $exists: false }, $or: [{ storage: 2 }, { convertError: { $exists: false } }] });
// What whoever opens or writes to such a chat is told
export const unconverted = (reason?: string) => new Error(`This chat couldn't be converted to the new storage${reason ? `: ${reason}` : ""}. Its content is unchanged in the database; you can delete the chat.`);
const refused = async (sessionId: string) => {
    const doc = await SessionModel.findById(sessionId).select("storage convertError").lean();
    if (!doc) return gone();
    if (doc.storage !== 2) return unconverted(doc.convertError ?? undefined);
    return new Error("Messages the older version added to this chat aren't taken over yet. Restart AgenticRouter to finish; if this stays, the server log says why.");
};
const isDuplicate = (e: unknown) => (e as { code?: number })?.code === 11000;
const toMessage = (d: any): ChatMessage => ({ id: d.mid, role: d.role, payload: d.payload, seq: d.seq, ...(d.n && { n: d.n }), at: new Date(d.at).toISOString() });
const toTask = ({ _id, s, ...t }: any): StoredTask => t;

// Goes up with every saved message, so a page read while one was being saved is read again
const saved = new Map<string, number>();
export const savedCount = (sessionId: string) => saved.get(sessionId) ?? 0;

// Saving the same message twice changes nothing. A crash between the two writes leaves a gap in the numbers, which is harmless
export async function addMessage(sessionId: string, message: Message, n?: number): Promise<ChatMessage> {
    const known = await Messages.findOne({ s: sessionId, mid: message.id }).lean();
    if (known) return toMessage(known);
    const u = message.role === "assistant" ? message.payload.usage : undefined;
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    const counted = {
        count: 1,
        ...(u && {
            "totals.responses": 1,
            "totals.durationMs": num(u.durationMs),
            "totals.inputTokens": num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheCreationTokens),
            "totals.outputTokens": num(u.outputTokens),
            ...(typeof u.costUsd === "number" && { "totals.costUsd": num(u.costUsd) }),
        }),
    };
    // With whose context it is (the task's provider): shown only while the chat is on that one
    const context = u?.contextTokens != null && u.contextWindow && { "totals.contextTokens": u.contextTokens, "totals.contextWindow": u.contextWindow, "totals.contextAgent": n ? ((await Tasks.findOne({ s: sessionId, n }).select("agent").lean()) as Task | null)?.agent : undefined };
    const session = await SessionModel.findOneAndUpdate(
        writable(sessionId),
        {
            $inc: { lastSeq: 1, ...counted },
            $set: { updatedAt: new Date(), ...context },
        },
        { returnDocument: "after", projection: { lastSeq: 1, title: 1 } },
    ).lean();
    if (!session) throw await refused(sessionId);
    if (message.role === "user" && !session.title) await SessionModel.updateOne({ _id: sessionId, title: { $exists: false } }, { $set: { title: message.payload.message.replace(/\s+/g, " ").trim().slice(0, 120) } });
    const doc = { s: sessionId, seq: session.lastSeq, mid: message.id, ...(n && { n }), role: message.role, payload: message.payload, at: new Date() };
    try {
        await Messages.create(doc);
    } catch (e) {
        // Not saved, so not counted: trying again must not count it twice. The number stays unused
        await SessionModel.updateOne({ _id: sessionId }, { $inc: Object.fromEntries(Object.entries(counted).map(([k, v]) => [k, -v])) });
        if (!isDuplicate(e)) throw e;
    }
    saved.set(sessionId, savedCount(sessionId) + 1);
    return toMessage(doc);
}

export type Page = { messages: ChatMessage[]; hasOlder: boolean; hasNewer: boolean };

// The newest page, or the one before, after or around a message; always oldest first
export async function page(sessionId: string, at: { before?: number; after?: number; around?: number } = {}, limit = PAGE_SIZE): Promise<Page> {
    const read = (seq: object | undefined, dir: 1 | -1, count: number) => Messages.find({ s: sessionId, ...(seq && { seq }) }).sort({ seq: dir }).limit(count + 1).lean();
    if (at.around !== undefined) {
        const half = Math.floor(limit / 2);
        const [older, newer] = await Promise.all([read({ $lt: at.around }, -1, half), read({ $gte: at.around }, 1, limit - half)]);
        return { messages: [...older.slice(0, half).reverse(), ...newer.slice(0, limit - half)].map(toMessage), hasOlder: older.length > half, hasNewer: newer.length > limit - half };
    }
    if (at.after !== undefined) {
        const rows = await read({ $gt: at.after }, 1, limit);
        return { messages: rows.slice(0, limit).map(toMessage), hasOlder: true, hasNewer: rows.length > limit };
    }
    const rows = await read(at.before === undefined ? undefined : { $lt: at.before }, -1, limit);
    return { messages: rows.slice(0, limit).reverse().map(toMessage), hasOlder: rows.length > limit, hasNewer: at.before !== undefined };
}

export const messageById = async (sessionId: string, mid: string) => {
    const d = await Messages.findOne({ s: sessionId, mid }).lean();
    return d ? toMessage(d) : undefined;
};
// The answer to a prompt: the first assistant message after it
export async function replyTo(sessionId: string, mid: string): Promise<ChatMessage | undefined> {
    const asked = await Messages.findOne({ s: sessionId, mid }).select("seq").lean();
    const d = asked && (await Messages.findOne({ s: sessionId, seq: { $gt: asked.seq }, role: "assistant" }).sort({ seq: 1 }).lean());
    return d ? toMessage(d) : undefined;
}
// The messages of these tasks, oldest first
export const messagesOfTasks = async (sessionId: string, ns: number[]) => (await Messages.find({ s: sessionId, n: { $in: ns } }).sort({ seq: 1 }).lean()).map(toMessage);
// All messages in order, one at a time, for exports and copies
export async function* allMessages(sessionId: string): AsyncGenerator<ChatMessage> {
    for await (const d of Messages.find({ s: sessionId }).sort({ seq: 1 }).lean().cursor()) yield toMessage(d);
}

// --- Tasks ---

export async function tasksOf(sessionId: string, f: { ns?: number[]; from?: number; status?: Task["status"]; notAgent?: string; last?: number } = {}): Promise<StoredTask[]> {
    const q = {
        s: sessionId,
        ...(f.ns ? { n: { $in: f.ns } } : f.from !== undefined && { n: { $gte: f.from } }),
        ...(f.status && { status: f.status }),
        ...(f.notAgent && { agent: { $ne: f.notAgent } }),
    };
    if (f.last) return (await Tasks.find(q).sort({ n: -1 }).limit(f.last).lean()).reverse().map(toTask);
    return (await Tasks.find(q).sort({ n: 1 }).lean()).map(toTask);
}
export const taskOf = async (sessionId: string, n: number): Promise<StoredTask | undefined> => (await tasksOf(sessionId, { ns: [n] }))[0];

export async function addTask(sessionId: string, task: Omit<StoredTask, "n">): Promise<StoredTask> {
    const session = await SessionModel.findOneAndUpdate(writable(sessionId), { $inc: { lastTask: 1 }, $set: { updatedAt: new Date() } }, { returnDocument: "after", projection: { lastTask: 1 } }).lean();
    if (!session) throw await refused(sessionId);
    const full = { ...task, n: session.lastTask } as StoredTask;
    await Tasks.create({ s: sessionId, ...full });
    return full;
}
// null removes a field. False if the task is gone, or no longer has the status in `onlyIf`
export async function setTask(sessionId: string, n: number, fields: { [K in keyof StoredTask]?: StoredTask[K] | null }, onlyIf?: Task["status"]): Promise<boolean> {
    const $set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
    const $unset = Object.fromEntries(Object.entries(fields).filter(([, v]) => v === null).map(([k]) => [k, ""]));
    const r = await Tasks.updateOne({ s: sessionId, n, ...(onlyIf && { status: onlyIf }) }, { ...(Object.keys($set).length && { $set }), ...(Object.keys($unset).length && { $unset }) });
    return r.matchedCount > 0;
}
export const runningTasks = async (): Promise<(StoredTask & { sessionId: string })[]> => (await Tasks.find({ status: "running" }).lean()).map((d) => ({ ...toTask(d), sessionId: String(d.s) }));

// Which of these chats have an interrupted task, without reading their tasks
export const interruptedChats = async (sessionIds: string[]): Promise<string[]> => (sessionIds.length ? (await Tasks.distinct("s", { s: { $in: sessionIds }, status: "interrupted" })).map(String) : []);

// The latest interrupted task that no later task, not undone, continues
export async function continuableTask(sessionId: string): Promise<StoredTask | undefined> {
    for await (const d of Tasks.find({ s: sessionId, status: "interrupted" }).sort({ n: -1 }).lean().cursor()) {
        const t = toTask(d);
        if (!(await Tasks.exists({ s: sessionId, n: { $gt: t.n }, continues: t.n, status: { $ne: "undone" } }))) return t;
    }
}

// --- Copy, search and delete ---

// /fork: the messages only, in batches. The copy keeps numbers, ids and times, not task numbers: it has no tasks
export async function copyMessages(from: string, to: string): Promise<void> {
    let after = 0;
    for (;;) {
        const rows = await Messages.find({ s: from, seq: { $gt: after } }).sort({ seq: 1 }).limit(1000).lean();
        if (!rows.length) return;
        await Messages.collection.insertMany(rows.map(({ _id, n, s, ...m }) => ({ ...m, s: new Messages.base.Types.ObjectId(to) })));
        after = rows[rows.length - 1]!.seq;
    }
}

// Prompts that have every word; the newest chats' names are the caller's part
export async function searchPrompts(query: string, sessionIds?: string[], limit = 30): Promise<Omit<SearchHit, "workspaceId" | "label">[]> {
    const words = query.split(/\s+/).map((w) => `"${w.replace(/["\\]/g, "")}"`).filter((w) => w !== '""').join(" ");
    if (!words) return [];
    const rows = await Messages.find({ $text: { $search: words }, role: "user", ...(sessionIds && { s: { $in: sessionIds } }) }).sort({ at: -1 }).limit(limit).lean();
    return rows.map((d) => ({ sessionId: String(d.s), seq: d.seq, text: String((d.payload as { message?: unknown }).message ?? "").slice(0, 300), at: new Date(d.at).toISOString() }));
}

// In slices, so other chats' writes don't wait. Run it again after a crash: it goes on where it stopped
export async function deleteChat(sessionId: string): Promise<void> {
    for (;;) {
        const ids = await Messages.find({ s: sessionId }).select("_id").limit(5000).lean();
        if (!ids.length) break;
        await Messages.deleteMany({ _id: { $in: ids.map((d) => d._id) } });
    }
    await Tasks.deleteMany({ s: sessionId });
    const vectors = [...(await SummaryModel.find({ s: sessionId }).distinct("_id")), ...(await MemoryModel.find({ scope: "session", scopeId: sessionId }).distinct("_id"))];
    await deleteVectors({ ref: vectors });
    await SummaryModel.deleteMany({ s: sessionId });
    await MemoryModel.deleteMany({ scope: "session", scopeId: sessionId });
    // Deleted memories waiting to be told to this chat's providers
    await MemoryModel.updateMany({ status: "deleted" }, { $pull: { waiting: { $regex: `^${sessionId}:` } } });
    await MemoryModel.deleteMany({ status: "deleted", waiting: { $size: 0 } });
    saved.delete(sessionId);
}
