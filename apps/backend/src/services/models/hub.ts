// Finding open models on Hugging Face. Everything it says is untrusted text
import { totalmem } from "node:os";
import type { HubFile, HubModel, HubModelDetails, ModelCapability, ModelFit, ModelSort } from "commons/types";
import { installedModels, sameModel } from "../../lib/ollama";

const HUB = () => process.env.HF_ENDPOINT || "https://huggingface.co";
const SORTS: Record<ModelSort, string> = { trending: "trendingScore", downloads: "downloads", likes: "likes", recent: "lastModified" };
const EXPAND = ["gguf", "downloads", "likes", "tags", "lastModified", "gated", "pipeline_tag"];
const README_CAP = 20_000;

// Without an account Hugging Face allows 500 requests per 5 minutes, so answers are kept that long
const TTL = 5 * 60_000;
const cache = new Map<string, { at: number; value: { text: string; link: string } }>();

async function get(path: string): Promise<{ text: string; link: string }> {
    const url = HUB() + path;
    const kept = cache.get(url);
    if (kept && Date.now() - kept.at < TTL) return kept.value;
    let res: Response;
    let text: string;
    try {
        res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        text = await res.text();
    } catch {
        throw new Error("Couldn't reach Hugging Face. Check the internet connection and try again.");
    }
    if (res.status === 429) throw new Error("Hugging Face is limiting requests from this computer. Wait a few minutes and try again.");
    if (!res.ok) throw Object.assign(new Error(res.status === 401 || res.status === 404 ? "This model isn't on Hugging Face, or it is private." : `Hugging Face answered ${res.status}.`), { status: res.status });
    const value = { text, link: res.headers.get("link") ?? "" };
    if (cache.size >= 200) cache.delete(cache.keys().next().value!);
    cache.set(url, { at: Date.now(), value });
    return value;
}

type Repo = {
    id: string;
    downloads?: number;
    likes?: number;
    lastModified?: string;
    gated?: boolean | string;
    pipeline_tag?: string;
    tags?: string[];
    gguf?: { total?: number; architecture?: string; context_length?: number; chat_template?: string };
    cardData?: { license?: string; base_model?: string | string[]; language?: string | string[] };
    siblings?: { rfilename: string; size?: number }[];
};

// As far as the tags, the chat template and the files tell
function capabilities(r: Repo): ModelCapability[] {
    const tags = r.tags ?? [];
    const template = r.gguf?.chat_template ?? "";
    const any = (...names: string[]) => names.some((n) => tags.includes(n) || r.pipeline_tag === n);
    const found: [ModelCapability, boolean][] = [
        ["tools", /\btools\b/.test(template) || any("tool-use", "function-calling")],
        ["vision", any("image-text-to-text", "vision", "multimodal") || !!r.siblings?.some((s) => /mmproj/i.test(s.rfilename))],
        ["thinking", /<think>|enable_thinking/.test(template) || any("reasoning", "thinking")],
        ["embedding", any("feature-extraction", "sentence-similarity", "sentence-transformers")],
    ];
    return found.filter(([, yes]) => yes).map(([c]) => c);
}

function toModel(r: Repo): HubModel {
    const [author = "", ...rest] = r.id.split("/");
    // Hugging Face's number of weights is sometimes plainly wrong: left out when the name says something else
    const named = Number(/(?<![\w.])(\d+(?:\.\d+)?)B(?![a-z0-9])/i.exec(rest.join("/"))?.[1]) * 1e9;
    const params = r.gguf?.total && !(r.gguf.total > named * 1.5 || r.gguf.total < named / 1.5) ? r.gguf.total : undefined;
    return {
        repo: r.id,
        author,
        name: rest.join("/"),
        downloads: r.downloads ?? 0,
        likes: r.likes ?? 0,
        updatedAt: r.lastModified,
        params,
        architecture: r.gguf?.architecture,
        contextLength: r.gguf?.context_length,
        license: r.cardData?.license ?? r.tags?.find((t) => t.startsWith("license:"))?.slice(8),
        gated: !!r.gated,
        capabilities: capabilities(r),
    };
}

export async function searchModels(query: string, sort: ModelSort, cursor?: string): Promise<{ models: HubModel[]; next?: string }> {
    const params = new URLSearchParams({ search: query, filter: "gguf", sort: SORTS[sort], limit: "20" });
    for (const e of EXPAND) params.append("expand[]", e);
    if (cursor) params.set("cursor", cursor);
    const { text, link } = await get(`/api/models?${params}`);
    const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
    return { models: (JSON.parse(text) as Repo[]).map(toModel), next: (next && new URL(next).searchParams.get("cursor")) || undefined };
}

// An estimate. A model needs its file in memory, plus about 10% and 1.5 GB for the context and the runtime.
// On Apple silicon the GPU may use about 2/3 of the RAM (3/4 above 36 GB): within that it runs well.
// Up to 85% of the RAM it still loads, partly on the CPU or with other apps squeezed out: tight.
export function fit(size: number, memory = totalmem()): ModelFit {
    const need = size * 1.1 + 1.5 * 2 ** 30;
    if (need <= memory * (memory > 36 * 2 ** 30 ? 3 / 4 : 2 / 3)) return "good";
    return need <= memory * 0.85 ? "tight" : "too-big";
}

// Projectors, importance matrices and draft models are helpers, not models
const HELPER = /mmproj|imatrix|(^|[-_./])(mtp|draft)([-_./]|$)/i;
const PART = /-(\d{5})-of-\d{5}(?=\.gguf$)/i;
const QUANT = /(?:^|[-._])((?:I?Q\d+(?:_[A-Z0-9]+)*)|BF16|FP?16|F32)$/i;

// One entry per version: a model split into parts counts once, with the parts' total size
export function groupFiles(repo: string, siblings: { rfilename: string; size?: number }[], params?: number, installed: string[] = [], memory = totalmem()): HubFile[] {
    const files = new Map<string, { file: string; size: number; split: boolean }>();
    for (const s of siblings) {
        if (!/\.gguf$/i.test(s.rfilename) || HELPER.test(s.rfilename)) continue;
        const whole = s.rfilename.replace(PART, "");
        const found = files.get(whole) ?? { file: s.rfilename, size: 0, split: whole !== s.rfilename };
        files.set(whole, { ...found, size: found.size + (s.size ?? 0) });
    }
    const list = [...files].map(([whole, f]) => ({ ...f, whole, quant: QUANT.exec(whole.slice(whole.lastIndexOf("/") + 1, -5))?.[1]?.toUpperCase() }));
    const out: (HubFile & { quant?: string })[] = list.map(({ file, size, split, whole, quant }) => {
        // Ollama takes the full filename too: for two files of the same version, or a name without one
        const tag = quant && list.filter((o) => o.quant === quant).length === 1 ? quant : whole.slice(whole.lastIndexOf("/") + 1);
        const name = `hf.co/${repo}:${tag}`;
        const unsupported = split
            ? "Split into several files, which Ollama can't download."
            : !/^[\w.-]{1,100}$/.test(tag) || (tag !== quant && file.includes("/"))
              ? "Ollama can't download a file with this name."
              : undefined;
        const named = quant?.match(/Q(\d+)|F(\d+)/);
        const bits = params ? Math.round((size * 8) / params) : Number(named?.[1] ?? named?.[2]) || undefined;
        return { tag, file, size, bits, quant, fit: fit(size, memory), recommended: false, name, installed: installed.some((i) => sameModel(i, name)), ...(unsupported && { unsupported }) };
    });
    // Q4_K_M is the usual best trade-off: it, or the file nearest its size that runs well
    const usual = out.find((f) => f.quant === "Q4_K_M")?.size ?? (params ? (params * 4.9) / 8 : undefined);
    const good = out.filter((f) => f.fit === "good" && !f.unsupported);
    const distance = (f: (typeof out)[number]) => (usual ? Math.abs(f.size - usual) : Math.abs((f.bits ?? 16) - 4.9));
    const best = good.sort((a, b) => distance(a) - distance(b))[0];
    if (best) best.recommended = true;
    return out.map(({ quant: _, ...f }) => f).sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.size - b.size);
}

const repoInfo = async (repo: string) => JSON.parse((await get(`/api/models/${repo}?blobs=true`)).text) as Repo;
const list = (v?: string | string[]) => (v === undefined ? undefined : [v].flat().map(String));

async function readme(repo: string): Promise<string | undefined> {
    try {
        const { text } = await get(`/${repo}/raw/main/README.md`);
        const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
        return body.length > README_CAP ? `${body.slice(0, README_CAP)}\n\n…` : body || undefined;
    } catch (e) {
        // The details are useful without it
        const status = (e as { status?: number }).status;
        if (status !== 404) console.error(`Couldn't get a model card: ${status ?? "no answer"}`);
        return undefined;
    }
}

export async function modelDetails(repo: string): Promise<HubModelDetails> {
    const r = await repoInfo(repo);
    // Ollama not running: nothing counts as installed, and the details still show
    const installed = await installedModels().then((l) => l.map((m) => m.name), () => []);
    const model = toModel(r);
    return {
        ...model,
        files: groupFiles(repo, r.siblings ?? [], model.params, installed),
        readme: await readme(repo),
        url: `https://huggingface.co/${repo}`,
        baseModel: list(r.cardData?.base_model)?.[0],
        languages: list(r.cardData?.language),
    };
}

// What a download takes: the file, and the projector Ollama fetches along with a vision model
export async function downloadSize(repo: string, tag: string): Promise<number> {
    const r = await repoInfo(repo);
    if (r.gated) throw new Error("This model needs approval on huggingface.co, so it can't be downloaded from here.");
    const file = groupFiles(repo, r.siblings ?? []).find((f) => f.tag === tag);
    if (!file) throw new Error("This version isn't in the repository any more.");
    if (file.unsupported) throw new Error(file.unsupported);
    const projectors = (r.siblings ?? []).filter((s) => /mmproj.*\.gguf$/i.test(s.rfilename));
    const projector = projectors.find((s) => /[-_.]f16\./i.test(s.rfilename)) ?? projectors[0];
    return file.size + (projector?.size ?? 0);
}
