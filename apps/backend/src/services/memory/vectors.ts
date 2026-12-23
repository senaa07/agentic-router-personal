// Finding by meaning: one local embedding model, only if the user has installed it. Vectors are made in the background;
// a message only embeds its prompt, and words alone decide whenever that can't be done in time.
import { MemoryModel, SummaryModel, VectorModel } from "db/client";
import { errorKind } from "../../lib/errors";
import { installedModels, ollama, sameModel } from "../../lib/ollama";
import { modelsInUse } from "../../lib/running";

export const EMBED_MODEL = "qwen3-embedding:0.6b";
const SIZE = 512; // the first numbers of the model's output are a smaller vector of their own
const NUM_CTX = 2048;
const BATCH = 32;
const NEWEST = 5000; // of one project
const WAIT_MS = 1000; // what sending waits for the prompt's vector
const IDLE_MS = 2000;
const BUSY_MS = 30_000;
const QUERY = "Instruct: Given a request to a coding agent, retrieve notes about the project that help with it\nQuery: ";

// Asked at most once a minute, so a message doesn't try again and again
let checked: { at: number; there: boolean } | undefined;
export async function meaningModel(): Promise<string | null> {
    if (!checked || Date.now() - checked.at > 60_000) {
        const installed = await installedModels().catch(() => []);
        const there = installed.some((m) => sameModel(m.name, EMBED_MODEL));
        if (!there && checked?.there !== false) console.log(`Memory is found by words: ${EMBED_MODEL} isn't available.`);
        checked = { at: Date.now(), there };
    }
    return checked.there ? EMBED_MODEL : null;
}

async function embed(input: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const res = await ollama("/api/embed", { body: { model: EMBED_MODEL, input, keep_alive: "5m", options: { num_ctx: NUM_CTX } }, signal, timeout: 180_000 });
    const { embeddings } = (await res.json()) as { embeddings?: number[][] };
    if (embeddings?.length !== input.length) throw new Error("Ollama returned no embeddings.");
    return embeddings.map((e) => {
        const v = Float32Array.from(e.slice(0, SIZE));
        const length = Math.hypot(...v) || 1;
        return v.map((x) => x / length);
    });
}

// Per project (or "user", or a chat): what was stored, until it changes
const held = new Map<string, Map<string, Float32Array>>();
export const forgetVectors = () => held.clear();

async function load(w: string) {
    let found = held.get(w);
    if (!found) {
        if (held.size >= 12) held.clear(); // ponytail: a few projects of 10 MB each at most; a real LRU if more are open at once
        const docs = await VectorModel.find({ w, model: EMBED_MODEL }).select("ref v").lean<any[]>();
        // Lean gives a Binary; copied, as its bytes may not start on a multiple of four
        held.set(w, (found = new Map(docs.map((d) => [d.ref, new Float32Array(new Uint8Array(d.v.buffer).slice().buffer)]))));
    }
    return found;
}

// ref -> how close its vector is to the prompt's (cosine). Undefined: the prompt couldn't be embedded, words decide
export async function nearness(prompt: string, ws: string[]): Promise<Map<string, number> | undefined> {
    // Not aborted when the wait is over: the model finishes loading and is warm for the next message
    const request = meaningModel().then((model) => (model ? embed([QUERY + prompt]) : undefined)).catch((e) => void console.warn(`Couldn't embed the prompt: ${errorKind(e)}`));
    const asked = (await Promise.race([request, Bun.sleep(WAIT_MS)]))?.[0];
    if (!asked) return;
    const near = new Map<string, number>();
    for (const w of ws) {
        for (const [ref, v] of await load(w)) {
            let dot = 0;
            for (let i = 0; i < v.length; i++) dot += v[i]! * asked[i]!;
            near.set(ref, dot);
        }
    }
    return near;
}

// Brings the stored vectors of one project (or "user", or a chat) up to date with its entries and task summaries
export async function fillVectors(w: string, signal?: AbortSignal): Promise<void> {
    if (!(await meaningModel())) return;
    const entries = await MemoryModel.find({ scopeId: w, status: "active" }).sort({ updatedAt: -1 }).limit(NEWEST).select("key text").lean<any[]>();
    const summaries = /^[0-9a-f]{24}$/i.test(w) ? await SummaryModel.find({ w, level: 0 }).sort({ at: -1 }).limit(NEWEST).select("text asked").lean<any[]>() : [];
    const items = [
        ...entries.map((d) => ({ ref: String(d._id), text: d.text as string })),
        ...summaries.map((d) => ({ ref: String(d._id), text: d.asked ? `${d.asked}\n${d.text}` : (d.text as string) })),
    ].map((i) => ({ ...i, hash: Bun.hash(i.text).toString(16) }));
    const stored = new Map((await VectorModel.find({ w }).select("ref hash model").lean<any[]>()).map((d) => [d.ref, `${d.model} ${d.hash}`]));
    const stale = items.filter((i) => stored.get(i.ref) !== `${EMBED_MODEL} ${i.hash}`);
    const wanted = new Set(items.map((i) => i.ref));
    const gone = [...stored.keys()].filter((ref) => !wanted.has(ref));
    if (gone.length) await VectorModel.deleteMany({ ref: { $in: gone } });
    for (let i = 0; i < stale.length && !signal?.aborted && !modelsInUse.length; i += BATCH) {
        const batch = stale.slice(i, i + BATCH);
        const vectors = await embed(batch.map((b) => b.text), signal);
        await VectorModel.bulkWrite(batch.map((b, j) => ({ updateOne: { filter: { ref: b.ref }, update: { $set: { w, model: EMBED_MODEL, hash: b.hash, v: Buffer.from(vectors[j]!.buffer) } }, upsert: true } })));
        held.delete(w);
    }
    if (gone.length) held.delete(w);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
let tail: Promise<unknown> = Promise.resolve();
let pausedUntil = 0;
let current: AbortController | undefined;

// Soon, and one project at a time; later while a local model runs
export function vectorsLater(w: string, ms = IDLE_MS): void {
    clearTimeout(timers.get(w));
    const timer = setTimeout(() => {
        tail = tail.then(async () => {
            if (modelsInUse.length || Date.now() < pausedUntil) return vectorsLater(w, BUSY_MS);
            current = new AbortController();
            await fillVectors(w, current.signal).catch((e) => (current!.signal.aborted ? vectorsLater(w, BUSY_MS) : console.warn(`Couldn't index the memory: ${errorKind(e)}`)));
        });
    }, ms);
    timer.unref?.();
    timers.set(w, timer);
}

// A local model is about to run
export function pauseVectors(): void {
    pausedUntil = Date.now() + 10_000;
    current?.abort();
}

export async function deleteVectors(filter: { ref: unknown[] } | { w: string }): Promise<void> {
    await VectorModel.deleteMany("w" in filter ? { w: filter.w } : { ref: { $in: filter.ref.map(String) } });
    forgetVectors();
}
