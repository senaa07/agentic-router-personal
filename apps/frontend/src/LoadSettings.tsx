import { DEFAULT_KEEP_ALIVE, KEEP_ALIVE, type InstalledModel, type LoadSettings } from "commons/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useContext, useRef, useState } from "react";
import { AppContext } from "./context/AppContext";
import { estimate, fmtBytes, fmtContext, sizesFor } from "./localModelsFlow";
import { Fit } from "./ModelInfo";
import { clean } from "./MarketplaceParts";

const KEEP_LABELS: Record<number, string> = { 5: "5 minutes", 30: "30 minutes", 120: "2 hours", [-1]: "Until ejected" };

// How a model is loaded: opens while `name` is set
export function LoadSettingsDialog({ name, onClose }: { name: string | null; onClose: () => void }) {
    const { local } = useContext(AppContext);
    const last = useRef(name); // keeps the content while it closes
    if (name) last.current = name;
    const model = local.state?.installed.find((m) => m.name === last.current);
    return (
        <Dialog open={!!name && !!model} onOpenChange={(open) => !open && onClose()}>
            <DialogContent aria-describedby={undefined} className="max-h-[85vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle className="text-base break-all">Load settings: {clean(model?.name, 300)}</DialogTitle>
                </DialogHeader>
                {model && <Form key={model.name} model={model} onClose={onClose} />}
            </DialogContent>
        </Dialog>
    );
}

function Form({ model: m, onClose }: { model: InstalledModel; onClose: () => void }) {
    const { local } = useContext(AppContext);
    const tools = m.capabilities.includes("tools");
    const sizes = [null, ...sizesFor(m.maxContext, tools)] as LoadSettings["context"][]; // null: Ollama's own
    const [context, setContext] = useState(m.settings.context);
    const [keepAlive, setKeepAlive] = useState(m.settings.keepAlive ?? DEFAULT_KEEP_ALIVE);
    const settings: LoadSettings = { context, keepAlive };
    const memory = local.state?.memory ?? 0;
    const e = estimate(m, context, memory);
    const size = context ?? m.loadedContext ?? Infinity; // Ollama's own: known only while it is in memory
    const label = context ? fmtContext(context) : "Ollama's own";
    return (
        <div className="space-y-4 text-sm">
            <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                    <label htmlFor="context-length" className="font-medium">
                        Context length
                    </label>
                    <output htmlFor="context-length" className="min-w-24 rounded border px-2 py-0.5 text-right font-mono text-xs">
                        {label}
                    </output>
                </div>
                <input
                    id="context-length"
                    type="range"
                    className="w-full accent-emerald-600"
                    min={0}
                    max={sizes.length - 1}
                    value={Math.max(0, sizes.indexOf(context))}
                    aria-valuetext={label}
                    onChange={(ev) => setContext(sizes[Number(ev.target.value)] ?? null)}
                />
                {m.maxContext && <p className="text-xs text-muted-foreground">Model supports up to {m.maxContext.toLocaleString()} tokens</p>}
                <p className="text-xs text-muted-foreground">A larger context needs more memory.{tools && " Agent work needs 32k or more."}</p>
                {tools && size < 16_384 && <p className="text-xs text-destructive">This context size is too small for agent work: choose 32k or more.</p>}
                {tools && size >= 16_384 && size < 32_768 && <p className="text-xs text-muted-foreground">Small for agent work: 32k or more works better.</p>}
            </div>
            <div className="flex items-center justify-between gap-2">
                <span id="keep-label" className="font-medium">
                    Keep in memory
                </span>
                <Select value={String(keepAlive)} onValueChange={(v) => setKeepAlive(Number(v) as LoadSettings["keepAlive"])}>
                    <SelectTrigger size="sm" aria-labelledby="keep-label">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {KEEP_ALIVE.map((k) => (
                            <SelectItem key={k} value={String(k)}>
                                {KEEP_LABELS[k]}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            <div className="space-y-1 rounded-md border p-2">
                <p className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                        Estimated memory: <span className="font-mono">{fmtBytes(e.bytes)}</span> of {Math.round(memory / 1024 ** 3)} GB RAM
                    </span>
                    {memory > 0 && <Fit fit={e.fit} />}
                </p>
                {!e.whole && <p className="text-xs text-muted-foreground">{m.bytesPerToken ? "Weights only: the size of Ollama's own context isn't known." : "Weights only: what this model's context takes isn't known."}</p>}
            </div>
            {!local.state?.ollama.running && <p className="text-xs text-destructive">Ollama isn't running.</p>}
            <DialogFooter>
                <Button variant="ghost" size="sm" onClick={onClose}>
                    Cancel
                </Button>
                <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                        local.send({ type: "set-model-settings", payload: { name: m.name, settings } });
                        onClose();
                    }}
                >
                    Save
                </Button>
                <Button
                    size="sm"
                    disabled={!local.state?.ollama.running || m.loading || m.inUse}
                    title={m.inUse ? "A task is using it: save now, load it when the task is done" : undefined}
                    onClick={() => {
                        local.load(m.name, settings);
                        onClose();
                    }}
                >
                    Load model
                </Button>
            </DialogFooter>
        </div>
    );
}
