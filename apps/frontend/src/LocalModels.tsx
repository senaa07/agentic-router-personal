import type { IncomingMessgageType, InstalledModel, LocalModelsState } from "commons/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, MessageSquare, Trash2 } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AppContext } from "./context/AppContext";
import { Discover } from "./Discover";
import { fmtBytes, sizesFor } from "./localModelsFlow";
import { Capabilities, Progress, Specs } from "./ModelInfo";
import { Link, clean } from "./MarketplaceParts";

export type LocalTab = "discover" | "downloaded";

function useSend() {
    const { socket } = useContext(AppContext);
    return (msg: IncomingMessgageType) => {
        if (socket?.readyState !== WebSocket.OPEN) return void toast.error("Not connected to the server. Try again once it reconnects.");
        socket.send(JSON.stringify(msg));
    };
}

// Settings > Local models
export function LocalModels({ tab, setTab }: { tab: LocalTab; setTab: (t: LocalTab) => void }) {
    const { socket, connected, localModels } = useContext(AppContext);
    useEffect(() => {
        if (connected) socket?.send(JSON.stringify({ type: "list-local-models", payload: {} } satisfies IncomingMessgageType));
    }, []); // App asks again after a reconnect
    // Discover searches Hugging Face, so it mounts only once it is looked at
    const searched = useRef(false);
    searched.current ||= tab === "discover";
    const running = localModels?.downloads.filter((d) => d.status === "running").length ?? 0;
    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex gap-1 border-b p-2" role="group" aria-label="Local models">
                {(["discover", "downloaded"] as const).map((t) => (
                    <Button key={t} variant={tab === t ? "secondary" : "ghost"} size="sm" aria-pressed={tab === t} onClick={() => setTab(t)}>
                        {t === "discover" ? "Discover" : "Downloaded"}
                        {t === "downloaded" && running > 0 && <Badge aria-label={`${running} downloading`}>{running}</Badge>}
                    </Button>
                ))}
            </div>
            {/* Both stay mounted, so a search is still there after a look at the downloads */}
            <div className="flex min-h-0 flex-1 flex-col" hidden={tab !== "discover"}>
                {searched.current && <Discover />}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4" hidden={tab !== "downloaded"}>
                {localModels ? (
                    <Downloaded state={localModels} />
                ) : (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground">
                        {connected && <Loader2 className="size-4 animate-spin" aria-hidden />}
                        {connected ? "Loading..." : "Not connected to the server."}
                    </p>
                )}
            </div>
        </div>
    );
}

function Downloaded({ state }: { state: LocalModelsState }) {
    const send = useSend();
    const { ollama, installed, downloads } = state;
    // `open` apart from the model, so the text doesn't blank out while the dialog closes
    const [deleting, setDeleting] = useState<{ model: InstalledModel; open: boolean } | null>(null);
    return (
        <div className="space-y-5">
            <p className="flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                {state.freeDisk != null && <span>Free disk: {fmtBytes(state.freeDisk)}</span>}
                <span>RAM: {Math.round(state.memory / 1024 ** 3)} GB</span>
                {ollama.version && <span>Ollama {clean(ollama.version, 40)}</span>}
            </p>

            {!ollama.running && (
                <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
                    <p>{clean(ollama.problem, 500) || "Ollama isn't running."}</p>
                    <div className="flex flex-wrap items-center gap-3">
                        <Button size="sm" variant="outline" onClick={() => send({ type: "list-local-models", payload: {} })}>
                            Try again
                        </Button>
                        <Link href="https://ollama.com/download">ollama.com/download</Link>
                    </div>
                </div>
            )}

            {downloads.length > 0 && (
                <section className="space-y-2">
                    <h3 className="text-sm font-medium">Downloads</h3>
                    {downloads.map((d) => (
                        <div key={d.name} className="space-y-2 rounded-md border bg-card p-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="min-w-0 flex-1 text-sm font-medium break-all">{clean(d.name, 300)}</span>
                                {d.status === "running" ? (
                                    <Button size="sm" variant="outline" aria-label={`Stop ${d.name}`} onClick={() => send({ type: "cancel-download", payload: { name: d.name } })}>
                                        Stop
                                    </Button>
                                ) : (
                                    <>
                                        <Button size="sm" variant="outline" disabled={!ollama.running} aria-label={`Resume ${d.name}`} onClick={() => send({ type: "download-model", payload: { repo: d.repo, tag: d.tag } })}>
                                            Resume
                                        </Button>
                                        <Button size="sm" variant="ghost" aria-label={`Remove ${d.name}`} onClick={() => send({ type: "cancel-download", payload: { name: d.name } })}>
                                            Remove
                                        </Button>
                                    </>
                                )}
                            </div>
                            <Progress download={d} />
                        </div>
                    ))}
                </section>
            )}

            <section className="space-y-2">
                <h3 className="text-sm font-medium">Installed</h3>
                {installed.length > 0 && <p className="text-xs text-muted-foreground">A larger context size needs more memory. Agent work needs 32k or more.</p>}
                {!installed.length && <p className="text-sm text-muted-foreground">{ollama.running ? "No models yet. Find one on the Discover tab." : "Installed models show once Ollama is running."}</p>}
                {installed.map((m) => (
                    <Installed key={m.name} model={m} onDelete={() => setDeleting({ model: m, open: true })} />
                ))}
            </section>

            <AlertDialog open={!!deleting?.open} onOpenChange={(open) => !open && setDeleting((d) => d && { ...d, open: false })}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete this model?</AlertDialogTitle>
                        <AlertDialogDescription className="break-all">
                            "{clean(deleting?.model.name, 300)}" is removed from this computer, which frees about {fmtBytes(deleting?.model.size ?? 0)} of disk space.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" onClick={() => deleting && send({ type: "delete-model", payload: { name: deleting.model.name } })}>
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

const tokens = (n: number) => (n % 1024 ? n.toLocaleString() : `${n / 1024}k`);

function Installed({ model: m, onDelete }: { model: InstalledModel; onDelete: () => void }) {
    const send = useSend();
    const { chooseModel } = useContext(AppContext);
    const loaded = m.loadedBytes != null || m.loadedContext != null;
    const tools = m.capabilities.includes("tools");
    const context = tools ? (m.context ?? m.loadedContext ?? Infinity) : Infinity; // chat only: no agent work anyway
    return (
        <div className="space-y-3 rounded-md border bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium break-all">{clean(m.name, 300)}</span>
                <Capabilities list={m.capabilities} />
                {m.chat && !m.capabilities.includes("tools") && (
                    <Badge variant="secondary" title="Can't use tools, so it can't work on your files">
                        Chat only
                    </Badge>
                )}
                {loaded && (
                    <Badge className="bg-emerald-600 text-white">
                        In memory{m.loadedBytes != null && `: ${fmtBytes(m.loadedBytes)}`}
                        {m.loadedContext != null && ` · ${tokens(m.loadedContext)} context`}
                    </Badge>
                )}
            </div>
            <Specs
                items={[
                    ["Disk size", fmtBytes(m.size)],
                    ["Weights", clean(m.params, 40)],
                    ["Quantization", clean(m.quantization, 40)],
                    ["Format", clean(m.format, 40)],
                    ["Family", clean(m.family, 60)],
                    ["Maximum context", m.maxContext?.toLocaleString()],
                ]}
            />
            <div className="flex flex-wrap items-center gap-2">
                {m.chat && (
                    <>
                        <Select value={m.context ? String(m.context) : "own"} onValueChange={(v) => send({ type: "set-model-context", payload: { name: m.name, size: v === "own" ? null : (Number(v) as 8192) } })}>
                            <SelectTrigger size="sm" aria-label={`Context size for ${m.name}`}>
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="own">Context: Ollama's own</SelectItem>
                                {sizesFor(m.maxContext, tools).map((n) => (
                                    <SelectItem key={n} value={String(n)}>
                                        Context: {tokens(n)}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button size="sm" onClick={() => chooseModel("local", m.name)}>
                            <MessageSquare /> Use in chat
                        </Button>
                    </>
                )}
                <Button size="sm" variant="ghost" className="ml-auto text-destructive hover:text-destructive" aria-label={`Delete ${m.name}`} onClick={onDelete}>
                    <Trash2 /> Delete
                </Button>
            </div>
            {context < 16_384 && <p className="text-xs text-destructive">This context size is too small for agent work: choose 32k or more.</p>}
            {context >= 16_384 && context < 32_768 && <p className="text-xs text-muted-foreground">Small for agent work: 32k or more works better.</p>}
        </div>
    );
}
