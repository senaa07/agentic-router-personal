import { MODEL_SORTS, type HubFile, type HubModelDetails, type IncomingMessgageType, type ModelFit, type ModelSort, type OutgoingMessageType } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { ArrowLeft, CircleAlert, CircleCheck, Download, Loader2, TriangleAlert } from "lucide-react";
import { Fragment, useContext, useEffect, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AppContext } from "./context/AppContext";
import { emptySearch, fmtBytes, newRequestId, searchHeard, searchSent } from "./localModelsFlow";
import { Capabilities, Progress, Specs } from "./ModelInfo";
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

// Search Hugging Face: results on the left, the chosen model on the right (one of them at a time when narrow)
export function Discover() {
    const { socket, connected } = useContext(AppContext);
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

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex flex-wrap gap-2 border-b p-3">
                <Input type="search" maxLength={100} aria-label="Search models on Hugging Face" placeholder="Search models on Hugging Face" className="min-w-40 flex-1" value={q} onChange={(e) => setQ(e.target.value)} />
                <Select value={sort} onValueChange={(v) => setSort(v as ModelSort)}>
                    <SelectTrigger aria-label="Sort by">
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
            </div>
            <div className="flex min-h-0 flex-1">
                <div className={cn("w-full overflow-y-auto p-2 md:block md:w-72 md:shrink-0 md:border-r", repo && "hidden")}>
                    <ul className="space-y-0.5">
                        {search.models.map((m) => (
                            <li key={m.repo}>
                                <button
                                    type="button"
                                    aria-current={repo === m.repo}
                                    onClick={() => setRepo(m.repo)}
                                    className={cn("w-full space-y-1 rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none", repo === m.repo && "bg-accent")}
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
                        {search.status === "ok" && !search.models.length && <p>Nothing found.</p>}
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
    return (
        <div className="space-y-5">
            <div className="space-y-1.5">
                <h3 className="text-lg font-semibold break-words">{clean(d.name, 200)}</h3>
                <p className="text-sm text-muted-foreground">
                    {clean(d.author, 100)} · <Link href={d.url}>Hugging Face</Link>
                </p>
                <div className="flex flex-wrap gap-1">
                    <Capabilities list={d.capabilities} />
                </div>
            </div>
            <Specs
                items={[
                    ["Weights", d.params ? compact.format(d.params) : undefined],
                    ["Architecture", clean(d.architecture, 100)],
                    ["Context length", d.contextLength?.toLocaleString()],
                    ["License", clean(d.license, 100)],
                    ["Languages", clean(d.languages?.join(", "), 200)],
                    ["Base model", clean(d.baseModel, 200)],
                    ["Downloads (30 days)", compact.format(d.downloads)],
                    ["Likes", compact.format(d.likes)],
                    ["Updated", day(d.updatedAt)],
                ]}
            />
            {d.gated && (
                <p role="note" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm">
                    This model needs approval on Hugging Face, so it can't be downloaded from here. <Link href={d.url}>Open it on Hugging Face</Link>
                </p>
            )}
            <Versions details={d} />
            {d.readme && <ModelCard text={d.readme} />}
        </div>
    );
}

const FIT: Record<ModelFit, [string, string, typeof CircleCheck]> = {
    good: ["Runs well", "text-emerald-600 dark:text-emerald-400", CircleCheck],
    tight: ["Tight", "text-amber-600 dark:text-amber-400", TriangleAlert],
    "too-big": ["Too big", "text-destructive", CircleAlert],
};

function Versions({ details: d }: { details: HubModelDetails }) {
    const { socket, localModels } = useContext(AppContext);
    const download = (f: HubFile) => socket?.send(JSON.stringify({ type: "download-model", payload: { repo: d.repo, tag: f.tag } } satisfies IncomingMessgageType));
    const running = !!localModels?.ollama.running;
    if (!d.files.length) return <p className="text-sm text-muted-foreground">No versions that can be downloaded.</p>;
    return (
        <div className="space-y-1">
            <h4 className="text-sm font-medium">Versions</h4>
            {!running && <p className="text-xs text-muted-foreground">Downloading needs Ollama running. See the Downloaded tab.</p>}
            <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-left text-sm">
                    <thead className="text-xs text-muted-foreground">
                        <tr className="border-b">
                            {["Version", "Size", "Bits", "On this computer", ""].map((h) => (
                                <th key={h} className="px-2 py-1.5 font-normal">
                                    {h || <span className="sr-only">Download</span>}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {d.files.map((f) => {
                            // The live list is newer than what came with the details
                            const installed = localModels ? localModels.installed.some((m) => m.name === f.name) : f.installed;
                            const dl = localModels?.downloads.find((x) => x.name === f.name);
                            const [fit, color, Icon] = FIT[f.fit];
                            return (
                                <Fragment key={f.file}>
                                <tr className={dl?.status === "running" && !installed ? "" : "border-b last:border-0"}>
                                    <td className="px-2 py-1.5 break-words" title={clean(f.file, 300)}>
                                        <span className="font-medium">{clean(f.tag, 100)}</span>
                                        {f.recommended && (
                                            <Badge variant="secondary" className="ml-1.5">
                                                Recommended
                                            </Badge>
                                        )}
                                    </td>
                                    <td className="px-2 py-1.5 whitespace-nowrap">{fmtBytes(f.size)}</td>
                                    <td className="px-2 py-1.5">{f.bits ?? "-"}</td>
                                    <td className={cn("px-2 py-1.5", color)}>
                                        <span className="flex items-center gap-1 whitespace-nowrap" title={f.fit === "too-big" ? "Too big for this computer" : undefined}>
                                            <Icon className="size-3.5 shrink-0" aria-hidden /> {fit}
                                        </span>
                                    </td>
                                    <td className="px-2 py-1.5 text-right">
                                        {installed ? (
                                            <span className="text-muted-foreground">Downloaded</span>
                                        ) : dl?.status === "running" ? (
                                            <span className="text-muted-foreground">Downloading</span>
                                        ) : f.unsupported ? (
                                            <span className="text-xs text-muted-foreground">{clean(f.unsupported, 200)}</span>
                                        ) : (
                                            !d.gated && (
                                                <Button size="sm" variant={f.recommended ? "default" : "outline"} disabled={!running} aria-label={`${dl ? "Resume" : "Download"} ${f.tag}`} onClick={() => download(f)}>
                                                    <Download /> {dl ? "Resume" : "Download"}
                                                </Button>
                                            )
                                        )}
                                    </td>
                                </tr>
                                {/* Its own line, so progress never widens the table */}
                                {!installed && dl?.status === "running" && (
                                    <tr className="border-b last:border-0">
                                        <td colSpan={5} className="px-2 pb-2">
                                            <Progress download={dl} />
                                        </td>
                                    </tr>
                                )}
                                </Fragment>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

// The model card is a stranger's text: no HTML, no images from elsewhere, https links only
function ModelCard({ text }: { text: string }) {
    const body = clean(text.slice(0, 100_000).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ""), 100_000);
    return (
        <div className="prose prose-sm max-w-none border-t pt-4 break-words dark:prose-invert prose-pre:overflow-x-auto [&_table]:block [&_table]:overflow-x-auto">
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
}
