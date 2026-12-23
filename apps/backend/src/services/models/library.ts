// What is on this computer: the installed models and the downloads (kept in memory: after a restart, downloading again resumes)
import { statfs } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { LoadSettings, LocalModelsState, ModelDownload, OutgoingMessageType } from "commons/types";
import { inMemory, installedModels, keep, loaded, notRunning, ollama, removeCopies, removeOrphanCopies, sameModel, version } from "../../lib/ollama";
import { errorKind } from "../../lib/errors";
import { modelsInUse } from "../../lib/running";
import { getAdapter, listAgents } from "../../adapters/index";
import { forgetPrepared, loadModel } from "../../adapters/local";
import { getModelSettings, setModelSettings } from "../settings/settings";
import { downloadSize } from "./hub";

type Send = (m: OutgoingMessageType) => void;

const SPARE = 2 * 10 ** 9;
const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;

// Free space where Ollama keeps its models; the folder may not exist yet
async function freeDisk(): Promise<number | undefined> {
    for (let dir = process.env.OLLAMA_MODELS || join(homedir(), ".ollama", "models"); ; dir = dirname(dir)) {
        try {
            const s = await statfs(dir);
            return s.bavail * s.bsize;
        } catch (e) {
            if ((e as { code?: string }).code !== "ENOENT" || dir === dirname(dir)) {
                console.error(`Couldn't read the free disk space: ${errorKind(e)}`);
                return undefined;
            }
        }
    }
}

const downloads = new Map<string, ModelDownload & { stop: AbortController }>();
const plain = ({ stop: _, ...d }: ModelDownload & { stop: AbortController }): ModelDownload => d;

export async function localState(): Promise<LocalModelsState> {
    const state: LocalModelsState = { ollama: { running: false }, installed: [], downloads: [], memory: totalmem(), freeDisk: await freeDisk() };
    try {
        const running = { running: true, version: await version() };
        const list = await loaded();
        state.installed = await Promise.all(
            (await installedModels()).map(async (m) => {
                const held = inMemory(list, m.name)[0]; // loaded as itself or as one of the app's copies
                const ends = Date.parse(held?.expires_at ?? "");
                return {
                    ...m,
                    settings: await getModelSettings(m.name),
                    loading: [...loads.values()].some((l) => l.name === m.name) || undefined,
                    inUse: modelsInUse.some((n) => sameModel(n, m.name)) || undefined,
                    loadedContext: held?.context_length,
                    loadedBytes: held?.size ?? held?.size_vram,
                    // "Until ejected" comes as a date centuries away
                    unloadsAt: ends < Date.now() + 365 * 86_400_000 ? held!.expires_at : undefined,
                };
            }),
        );
        state.ollama = running;
        // Only here, where the whole list was just read
        await removeOrphanCopies(modelsInUse).catch((e) => console.error(`Couldn't remove old copies: ${errorKind(e)}`));
    } catch (e) {
        state.ollama = { running: false, problem: e instanceof Error ? e.message : notRunning() };
    }
    state.downloads = [...downloads.values()].map(plain);
    return state;
}

// Sends the state as it is now. One after another: a slow earlier read must not arrive after a newer one
let sending: Promise<unknown> = Promise.resolve();
export function sendState(send: Send): Promise<LocalModelsState> {
    const next = sending.then(async () => {
        const state = await localState();
        send({ type: "local-models", payload: state });
        return state;
    });
    sending = next.catch(() => {}); // the caller has the error
    return next;
}

// The chat's model list and provider list, sent again when what they are made of changed
let told: string | undefined;
export async function announceModels(state: LocalModelsState, send: Send): Promise<void> {
    const now = JSON.stringify([state.ollama.running, state.installed.map((m) => [m.name, m.chat, m.capabilities])]);
    if (now === told) return;
    send({ type: "agents", payload: { agents: await listAgents() } });
    const models = state.ollama.running ? await getAdapter("local").listModels() : [];
    send({ type: "models", payload: { agent: "local", models } });
    told = now; // only once it got through
}

// After something happened on its own (a download ended): everything to every tab
async function publish(send: Send) {
    await announceModels(await sendState(send), send);
}

// Returns once the download has started (or is refused); it goes on by itself
export async function startDownload(repo: string, tag: string, send: Send): Promise<void> {
    const name = `hf.co/${repo}:${tag}`;
    const before = downloads.get(name);
    if (before?.status === "running") throw new Error("This model is already being downloaded.");
    const stop = new AbortController();
    const d = { name, repo, tag, status: "running" as const, done: before?.done ?? 0, total: before?.total, phase: "Starting", stop };
    downloads.set(name, d); // claimed before the first await, so it can't start twice
    let size: number;
    try {
        await version();
        size = await downloadSize(repo, tag);
        const free = await freeDisk();
        const needed = Math.max(0, size - d.done);
        // What the other running downloads have still to write is spoken for. No await from here to d.total below
        const others = [...downloads.values()].filter((o) => o !== d && o.status === "running").reduce((n, o) => n + Math.max(0, (o.total ?? 0) - o.done), 0);
        if (free !== undefined && needed + others + SPARE > free) {
            throw new Error(`Not enough disk space: this download needs ${gb(needed)} plus ${gb(SPARE)} to spare${others ? `, other downloads still need ${gb(others)}` : ""}, and ${gb(free)} is free.`);
        }
        d.total = size;
    } catch (e) {
        if (downloads.get(name) === d) before ? downloads.set(name, before) : downloads.delete(name);
        throw e;
    }
    if (stop.signal.aborted) return; // stopped while it was being checked
    void pull(d, size, send).catch((e) => console.error(`Couldn't report a download: ${errorKind(e)}`));
}

async function pull(d: ModelDownload & { stop: AbortController }, size: number, send: Send) {
    // Ollama reports one layer at a time: the total is the sum over all of them
    const layers = new Map<string, { total: number; done: number }>();
    let last: { at: number; done: number } | undefined;
    let finished = false;
    const read = (line: string) => {
        if (!line.trim()) return;
        const e = JSON.parse(line) as { status?: string; digest?: string; total?: number; completed?: number; error?: string };
        if (e.error) throw new Error(e.error.slice(0, 300));
        finished ||= e.status === "success";
        if (e.status) d.phase = e.digest ? "Downloading" : /^verifying/.test(e.status) ? "Checking" : /manifest/.test(e.status) && !layers.size ? "Starting" : "Finishing";
        if (e.digest && e.total) {
            layers.set(e.digest, { total: e.total, done: e.completed ?? layers.get(e.digest)?.done ?? 0 });
            const all = [...layers.values()];
            d.done = all.reduce((n, l) => n + l.done, 0);
            d.total = Math.max(size, all.reduce((n, l) => n + l.total, 0));
        }
        const now = Date.now();
        if (last && now - last.at < 500) return;
        // Speed since the last report; what was there from before doesn't count
        if (last) d.speed = Math.max(0, Math.round(((d.done - last.done) * 1000) / (now - last.at)));
        if (layers.size) last = { at: now, done: d.done };
        if (!d.stop.signal.aborted) send({ type: "model-download", payload: plain(d) });
    };
    try {
        const res = await ollama("/api/pull", { body: { model: d.name }, signal: d.stop.signal, timeout: null });
        const decoder = new TextDecoder();
        let rest = "";
        for await (const chunk of res.body!) {
            const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
            rest = lines.pop()!;
            lines.forEach(read);
        }
        read(rest);
        if (!finished) throw new Error("The download was cut off. Download it again to go on where it stopped.");
    } catch (e) {
        if (d.stop.signal.aborted) return; // cancelDownload has said so
        console.error(`A model download failed: ${errorKind(e)}`);
        d.status = "failed";
        d.speed = undefined;
        d.error = e instanceof Error ? e.message : String(e);
        return publish(send);
    }
    if (downloads.get(d.name) === d) downloads.delete(d.name);
    // Copies with another context size would still hold the weights from before
    await removeCopies(d.name).catch((e) => console.error(`Couldn't remove old copies: ${errorKind(e)}`));
    await publish(send);
}

// Running: stops it. Stopped or failed: takes it off the list
export function cancelDownload(name: string): void {
    const d = downloads.get(name);
    if (!d) return;
    if (d.status !== "running") return void downloads.delete(name);
    d.status = "stopped";
    d.speed = undefined;
    d.phase = undefined;
    d.stop.abort();
}

async function installed(name: string) {
    const model = (await installedModels()).find((m) => sameModel(m.name, name));
    if (!model) throw new Error("This model isn't installed any more.");
    return model;
}

export async function deleteModel(name: string): Promise<void> {
    const model = await installed(name);
    if (modelsInUse.some((n) => sameModel(n, model.name))) throw new Error("An agent is working with this model. Stop it first.");
    await ejectModel(model.name); // Ollama keeps a deleted model in memory, and nothing could take it out afterwards
    await removeCopies(model.name);
    await ollama("/api/delete", { method: "DELETE", body: { model: model.name } });
    await setModelSettings(model.name, null);
}

// Loads nothing
export async function saveSettings(name: string, settings: LoadSettings): Promise<void> {
    await setModelSettings((await installed(name)).name, settings);
}

// Loads asked for by hand, by model and settings: asking twice shares one
const loads = new Map<string, { name: string; stop: AbortController; done: Promise<void> }>();

export async function startLoad(name: string, settings: LoadSettings | undefined, send: Send): Promise<void> {
    const model = await installed(name);
    if (!model.chat) throw new Error(`${model.name} only makes embeddings, so there is nothing to load it for.`);
    // Other settings would make Ollama load it again under the agent's hands
    if (modelsInUse.some((n) => sameModel(n, model.name))) throw new Error("An agent is working with this model. Load it again when the task is done.");
    if (settings) await setModelSettings(model.name, settings);
    const key = JSON.stringify([model.name, await getModelSettings(model.name)]);
    let load = loads.get(key);
    if (!load) {
        const stop = new AbortController();
        // Waits for the "loading" state to go out before the load can end
        const done = (async () => {
            await sendState(send);
            try {
                await loadModel(model, stop.signal);
            } catch (e) {
                throw stop.signal.aborted ? new Error(`Loading ${model.name} was cancelled.`) : e;
            }
        })().finally(async () => {
            loads.delete(key);
            await sendState(send);
        });
        loads.set(key, (load = { name: model.name, stop, done }));
    }
    await load.done;
}

function cancelLoads(name: string) {
    for (const l of loads.values()) if (l.name === name) l.stop.abort();
}

// Out of memory, not off the disk. A load still on its way is cancelled
export async function ejectModel(name: string): Promise<void> {
    const model = await installed(name);
    if (modelsInUse.some((n) => sameModel(n, model.name))) throw new Error("An agent is working with this model. Stop it first, then eject it.");
    cancelLoads(model.name);
    forgetPrepared();
    const held = async () => inMemory(await loaded(), model.name);
    for (const m of await held()) await keep(m.name, 0);
    // Ollama unloads just after answering: waited for, so the state sent next is true
    for (let i = 0; i < 20 && (await held()).length; i++) await Bun.sleep(100);
}
