// The Ollama server on this computer, which runs the local models
import type { InstalledModel, ModelCapability } from "commons/types";

// OLLAMA_HOST as Ollama reads it: the scheme and port may be left out, and 0.0.0.0 is where it listens, not where to call
export function ollamaUrl(host = process.env.OLLAMA_HOST?.trim()): string {
    if (!host) return "http://127.0.0.1:11434";
    const scheme = /^https?:\/\//.exec(host)?.[0] ?? "";
    const url = new URL(scheme ? host : `http://${host.startsWith(":") ? "127.0.0.1" : ""}${host}`);
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
    if (!scheme && !/:\d+\/?$/.test(host)) url.port = "11434";
    return url.origin;
}

export const notRunning = () =>
    Bun.which("ollama") || process.env.OLLAMA_HOST
        ? `Ollama isn't answering at ${ollamaUrl()}. Start the Ollama app (or run \`ollama serve\`) and try again.`
        : "Ollama isn't running. Install it from ollama.com/download, start it and try again.";

// timeout: ms; null: none (a download, which the signal stops)
export async function ollama(path: string, a: { method?: string; body?: object; signal?: AbortSignal; timeout?: number | null } = {}): Promise<Response> {
    const timeout = a.timeout === null ? undefined : AbortSignal.timeout(a.timeout ?? 10_000);
    const signal = a.signal && timeout ? AbortSignal.any([a.signal, timeout]) : (a.signal ?? timeout);
    let res: Response;
    try {
        res = await fetch(ollamaUrl() + path, {
            method: a.method ?? (a.body ? "POST" : "GET"),
            body: a.body && JSON.stringify(a.body),
            signal,
            // Bun's own limit of 5 minutes would end a long download
            ...(a.timeout === null && { timeout: false }),
        });
    } catch (e) {
        if (a.signal?.aborted) throw e;
        if (timeout?.aborted) throw new Error("Ollama took too long to answer.");
        throw new Error(notRunning());
    }
    if (res.ok) return res;
    const text = await res.text();
    let said = text;
    try {
        said = JSON.parse(text).error ?? text;
    } catch {} // not JSON: the text is the message
    throw new Error(`Ollama: ${String(said).slice(0, 300) || `HTTP ${res.status}`}`);
}

const json = async <T>(path: string, a?: Parameters<typeof ollama>[1]) => (await (await ollama(path, a)).json()) as T;

export const version = async () => (await json<{ version: string }>("/api/version", { timeout: 2000 })).version;

type Tag = { name: string; size: number; digest: string; modified_at?: string; details?: { format?: string; family?: string; parameter_size?: string; quantization_level?: string } };
type Show = { capabilities?: string[]; model_info?: Record<string, unknown> };

const tags = async () => (await json<{ models?: Tag[] }>("/api/tags")).models ?? [];
type Loaded = { name: string; context_length?: number; size_vram?: number; size?: number; expires_at?: string };
export const loaded = async () => (await json<{ models?: Loaded[] }>("/api/ps")).models ?? [];

// The app's own copies of a model with another context size (they share its weights). Never listed as models
const COPIES = "agenticrouter/";
// Ollama allows 80 characters; the hash keeps two long or similar names apart
export const copyName = (model: string, size: number | "") =>
    `${COPIES}${model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(-60).replace(/^[^a-z0-9]+/, "")}-${Bun.hash(model).toString(16).slice(0, 8)}:${size}`;

// What is read from Ollama's lists; the app's own state is added by services/models
export type Installed = Omit<InstalledModel, "settings">;

// What /api/show said, by digest: it never changes for the same content
const shown = new Map<string, Show>();

// The memory one token of context takes (f16 keys and values for every layer). Sliding windows and state-space
// layers keep less than that, so for them there is no number rather than a wrong one
function bytesPerToken(info: Record<string, unknown>): number | undefined {
    const arch = String(info["general.architecture"]);
    if (/gemma[23]|gpt-?oss|cohere2|mamba|jamba|rwkv|lfm2|plamo|falcon_?h|nemotron_h|granitehybrid|qwen3next|qwen35/i.test(arch)) return undefined;
    if (Object.keys(info).some((k) => /sliding_window|\.ssm\./.test(k))) return undefined;
    const num = (key: string) => (typeof info[`${arch}.${key}`] === "number" ? (info[`${arch}.${key}`] as number) : undefined);
    const layers = num("block_count");
    const heads = num("attention.head_count");
    const kvHeads = info[`${arch}.attention.head_count_kv`] ?? heads; // one number, or one per layer
    const perHead = heads && num("embedding_length") ? num("embedding_length")! / heads : undefined;
    const width = (num("attention.key_length") ?? perHead ?? NaN) + (num("attention.value_length") ?? perHead ?? NaN);
    const allHeads = Array.isArray(kvHeads) ? (kvHeads.length === layers ? kvHeads.reduce((n, h) => n + Number(h), 0) : NaN) : Number(kvHeads) * (layers ?? NaN);
    const bytes = allHeads * width * 2;
    return bytes > 0 ? Math.round(bytes) : undefined;
}

// What /api/ps says of this model, loaded as itself or as one of the app's copies
export const inMemory = (list: Loaded[], model: string) => list.filter((l) => sameModel(l.name, model) || l.name.startsWith(copyName(model, "")));

export async function installedModels(): Promise<Installed[]> {
    const list = (await tags()).filter((t) => !t.name.startsWith(COPIES));
    return Promise.all(
        list.map(async (t) => {
            let show = shown.get(t.digest);
            if (!show) shown.set(t.digest, (show = await json<Show>("/api/show", { body: { model: t.name } })));
            const said = show.capabilities ?? [];
            const maxContext = Object.entries(show.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1];
            const repo = /^(?:hf\.co|huggingface\.co)\/([^:]+):/.exec(t.name)?.[1];
            return {
                name: t.name,
                size: t.size,
                params: t.details?.parameter_size || undefined,
                quantization: t.details?.quantization_level || undefined,
                format: t.details?.format || undefined,
                family: t.details?.family || undefined,
                maxContext: typeof maxContext === "number" ? maxContext : undefined,
                capabilities: said.filter((c): c is ModelCapability => ["tools", "vision", "thinking", "embedding"].includes(c)),
                chat: said.includes("completion") || !said.includes("embedding"),
                repo,
                bytesPerToken: bytesPerToken(show.model_info ?? {}),
                modifiedAt: t.modified_at,
            };
        }),
    );
}

// Ollama adds ":latest" to a name without a tag
export const sameModel = (a: string, b: string) => {
    const full = (n: string) => (n.slice(n.lastIndexOf("/") + 1).includes(":") ? n : `${n}:latest`).toLowerCase();
    return full(a) === full(b);
};

// The name to run `model` with `size` tokens of context: a copy, made the first time it is needed
export async function contextCopy(model: string, size: number, signal?: AbortSignal): Promise<string> {
    const name = copyName(model, size);
    if (!(await tags()).some((t) => sameModel(t.name, name))) {
        await ollama("/api/create", { body: { model: name, from: model, parameters: { num_ctx: size }, stream: false }, signal, timeout: 120_000 });
    }
    return name;
}

export async function removeCopies(model: string): Promise<void> {
    const prefix = copyName(model, "");
    for (const t of await tags()) if (t.name.startsWith(prefix)) await ollama("/api/delete", { method: "DELETE", body: { model: t.name } });
}

// Copies of models that are gone still hold their gigabytes. Only names the app makes itself (see copyName) are ever deleted
export async function removeOrphanCopies(inUse: string[]): Promise<void> {
    const names = (await tags()).map((t) => t.name);
    const kept = [...names.filter((n) => !n.startsWith(COPIES)), ...inUse].map((n) => copyName(n, ""));
    for (const name of names) {
        if (name.startsWith(COPIES) && /-[0-9a-f]{1,8}:\d+$/.test(name) && !kept.some((k) => name.startsWith(k))) await ollama("/api/delete", { method: "DELETE", body: { model: name } });
    }
}

// -1: until it is ejected. 0: take it out of memory now (that never loads it)
export const keep = (model: string, minutes: number, signal?: AbortSignal) =>
    ollama("/api/generate", { body: { model, keep_alive: minutes > 0 ? `${minutes}m` : minutes }, signal, timeout: minutes ? 300_000 : 10_000 }).then((r) => r.text());

// Loads the model into memory, to stay that long after its last use, and says how much context it got. Loading can take minutes
export async function load(model: string, runAs: string, minutes: number, signal: AbortSignal): Promise<number | undefined> {
    await keep(runAs, minutes, signal);
    const list = await loaded();
    // A copy shares its model's runner, which keeps the name it was first loaded by
    return (list.find((l) => sameModel(l.name, runAs)) ?? inMemory(list, model)[0])?.context_length;
}
