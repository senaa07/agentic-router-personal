import { CONTEXT_SIZES, type AgentId, type HubModel, type LocalModelsState, type ModelDownload, type OutgoingMessageType } from "commons/types";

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
