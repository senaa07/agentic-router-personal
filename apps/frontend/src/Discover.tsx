import { MODEL_SORTS, type HubFile, type HubModelDetails, type IncomingMessgageType, type ModelSort, type OutgoingMessageType } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { ArrowLeft, Download, Loader2, MessageSquare } from "lucide-react";
import { memo, useContext, useEffect, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AppContext } from "./context/AppContext";
import { couldFit, emptySearch, fmtBytes, newRequestId, searchHeard, searchSent } from "./localModelsFlow";
import { Capabilities, Fit, Progress, Tag } from "./ModelInfo";
import { OllamaProblem } from "./MyModels";
import { Link, Problem, clean, httpsUrl } from "./MarketplaceParts";

const SORT_LABELS: Record<ModelSort, string> = { trending: "Trending", downloads: "Most downloads", likes: "Most likes", recent: "Recently updated" };
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : undefined);
const LOST = "Not connected to the server. It will ask again once the connection is back.";

// Calls back for every message from the server
function useMessages(onMessage: (m: OutgoingMessageType) => void) {
    const { socket } = useContext(AppContext);
    useEffect(() => {
        if (!socket) return;
        const hear = (e: MessageEvent) => {
            let m: OutgoingMessageType;
            try {
                m = JSON.parse(e.data);
            } catch {
                return; // App reports it
            }
            onMessage(m);
        };
        socket.addEventListener("message", hear);
        return () => socket.removeEventListener("message", hear);
    }, [socket]);
}

// Search Hugging Face: cards on the left, the chosen model on the right (one of them at a time when narrow)
export function Discover() {
    const { socket, connected, local } = useContext(AppContext);
    const [onlyFitting, setOnlyFitting] = useState(false);
    const [q, setQ] = useState("");
    const [applied, setApplied] = useState("");
    const [sort, setSort] = useState<ModelSort>("trending");
    const [search, setSearch] = useState(emptySearch);
    const [repo, setRepo] = useState<string | null>(null);

    const ask = (more: boolean) => {
        if (!connected) return setSearch((s) => ({ ...s, status: "error", error: LOST, flight: null }));
        const id = newRequestId();
        setSearch((s) => searchSent(s, id, more));
        const msg: IncomingMessgageType = { type: "search-models", requestId: id, payload: { query: applied.trim(), sort, ...(more && { cursor: search.next }) } };
        socket?.send(JSON.stringify(msg));
    };
    useMessages((m) => setSearch((s) => searchHeard(s, m)));
    useEffect(() => {
        const t = setTimeout(() => setApplied(q), 300);
        return () => clearTimeout(t);
    }, [q]);
    useEffect(() => ask(false), [applied, sort, connected]);

    const shown = onlyFitting ? search.models.filter((m) => couldFit(m.params, local.state?.memory ?? 0)) : search.models;
    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div className="space-y-2 border-b p-3">
                <Input type="search" maxLength={100} aria-label="Search models on Hugging Face" placeholder="Search models on Hugging Face" className="w-full" value={q} onChange={(e) => setQ(e.target.value)} />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
                <Select value={sort} onValueChange={(v) => setSort(v as ModelSort)}>
                    <SelectTrigger size="sm" aria-label="Sort by">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {MODEL_SORTS.map((s) => (
                            <SelectItem key={s} value={s}>
                                {SORT_LABELS[s]}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
                    <label className="flex items-center gap-1.5" title="Estimated from the number of weights at about 4.9 bits each">
                        <input type="checkbox" className="accent-emerald-600" checked={onlyFitting} onChange={(e) => setOnlyFitting(e.target.checked)} />
                        Fits this computer (estimated)
                    </label>
                    <span className="ml-auto" aria-live="polite">
                        {shown.length} {shown.length === 1 ? "result" : "results"}
                        {shown.length < search.models.length && `, ${search.models.length - shown.length} hidden`}
                    </span>
                </div>
            </div>
            <div className="flex min-h-0 flex-1">
                <div className={cn("w-full overflow-y-auto p-2 md:block md:w-80 md:shrink-0 md:border-r", repo && "hidden")}>
                    <ul className="space-y-1.5">
                        {shown.map((m) => (
                            <li key={m.repo}>
                                <button
                                    type="button"
                                    aria-current={repo === m.repo}
                                    onClick={() => setRepo(m.repo)}
                                    className={cn("w-full space-y-1 rounded-md border px-2.5 py-2 text-left hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none", repo === m.repo && "border-ring bg-accent")}
                                >
                                    <span className="flex items-baseline gap-2">
                                        <span className="truncate text-sm font-medium">{clean(m.name, 200)}</span>
                                        {!!m.params && (
                                            <span className="ml-auto shrink-0 text-xs font-medium" title="Number of weights">
                                                {compact.format(m.params)}
                                            </span>
                                        )}
                                    </span>
                                    <span className="block text-xs break-words text-muted-foreground">
                                        {[clean(m.author, 100), `${compact.format(m.downloads)} downloads`, `${compact.format(m.likes)} likes`, day(m.updatedAt)].filter(Boolean).join(" · ")}
                                    </span>
                                    {(m.gated || m.capabilities.length > 0) && (
                                        <span className="flex flex-wrap gap-1">
                                            <Capabilities list={m.capabilities} />
                                            {m.gated && (
                                                <Badge variant="secondary" title="Needs approval on huggingface.co">
                                                    Gated
                                                </Badge>
                                            )}
                                        </span>
                                    )}
                                </button>
                            </li>
                        ))}
                    </ul>
                    <div className="space-y-2 p-2 text-sm text-muted-foreground" aria-live="polite">
                        {search.status === "loading" && (
                            <p className="flex items-center gap-2">
                                <Loader2 className="size-4 animate-spin" aria-hidden /> Loading...
                            </p>
                        )}
                        {search.status === "ok" && !shown.length && <p>{search.models.length ? "None of these fit this computer." : "Nothing found."}</p>}
                        {search.status === "error" && (
                            <>
                                <Problem>{clean(search.error, 500)}</Problem>
                                <Button variant="outline" size="sm" onClick={() => ask(!!search.models.length && !!search.next)}>
                                    Retry
                                </Button>
                            </>
                        )}
                        {search.status === "ok" && search.next && (
                            <Button variant="outline" size="sm" className="w-full" onClick={() => ask(true)}>
                                Load more
                            </Button>
                        )}
                    </div>
                </div>
                <div className={cn("min-w-0 flex-1 overflow-y-auto p-4 md:block", !repo && "hidden")}>
                    {repo ? (
                        <>
                            <Button variant="ghost" size="sm" className="mb-2 md:hidden" onClick={() => setRepo(null)}>
                                <ArrowLeft /> Back to the list
                            </Button>
                            <Details key={repo} repo={repo} />
                        </>
                    ) : (
                        <p className="text-sm text-muted-foreground">Choose a model to see its specs and versions.</p>
                    )}
                </div>
            </div>
        </div>
    );
}

function Details({ repo }: { repo: string }) {
    const { socket, connected } = useContext(AppContext);
    const [state, setState] = useState<{ id: string; data?: HubModelDetails; error?: string }>({ id: "" });
    const ask = () => {
        if (!connected) return setState((s) => (s.data ? s : { id: "", error: LOST }));
        const id = newRequestId();
        setState((s) => ({ id, data: s.data }));
        const msg: IncomingMessgageType = { type: "model-details", requestId: id, payload: { repo } };
        socket?.send(JSON.stringify(msg));
    };
    useMessages((m) =>
        setState((s) => {
            if (m.requestId !== s.id) return s;
            if (m.type === "error") return { ...s, error: m.payload.message };
            return m.type === "model-details" ? { id: s.id, data: m.payload } : s;
        }),
    );
    useEffect(ask, [connected]);

    const d = state.data;
    if (!d)
        return state.error ? (
            <div className="space-y-2">
                <Problem>{clean(state.error, 500)}</Problem>
                <Button variant="outline" size="sm" onClick={ask}>
                    Retry
                </Button>
            </div>
        ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Loading...
            </p>
        );
    const stats: [string, string | undefined][] = [
        ["Weights", d.params ? compact.format(d.params) : undefined],
        ["Architecture", clean(d.architecture, 100)],
        ["Context length", d.contextLength?.toLocaleString()],
        ["License", clean(d.license, 100)],
        ["Languages", clean(d.languages?.join(", "), 200)],
        ["Base model", clean(d.baseModel, 200)],
        ["Downloads (30 days)", compact.format(d.downloads)],
        ["Likes", compact.format(d.likes)],
        ["Updated", day(d.updatedAt)],
    ];
    return (
        <div className="max-w-3xl space-y-4">
            <div className="space-y-1.5">
                <h2 className="text-lg font-semibold break-words">{clean(d.name, 200)}</h2>
                <p className="text-sm text-muted-foreground">
                    {clean(d.author, 100)} · <Link href={d.url}>Hugging Face</Link>
                </p>
                <div className="flex flex-wrap gap-1">
                    <Capabilities list={d.capabilities} />
                </div>
            </div>
            {d.gated ? (
                <p role="note" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm">
                    This model needs approval on Hugging Face, so it can't be downloaded from here. <Link href={d.url}>Open it on Hugging Face</Link>
                </p>
            ) : (
                <DownloadBox details={d} />
            )}
            <table className="w-full rounded-md border text-left text-sm">
                <caption className="sr-only">About this model</caption>
                <tbody>
                    {stats.map(
                        ([label, value]) =>
                            value && (
                                <tr key={label} className="border-b last:border-0">
                                    <th scope="row" className="w-44 px-2 py-1 align-top text-xs font-normal text-muted-foreground">
                                        {label}
                                    </th>
                                    <td className="px-2 py-1 break-words">{value}</td>
                                </tr>
                            ),
                    )}
                </tbody>
            </table>
            {d.readme && (
                <details open className="border-t pt-3">
                    <summary className="cursor-pointer rounded text-sm font-medium focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">README</summary>
                    <ModelCard text={d.readme} />
                </details>
            )}
        </div>
    );
}

// One download option, the recommended one first, and one big button
export function DownloadBox({ details: d }: { details: HubModelDetails }) {
    const { local, chooseModel } = useContext(AppContext);
    const [tag, setTag] = useState(() => (d.files.find((f) => f.recommended) ?? d.files.find((f) => !f.unsupported))?.tag ?? "");
    const f = d.files.find((x) => x.tag === tag) ?? d.files.find((x) => !x.unsupported);
    if (!f) {
        // Each reason once, put after a colon
        const why = [...new Set(d.files.map((x) => clean(x.unsupported, 200)?.replace(/\.$/, "").replace(/^(?!Ollama)./, (c) => c.toLowerCase())))];
        return (
            <p className="text-sm text-muted-foreground">
                {why.length ? `No version can be downloaded: ${why.join("; ")}. Look for another upload of this model whose versions are single files.` : "This repository has no GGUF files that can be used."}
            </p>
        );
    }
    const state = local.state;
    const running = !!state?.ollama.running;
    // The live list is newer than what came with the details
    const isInstalled = (x: HubFile) => (running ? state!.installed.some((m) => m.name === x.name) : x.installed);
    const installed = isInstalled(f);
    const dl = state?.downloads.find((x) => x.name === f.name);
    const download = () => local.send({ type: "download-model", payload: { repo: d.repo, tag: f.tag } });
    return (
        <div className="space-y-2 rounded-md border bg-card p-3">
            <p id="option-label" className="text-sm font-medium">
                Choose a download option
            </p>
            <Select value={f.tag} onValueChange={setTag}>
                <SelectTrigger aria-labelledby="option-label" className="w-full data-[size=default]:h-auto">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))]">
                    {d.files.map((x) => (
                        <SelectItem key={x.file} value={x.tag} disabled={!!x.unsupported}>
                            <span className="flex w-full flex-wrap items-center gap-2">
                                <Tag className="font-mono">{clean(x.tag, 100)}</Tag>
                                <span className="font-mono text-xs">
                                    {fmtBytes(x.size)}
                                    {x.bits ? ` · ${x.bits}-bit` : ""}
                                </span>
                                <Fit fit={x.fit} />
                                {x.recommended && <Badge variant="secondary">Recommended</Badge>}
                                {isInstalled(x) && <span className="text-xs text-muted-foreground">Downloaded</span>}
                                {x.unsupported && <span className="text-xs text-muted-foreground">{clean(x.unsupported, 200)}</span>}
                            </span>
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <p className="text-xs break-all text-muted-foreground">{clean(f.file, 300)}</p>
            {installed ? (
                <Button className="w-full" onClick={() => chooseModel("local", f.name)}>
                    <MessageSquare /> Use in chat
                </Button>
            ) : dl ? (
                <>
                    <Progress download={dl} />
                    <div className="flex gap-2">
                        {dl.status !== "running" && (
                            <Button size="sm" disabled={!running} onClick={download}>
                                Resume
                            </Button>
                        )}
                        <Button size="sm" variant="outline" onClick={() => local.send({ type: "cancel-download", payload: { name: f.name } })}>
                            {dl.status === "running" ? "Stop" : "Remove"}
                        </Button>
                    </div>
                </>
            ) : (
                <Button className="h-11 w-full bg-emerald-600 text-white hover:bg-emerald-700" disabled={!running || !!f.unsupported} onClick={download}>
                    <Download /> Download {fmtBytes(f.size)}
                </Button>
            )}
            <OllamaProblem />
        </div>
    );
}

// The model card is a stranger's text: no HTML, no images from elsewhere, https links only
// memo: the page stays mounted, and App renders with every piece of a reply
const ModelCard = memo(function ModelCard({ text }: { text: string }) {
    const body = clean(text.slice(0, 100_000), 100_000);
    return (
        <div className="prose prose-sm max-w-none pt-2 break-words dark:prose-invert prose-pre:overflow-x-auto [&_table]:block [&_table]:overflow-x-auto">
            <Markdown
                remarkPlugins={[remarkGfm]}
                skipHtml
                components={{
                    img: ({ alt }) => <span className="text-muted-foreground">{alt}</span>,
                    a: ({ href, children }) => {
                        const url = httpsUrl(href);
                        return url ? (
                            <a href={url} target="_blank" rel="noopener noreferrer">
                                {children}
                            </a>
                        ) : (
                            <span>{children}</span>
                        );
                    },
                }}
            >
                {body}
            </Markdown>
        </div>
    );
});
