// What the memory learned from a task that is undone: its summary says so, and what an agent stated there is kept but
// no longer sent. What the user stated stays. Redo brings it all back.
import { MemoryModel, SessionModel, SummaryModel } from "db/client";
import { exportMemory } from "./entries";
import { UNDONE } from "./writer";

const ofTasks = (sessionId: string, ns: number[]) => ({ "source.sessionId": sessionId, "source.n": { $in: ns } });
const marks = (sessionId: string, ns: number[]) => ns.map((n) => `${sessionId}:${n}`);

export async function onTasksUndone(sessionId: string, ns: number[]): Promise<void> {
    for await (const d of SummaryModel.find({ s: sessionId, level: 0, fromN: { $in: ns } }).lean<any>().cursor()) {
        if (!d.text.startsWith(UNDONE)) await SummaryModel.updateOne({ _id: d._id }, { text: UNDONE + d.text });
    }
    const gone = await MemoryModel.find({ ...ofTasks(sessionId, ns), saidBy: "agent", pinned: { $ne: true }, status: { $in: ["active", "unsure"] } }).lean<any[]>();
    for (const d of gone) await MemoryModel.updateOne({ _id: d._id }, { status: "undone", statusBefore: d.status });
    // What those tasks replaced or removed holds again
    const back = await MemoryModel.find({ status: "replaced", replacedBy: { $in: [...gone.map((d) => String(d._id)), ...marks(sessionId, ns)] } }).lean<any[]>();
    for (const d of back) {
        if (d.key && (await MemoryModel.exists({ scopeId: d.scopeId, key: d.key, status: "active" }))) continue;
        await MemoryModel.updateOne({ _id: d._id }, { status: "active" });
    }
    await refresh(sessionId);
}

export async function onTasksRestored(sessionId: string, ns: number[]): Promise<void> {
    for await (const d of SummaryModel.find({ s: sessionId, level: 0, fromN: { $in: ns } }).lean<any>().cursor()) {
        if (d.text.startsWith(UNDONE)) await SummaryModel.updateOne({ _id: d._id }, { text: d.text.slice(UNDONE.length) });
    }
    const gone = await MemoryModel.find({ ...ofTasks(sessionId, ns), status: "undone" }).lean<any[]>();
    // The ones that came back go again first: only one may be active for a key
    await MemoryModel.updateMany({ status: "active", replacedBy: { $in: [...gone.map((d) => String(d._id)), ...marks(sessionId, ns)] } }, { status: "replaced" });
    for (const d of gone) {
        const taken = d.key && d.statusBefore !== "unsure" && (await MemoryModel.exists({ scopeId: d.scopeId, key: d.key, status: "active" }));
        // Something newer holds the key meanwhile
        await MemoryModel.updateOne({ _id: d._id }, { status: taken ? "replaced" : (d.statusBefore ?? "active") });
    }
    await refresh(sessionId);
}

async function refresh(sessionId: string) {
    const session = await SessionModel.findById(sessionId).select("workspace").lean<any>();
    if (session) await exportMemory(String(session.workspace));
}
