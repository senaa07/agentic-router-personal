import { CONTEXT_SIZES, type AgentId, type HubModel, type InstalledModel, type LocalModelsState, type ModelDownload, type ModelFit, type OutgoingMessageType } from "commons/types";

// Local models: the parts that can go wrong, as pure functions

// Errors of requests with this start are shown next to the control, not as a toast
let counter = 0;
export const newRequestId = () => `lm${Date.now().toString(36)}-${++counter}`;

// Progress of one download, merged into the list by name
export function mergeDownload(s: LocalModelsState, d: ModelDownload): LocalModelsState {
    const known = s.downloads.some((x) => x.name === d.name);
    return { ...s, downloads: known ? s.downloads.map((x) => (x.name === d.name ? d : x)) : [...s.downloads, d] };
}

// What to tell the user after a change: a running download that failed, or left the list and is now installed
export function downloadReports(prev: LocalModelsState | null, next: LocalModelsState): { name: string; ok: boolean; text: string }[] {
    return (prev?.downloads ?? []).flatMap<{ name: string; ok: boolean; text: string }>((old) => {
        if (old.status !== "running") return [];
        const now = next.downloads.find((d) => d.name === old.name);
        if (now?.status === "failed") return [{ name: old.name, ok: false, text: `Download of ${old.name} failed${now.error ? `: ${now.error}` : "."}` }];
        if (!now && next.installed.some((m) => m.name === old.name)) return [{ name: old.name, ok: true, text: `${old.name} is downloaded.` }];
        return [];
    });
}

export function timeLeft({ total, done, speed }: Pick<ModelDownload, "total" | "done" | "speed">): string {
    if (!total || !speed || done >= total) return "";
    const s = Math.ceil((total - done) / speed);
    if (s < 60) return `${s} s left`;
    const min = Math.ceil(s / 60);
    return min < 60 ? `${min} min left` : `${Math.floor(min / 60)} h ${min % 60} min left`;
}

export const percent = ({ total, done }: Pick<ModelDownload, "total" | "done">) => (total ? Math.min(100, Math.floor((done / total) * 100)) : 0);

// Decimal units, as the disk is counted
export function fmtBytes(n: number): string {
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
    if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
    return `${Math.round(n / 1e3)} KB`;
}

// The context sizes a model can be given; with tools, only those an agent can work in
export const sizesFor = (max?: number, tools?: boolean): number[] => CONTEXT_SIZES.filter((n) => (!max || n <= max) && (!tools || n >= 16_384));
export const fmtContext = (n: number) => (n % 1024 ? n.toLocaleString() : `${n / 1024}k`);

// Whether a model this big in memory fits: the limits hub.ts uses for a file
export function fitOf(need: number, memory: number): ModelFit {
    if (need <= memory * (memory > 36 * 2 ** 30 ? 3 / 4 : 2 / 3)) return "good";
    return need <= memory * 0.85 ? "tight" : "too-big";
}

// Memory a model takes: its weights, plus the context when its cost per token is known
export function estimate(m: Pick<InstalledModel, "size" | "bytesPerToken">, context: number | null, memory: number) {
    const whole = !!(context && m.bytesPerToken);
    const bytes = m.size + (whole ? context * m.bytesPerToken! : 0);
    return { bytes, whole, fit: fitOf(bytes, memory) };
}

// A search result has no file sizes, so this guesses from its weights at about 4.9 bits. Unknown: kept
export function couldFit(params: number | undefined, memory: number): boolean {
    return !params || !memory || fitOf(((params * 4.9) / 8) * 1.1 + 1.5 * 2 ** 30, memory) !== "too-big";
}

export const publisher = (m: Pick<InstalledModel, "repo">) => m.repo?.split("/")[0] ?? "Ollama";
export const inMemory = (m?: InstalledModel) => !!m && (m.loadedBytes != null || m.loadedContext != null);

export type Column = "family" | "params" | "name" | "quantization" | "size" | "modifiedAt";
// "9.7B" and "137M" as numbers
const weights = (p = "") => (parseFloat(p) || 0) * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[p.slice(-1)] ?? 1);
export function sortModels(list: InstalledModel[], by: Column, down: boolean): InstalledModel[] {
    const value = (m: InstalledModel) => (by === "size" ? m.size : by === "params" ? weights(m.params) : (m[by] ?? "").toLowerCase());
    const sorted = [...list].sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0));
    return down ? sorted.reverse() : sorted;
}

export type View = "chat" | "discover" | "models" | "memory";
export const viewOf = (hash: string): View => (hash === "#/discover" ? "discover" : hash === "#/models" ? "models" : hash === "#/memory" ? "memory" : "chat");

export type Search = { models: HubModel[]; next?: string; status: "loading" | "ok" | "error"; error: string; flight: { id: string; more: boolean } | null };
export const emptySearch: Search = { models: [], status: "loading", error: "", flight: null };
export const searchSent = (s: Search, id: string, more: boolean): Search => ({ ...s, ...(!more && { models: [], next: undefined }), status: "loading", error: "", flight: { id, more } });
// Only the answer to the latest request counts
export function searchHeard(s: Search, m: OutgoingMessageType): Search {
    const f = s.flight;
    if (!f || m.requestId !== f.id) return s;
    if (m.type === "error") return { ...s, status: "error", error: m.payload.message, flight: null };
    if (m.type !== "model-search") return s;
    const got = m.payload.models;
    const models = f.more ? [...s.models, ...got.filter((g) => !s.models.some((o) => o.repo === g.repo))] : got;
    return { models, next: m.payload.next, status: "ok", error: "", flight: null };
}

// A model of another provider, chosen in the menu: it is set only once the session really switched.
// The switch request's id comes back on its answer, so a cancelled, refused or other switch sets nothing.
export type PendingModel = { id: string; agent: AgentId; model: string };
export function switchHeard(p: PendingModel | null, m: OutgoingMessageType): { pending: PendingModel | null; set?: PendingModel } {
    if (!p || m.requestId !== p.id) return { pending: p };
    return { pending: null, ...(m.type === "session-updated" && m.payload.agent === p.agent && { set: p }) };
}
