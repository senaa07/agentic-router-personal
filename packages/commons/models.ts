import z from "zod";

// Open models: found on Hugging Face, downloaded and run by Ollama on this computer.
// Sizes are bytes; everything from Hugging Face is untrusted text.

const repo = z.string().max(200).regex(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/, "Not a Hugging Face model name");
// An Ollama model name, e.g. "qwen3.5:9b" or "hf.co/unsloth/Qwen3-4B-GGUF:Q4_K_M"
const localName = z.string().min(1).max(300).regex(/^[\w][\w./:-]*$/, "Not a model name");

export const MODEL_SORTS = ["trending", "downloads", "likes", "recent"] as const;
export type ModelSort = (typeof MODEL_SORTS)[number];
export const CONTEXT_SIZES = [8192, 16384, 32768, 65536, 131072, 262144] as const;

export const ListLocalModelsSchema = z.object({});
export const SearchModelsSchema = z.object({
    query: z.string().trim().max(100).default(""),
    sort: z.enum(MODEL_SORTS).default("trending"),
    cursor: z.string().max(2000).optional(),
});
export const ModelDetailsSchema = z.object({ repo });
export const DownloadModelSchema = z.object({ repo, tag: z.string().max(100).regex(/^[\w.-]+$/, "Not a version name") });
export const LocalModelSchema = z.object({ name: localName }); // cancel-download, delete-model, eject-model
// How long a model stays in memory after its last use, in minutes; -1: until it is ejected
export const KEEP_ALIVE = [5, 30, 120, -1] as const;
export const DEFAULT_KEEP_ALIVE = 30;
const loadSettings = z.object({
    context: z.union(CONTEXT_SIZES.map((n) => z.literal(n))).nullable(), // null: Ollama's own size
    keepAlive: z.union(KEEP_ALIVE.map((n) => z.literal(n))),
});
export type LoadSettings = z.infer<typeof loadSettings>;
export const SetModelSettingsSchema = z.object({ name: localName, settings: loadSettings });
export const LoadModelSchema = z.object({ name: localName, settings: loadSettings.optional() }); // settings: saved first, then used

export type ModelsIncoming =
    | { type: "list-local-models"; payload: z.infer<typeof ListLocalModelsSchema> }
    | { type: "search-models"; payload: z.input<typeof SearchModelsSchema> }
    | { type: "model-details"; payload: z.infer<typeof ModelDetailsSchema> }
    | { type: "download-model"; payload: z.infer<typeof DownloadModelSchema> } // also resumes a stopped one: Ollama keeps the finished parts
    | { type: "cancel-download"; payload: z.infer<typeof LocalModelSchema> } // running: stops it; stopped or failed: removes it from the list
    | { type: "delete-model"; payload: z.infer<typeof LocalModelSchema> }
    | { type: "set-model-settings"; payload: z.infer<typeof SetModelSettingsSchema> }
    | { type: "load-model"; payload: z.infer<typeof LoadModelSchema> } // answered once it is in memory; "local-models" with loading: true goes out first
    | { type: "eject-model"; payload: z.infer<typeof LocalModelSchema> }; // out of memory, not off the disk; refused while a run uses it

// How a file fits this computer's memory. An estimate from its size, never a promise
export type ModelFit = "good" | "tight" | "too-big";
export type ModelCapability = "tools" | "vision" | "thinking" | "embedding";

export type HubModel = {
    repo: string; // "unsloth/Qwen3-4B-GGUF"
    author: string;
    name: string;
    downloads: number; // last 30 days
    likes: number;
    updatedAt?: string; // ISO
    params?: number; // number of weights, when the repository says so
    architecture?: string;
    contextLength?: number;
    license?: string;
    gated: boolean; // needs approval on huggingface.co: can't be downloaded from here
    capabilities: ModelCapability[]; // as far as the tags or the template tell
};
export type HubFile = {
    tag: string; // what download-model takes, e.g. "Q4_K_M"
    file: string;
    size: number;
    bits?: number; // about how many bits per weight
    fit: ModelFit;
    recommended: boolean; // at most one
    name: string; // the name it gets in Ollama
    installed: boolean;
    unsupported?: string; // e.g. split into several files
};
export type HubModelDetails = HubModel & { files: HubFile[]; readme?: string; url: string; baseModel?: string; languages?: string[] };

export type InstalledModel = {
    name: string;
    size: number;
    params?: string; // "9.7B"
    quantization?: string;
    format?: string; // "gguf", "safetensors"
    family?: string;
    maxContext?: number; // what the model was made for
    settings: LoadSettings; // chosen in the app, else the defaults
    loading?: boolean; // on its way into memory
    loadedContext?: number; // while it is in memory
    loadedBytes?: number;
    unloadsAt?: string; // ISO; absent: stays until it is ejected
    inUse?: boolean; // a run uses it now
    bytesPerToken?: number; // memory one token of context takes, when the model's shape says so: an estimate
    capabilities: ModelCapability[];
    chat: boolean; // false: embedding only, not offered in the chat
    repo?: string; // when it came from Hugging Face
    modifiedAt?: string;
};
export type ModelDownload = {
    name: string;
    repo: string;
    tag: string;
    status: "running" | "stopped" | "failed";
    total?: number;
    done: number;
    speed?: number; // bytes per second
    phase?: string; // "Downloading", "Checking", ...
    error?: string;
};
export type LocalModelsState = {
    ollama: { running: boolean; version?: string; problem?: string }; // problem: what the user can do about it
    installed: InstalledModel[];
    downloads: ModelDownload[];
    memory: number; // this computer's RAM
    freeDisk?: number; // where Ollama keeps its models
};

export type ModelsOutgoing =
    | { type: "local-models"; payload: LocalModelsState } // to every tab after any change
    | { type: "model-download"; payload: ModelDownload } // progress of one, at most twice a second
    | { type: "model-search"; payload: { models: HubModel[]; next?: string } }
    | { type: "model-details"; payload: HubModelDetails };
