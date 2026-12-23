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
export const loaded = async () => (await json<{ models?: { name: string; context_length?: number; size_vram?: number; size?: number }[] }>("/api/ps")).models ?? [];

// The app's own copies of a model with another context size (they share its weights). Never listed as models
const COPIES = "agenticrouter/";
// Ollama allows 80 characters; the hash keeps two long or similar names apart
export const copyName = (model: string, size: number | "") =>
    `${COPIES}${model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(-60).replace(/^[^a-z0-9]+/, "")}-${Bun.hash(model).toString(16).slice(0, 8)}:${size}`;

// What /api/show said, by digest: it never changes for the same content
const shown = new Map<string, Show>();

export async function installedModels(): Promise<InstalledModel[]> {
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

// Loads the model into memory and says how much context it got. Loading can take minutes
export async function loadedContext(model: string, signal: AbortSignal): Promise<number> {
    await (await ollama("/api/generate", { body: { model }, signal, timeout: 300_000 })).text();
    const size = (await loaded()).find((m) => sameModel(m.name, model))?.context_length;
    if (!size) throw new Error("Ollama didn't say how much context the model has. Update Ollama, or choose a context size in Settings > Local models.");
    return size;
}
