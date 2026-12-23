import type { InstalledModel } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ArrowDown, ArrowUp, ExternalLink, Loader2, MessageSquare, MoreHorizontal, Play, Settings, Trash2, Unplug } from "lucide-react";
import { useContext, useRef, useState } from "react";
import { AppContext } from "./context/AppContext";
import { LoadSettingsDialog } from "./LoadSettings";
import { fmtBytes, fmtContext, inMemory, publisher, sortModels, type Column } from "./localModelsFlow";
import { Capabilities, ChatOnly, Tag } from "./ModelInfo";
import { clean, httpsUrl } from "./MarketplaceParts";
import { useAfterMenu } from "./TaskPanel";

const COLUMNS: [Column, string, string][] = [
    ["family", "Arch", "max-lg:hidden"],
    ["params", "Params", "max-md:hidden"],
    ["name", "Name", ""],
    ["quantization", "Quant", "max-md:hidden"],
    ["size", "Size", ""],
    ["modifiedAt", "Modified", "max-lg:hidden"],
];

export function OllamaProblem() {
    const { local } = useContext(AppContext);
    const ollama = local.state?.ollama;
    if (!ollama || ollama.running) return null;
    return (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm">
            <p className="min-w-0 flex-1">{clean(ollama.problem, 500) || "Ollama isn't running."}</p>
            <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">
                ollama.com/download <ExternalLink className="size-3" aria-hidden />
            </a>
            <Button size="sm" variant="outline" onClick={local.refresh}>
                Try again
            </Button>
        </div>
    );
}

export function MyModels() {
    const { local, connected } = useContext(AppContext);
    const [filter, setFilter] = useState("");
    const [sort, setSort] = useState<{ by: Column; down: boolean }>({ by: "modifiedAt", down: true });
    const [settingsFor, setSettingsFor] = useState<string | null>(null);
    // `open` apart from the model, so the text doesn't blank out while the dialog closes
    const [deleting, setDeleting] = useState<{ model: InstalledModel; open: boolean } | null>(null);
    const opener = useRef<HTMLElement | null>(null); // where focus goes back to
    const state = local.state;
    if (!state)
        return (
            <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
                {connected && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {connected ? "Loading..." : "Not connected to the server."}
            </p>
        );
    const { installed, memory, freeDisk, ollama } = state;
    const used = installed.reduce((n, m) => n + (m.loadedBytes ?? 0), 0);
    const q = filter.trim().toLowerCase();
    const shown = sortModels(installed, sort.by, sort.down).filter((m) => `${m.name} ${m.family ?? ""} ${publisher(m)} ${m.quantization ?? ""}`.toLowerCase().includes(q));
    const back = (e: Event) => {
        e.preventDefault();
        opener.current?.focus();
    };
    return (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                <h1 className="text-lg font-semibold">My Models</h1>
                <span className="text-xs text-muted-foreground">
                    {installed.length} {installed.length === 1 ? "model" : "models"} · {fmtBytes(installed.reduce((n, m) => n + m.size, 0))} on disk
                    {freeDisk != null && ` · ${fmtBytes(freeDisk)} free`}
                    {ollama.version && ` · Ollama ${clean(ollama.version, 40)}`}
                </span>
                <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                    <span>
                        In memory: <span className="font-mono">{fmtBytes(used)}</span> of {Math.round(memory / 1024 ** 3)} GB RAM
                    </span>
                    <meter aria-label="Memory used by loaded models" className="h-2 w-32" min={0} max={memory || 1} value={used} />
                </div>
            </div>
            <OllamaProblem />
            <Input type="search" aria-label="Filter your models" placeholder="Filter models..." className="h-8 max-w-sm" value={filter} onChange={(e) => setFilter(e.target.value)} />
            {!shown.length ? (
                <p className="text-sm text-muted-foreground">
                    {installed.length ? "No model matches the filter." : ollama.running ? "No models yet. " : "Installed models show once Ollama is running."}
                    {!installed.length && ollama.running && (
                        <a href="#/discover" className="underline">
                            Find one in Discover
                        </a>
                    )}
                </p>
            ) : (
                <div className="overflow-x-auto rounded-md border">
                    <table className="w-full text-left text-sm">
                        <thead className="text-xs text-muted-foreground">
                            <tr className="border-b">
                                {COLUMNS.map(([by, label, hide]) => (
                                    <th key={by} className={`px-2 py-1 font-normal ${hide}`} aria-sort={sort.by === by ? (sort.down ? "descending" : "ascending") : undefined}>
                                        <button type="button" className="inline-flex items-center gap-1 rounded hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none" onClick={() => setSort({ by, down: sort.by === by && !sort.down })}>
                                            {label}
                                            {sort.by === by && (sort.down ? <ArrowDown className="size-3" aria-hidden /> : <ArrowUp className="size-3" aria-hidden />)}
                                        </button>
                                    </th>
                                ))}
                                <th className="px-2 py-1 font-normal">State</th>
                                <th className="px-2 py-1">
                                    <span className="sr-only">Actions</span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {shown.map((m) => (
                                <Row
                                    key={m.name}
                                    model={m}
                                    onSettings={(from) => {
                                        opener.current = from;
                                        setSettingsFor(m.name);
                                    }}
                                    onDelete={(from) => {
                                        opener.current = from;
                                        setDeleting({ model: m, open: true });
                                    }}
                                />
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            <LoadSettingsDialog
                name={settingsFor}
                onClose={() => {
                    setSettingsFor(null);
                    requestAnimationFrame(() => opener.current?.focus());
                }}
            />
            <AlertDialog open={!!deleting?.open} onOpenChange={(open) => !open && setDeleting((d) => d && { ...d, open: false })}>
                <AlertDialogContent onCloseAutoFocus={back}>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete this model?</AlertDialogTitle>
                        <AlertDialogDescription className="break-all">
                            "{clean(deleting?.model.name, 300)}" is removed from this computer, which frees about {fmtBytes(deleting?.model.size ?? 0)} of disk space.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" onClick={() => deleting && local.send({ type: "delete-model", payload: { name: deleting.model.name } })}>
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

function Row({ model: m, onSettings, onDelete }: { model: InstalledModel; onSettings: (from: HTMLElement | null) => void; onDelete: (from: HTMLElement | null) => void }) {
    const { local, chooseModel } = useContext(AppContext);
    const { openAfterMenu, runAfterMenu } = useAfterMenu();
    const more = useRef<HTMLButtonElement>(null);
    const loaded = inMemory(m);
    const running = !!local.state?.ollama.running;
    const error = local.errors[m.name];
    const url = m.repo ? httpsUrl(`https://huggingface.co/${m.repo}`) : null;
    return (
        <tr className="border-b last:border-0">
            <td className="px-2 py-1.5 max-lg:hidden">{m.family && <Tag>{clean(m.family, 60)}</Tag>}</td>
            <td className="px-2 py-1.5 font-mono text-xs max-md:hidden">{clean(m.params, 40)}</td>
            <td className="w-full max-w-0 px-2 py-1.5">
                <div className="flex flex-wrap items-center gap-1">
                    <span className="font-medium break-all">{clean(m.name, 300)}</span>
                    <Capabilities list={m.capabilities} />
                    <ChatOnly model={m} />
                </div>
                <div className="text-xs text-muted-foreground">{clean(publisher(m), 100)}</div>
                {error && !loaded && <p className="text-xs break-words text-destructive">{clean(error, 500)}</p>}
            </td>
            <td className="px-2 py-1.5 max-md:hidden">{m.quantization && <Tag className="font-mono">{clean(m.quantization, 40)}</Tag>}</td>
            <td className="px-2 py-1.5 font-mono text-xs whitespace-nowrap">{fmtBytes(m.size)}</td>
            <td className="px-2 py-1.5 text-xs whitespace-nowrap text-muted-foreground max-lg:hidden">{m.modifiedAt && new Date(m.modifiedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</td>
            <td className="px-2 py-1.5 text-xs whitespace-nowrap" aria-live="polite">
                {m.loading ? (
                    <span className="flex items-center gap-1">
                        <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden /> Loading...
                    </span>
                ) : loaded ? (
                    <span className="flex items-center gap-1" title={m.unloadsAt ? `Leaves memory at ${new Date(m.unloadsAt).toLocaleTimeString()}` : "Stays until ejected"}>
                        <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
                        {m.inUse ? "In use" : "In memory"}
                        {m.loadedContext != null && <span className="text-muted-foreground">{fmtContext(m.loadedContext)}</span>}
                    </span>
                ) : (
                    <span className="text-muted-foreground">-</span>
                )}
            </td>
            <td className="px-2 py-1">
                <div className="flex justify-end gap-0.5">
                    {m.chat &&
                        (loaded ? (
                            <Button size="icon-sm" variant="ghost" disabled={m.inUse} aria-label={`Eject ${m.name}`} title={m.inUse ? "A task is using it" : "Eject from memory"} onClick={() => local.send({ type: "eject-model", payload: { name: m.name } })}>
                                <Unplug />
                            </Button>
                        ) : (
                            <Button size="icon-sm" variant="ghost" disabled={!running || m.loading} aria-label={`Load ${m.name}`} title="Load into memory" onClick={() => local.load(m.name)}>
                                <Play />
                            </Button>
                        ))}
                    {m.chat && (
                        <Button size="icon-sm" variant="ghost" aria-label={`Load settings of ${m.name}`} title="Load settings" onClick={(e) => onSettings(e.currentTarget)}>
                            <Settings />
                        </Button>
                    )}
                    <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                            <Button ref={more} size="icon-sm" variant="ghost" aria-label={`More for ${m.name}`} title="More">
                                <MoreHorizontal />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" onCloseAutoFocus={runAfterMenu}>
                            {m.chat && (
                                <DropdownMenuItem onSelect={() => chooseModel("local", m.name)}>
                                    <MessageSquare /> Use in chat
                                </DropdownMenuItem>
                            )}
                            {url && (
                                <DropdownMenuItem asChild>
                                    <a href={url} target="_blank" rel="noopener noreferrer">
                                        <ExternalLink /> Open on Hugging Face
                                    </a>
                                </DropdownMenuItem>
                            )}
                            <DropdownMenuItem variant="destructive" onSelect={() => openAfterMenu(() => onDelete(more.current))}>
                                <Trash2 /> Delete
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </td>
        </tr>
    );
}
