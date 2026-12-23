// What is on this computer: the installed models and the downloads (kept in memory: after a restart, downloading again resumes)
import { statfs } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { LocalModelsState, ModelDownload, OutgoingMessageType } from "commons/types";
import { copyName, installedModels, loaded, notRunning, ollama, removeCopies, removeOrphanCopies, sameModel, version } from "../../lib/ollama";
import { errorKind } from "../../lib/errors";
import { modelsInUse } from "../../lib/running";
import { getAdapter, listAgents } from "../../adapters/index";
import { getContextSize, setContextSize } from "../settings/settings";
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
        const inMemory = await loaded();
        state.installed = await Promise.all(
            (await installedModels()).map(async (m) => {
                // Loaded as itself or as one of the app's copies
                const held = inMemory.find((l) => sameModel(l.name, m.name) || l.name.startsWith(copyName(m.name, "")));
                return { ...m, context: (await getContextSize(m.name)) ?? null, loadedContext: held?.context_length, loadedBytes: held?.size ?? held?.size_vram };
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
    const state = await localState();
    send({ type: "local-models", payload: state });
    await announceModels(state, send);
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
    await removeCopies(model.name);
    await ollama("/api/delete", { method: "DELETE", body: { model: model.name } });
    await setContextSize(model.name, null);
}

export async function setModelContext(name: string, size: number | null): Promise<void> {
    await setContextSize((await installed(name)).name, size);
}
