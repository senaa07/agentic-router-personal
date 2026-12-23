import type { AgentId, AgentInfo, ModelOption } from "commons/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Check, ChevronDown, Loader2, Settings, Unplug } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { AppContext } from "./context/AppContext";
import { LoadSettingsDialog } from "./LoadSettings";
import { fmtBytes, inMemory, publisher } from "./localModelsFlow";
import { ChatOnly, Tag } from "./ModelInfo";
import { clean } from "./MarketplaceParts";

type Option = { key: string; agent: AgentInfo; model?: ModelOption; more?: boolean; off?: boolean };

// The pill next to the message box, and the dialog with every provider's models behind it
export function ModelLoader({ agent, selected, busy }: {
    agent: AgentId; // the session's provider
    selected?: ModelOption;
    busy: boolean; // a task runs, so the provider can't change
}) {
    const { agents, models, local, chooseModel } = useContext(AppContext);
    const [open, setOpen] = useState(false);
    const [settingsFor, setSettingsFor] = useState<string | null>(null);
    const [filter, setFilter] = useState("");
    const [active, setActive] = useState("");
    const keepFocus = useRef(false); // the choice moves focus elsewhere: don't pull it back to the pill
    const pill = useRef<HTMLButtonElement>(null);
    const list = useRef<HTMLDivElement>(null);

    const installed = local.state?.installed ?? [];
    const chosen = agent === "local" ? installed.find((m) => m.name === selected?.value) : undefined;
    const q = filter.trim().toLowerCase();
    const groups = agents
        .map((a) => {
            const other = a.id !== agent;
            const match = (text: string) => `${a.name} ${text}`.toLowerCase().includes(q);
            const options: Option[] = !a.available
                ? [{ key: a.id, agent: a, off: true }]
                : (models[a.id] ?? []).map((m) => ({ key: `${a.id}:${m.value}`, agent: a, model: m, off: other && busy }));
            const shown = options.filter((o) => match(o.model ? `${o.model.displayName} ${o.model.value} ${o.model.description}` : ""));
            if (a.id === "local") shown.push({ key: "more", agent: a, more: true });
            return { a, other, options: shown };
        })
        .filter((g) => g.options.length);
    const usable = groups.flatMap((g) => g.options).filter((o) => !o.off);
    // The active option follows the filter; without one, the chosen model
    const current = usable.find((o) => o.key === active) ?? (q ? undefined : usable.find((o) => o.key === `${agent}:${selected?.value}`)) ?? usable[0];
    const domId = (key: string) => `model-option-${key}`;
    useEffect(() => {
        if (open && current) document.getElementById(domId(current.key))?.scrollIntoView({ block: "nearest" });
    }, [open, current?.key]);

    const pick = (o: Option) => {
        if (o.off) return;
        keepFocus.current = !!o.more || o.agent.id !== agent;
        setOpen(false);
        if (o.more) location.hash = "#/discover";
        else chooseModel(o.agent.id, o.model!.value);
    };
    const move = (by: number) => {
        const at = usable.findIndex((o) => o.key === current?.key);
        setActive(usable[(at + by + usable.length) % usable.length]?.key ?? "");
    };

    return (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
            {chosen && inMemory(chosen) && (
                <>
                    <Button type="button" size="icon-sm" variant="ghost" disabled={chosen.inUse} aria-label={`Eject ${chosen.name}`} title={chosen.inUse ? "A task is using it" : "Eject from memory"} onClick={() => local.send({ type: "eject-model", payload: { name: chosen.name } })}>
                        <Unplug />
                    </Button>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label={`Load settings of ${chosen.name}`} title="Load settings" onClick={() => setSettingsFor(chosen.name)}>
                        <Settings />
                    </Button>
                </>
            )}
            <Dialog
                open={open}
                onOpenChange={(o) => {
                    setOpen(o);
                    if (!o) return;
                    keepFocus.current = false;
                    setFilter("");
                    setActive("");
                    local.refresh();
                }}
            >
                <DialogTrigger asChild>
                    <Button ref={pill} type="button" variant="outline" size="sm" className="max-w-72 min-w-0 shrink" aria-label={`Model: ${selected?.displayName ?? "none"}. Choose a model`} title={selected?.description}>
                        {chosen?.loading && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden />}
                        {inMemory(chosen) && <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />}
                        <span className="truncate">{selected ? clean(selected.displayName, 100) : models[agent] ? "Choose a model" : "Loading models..."}</span>
                        <ChevronDown />
                    </Button>
                </DialogTrigger>
                <DialogContent
                    aria-describedby={undefined}
                    showCloseButton={false}
                    className="flex max-h-[70vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
                    onCloseAutoFocus={(e) => keepFocus.current && e.preventDefault()}
                >
                    <DialogTitle className="sr-only">Choose a model</DialogTitle>
                    <Input
                        role="combobox"
                        aria-label="Type to filter models"
                        aria-expanded
                        aria-controls="model-list"
                        aria-activedescendant={current && domId(current.key)}
                        autoComplete="off"
                        placeholder="Type to filter..."
                        className="h-11 shrink-0 rounded-none border-0 border-b shadow-none focus-visible:ring-0"
                        value={filter}
                        onChange={(e) => {
                            setFilter(e.target.value);
                            setActive("");
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "ArrowDown") move(1);
                            else if (e.key === "ArrowUp") move(-1);
                            else if (e.key === "Enter" && !e.repeat && current) pick(current);
                            else return;
                            e.preventDefault();
                        }}
                    />
                    <div id="model-list" ref={list} role="listbox" aria-label="Models" className="min-h-0 overflow-y-auto p-1">
                        {groups.map(({ a, other, options }) => (
                            <div key={a.id} role="group" aria-label={a.name}>
                                <div className="px-2 pt-2 pb-1 text-xs text-muted-foreground" aria-hidden>
                                    {a.name}
                                    {a.available && other && busy && " (stop the task to switch)"}
                                </div>
                                {options.map((o) => {
                                    const m = o.model;
                                    const file = a.id === "local" && m ? installed.find((x) => x.name === m.value) : undefined;
                                    const picked = o.key === `${agent}:${selected?.value}`;
                                    return (
                                        <div
                                            key={o.key}
                                            id={domId(o.key)}
                                            role="option"
                                            aria-selected={o.key === current?.key}
                                            aria-disabled={o.off}
                                            onMouseMove={() => !o.off && setActive(o.key)}
                                            onClick={() => pick(o)}
                                            className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm", o.key === current?.key && "bg-accent", o.off && "cursor-default opacity-50")}
                                        >
                                            <Check className={cn("size-3.5 shrink-0", !picked && "invisible")} aria-label={picked ? "chosen" : undefined} aria-hidden={!picked} />
                                            {o.more ? (
                                                <span>Get more models...</span>
                                            ) : !m ? (
                                                <span>{a.reason ?? "Not available"}</span>
                                            ) : file ? (
                                                <>
                                                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                                                        {file.format && <Tag className="font-mono uppercase">{clean(file.format, 20)}</Tag>}
                                                        {file.family && <Tag>{clean(file.family, 60)}</Tag>}
                                                        {file.quantization && <Tag className="font-mono">{clean(file.quantization, 40)}</Tag>}
                                                        <span className="break-all">{clean(m.displayName, 200)}</span>
                                                        {file.params && <span className="font-mono text-xs text-muted-foreground">{clean(file.params, 20)}</span>}
                                                        <ChatOnly model={file} />
                                                    </span>
                                                    {inMemory(file) && (
                                                        <span className="flex items-center gap-1 text-xs">
                                                            <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
                                                            <span className="sr-only">in memory</span>
                                                        </span>
                                                    )}
                                                    <span className="shrink-0 text-xs text-muted-foreground max-sm:hidden">{clean(publisher(file), 40)}</span>
                                                    <span className="shrink-0 font-mono text-xs">{fmtBytes(file.size)}</span>
                                                </>
                                            ) : (
                                                <span className="min-w-0">
                                                    <span className="block break-all">{clean(m.displayName, 200)}</span>
                                                    <span className="block text-xs text-muted-foreground">{clean(m.description, 300)}</span>
                                                </span>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                </DialogContent>
            </Dialog>
            {chosen && !inMemory(chosen) && local.errors[chosen.name] && (
                <p role="alert" className="max-w-60 text-xs break-words text-destructive">
                    {clean(local.errors[chosen.name], 300)}
                </p>
            )}
            <LoadSettingsDialog
                name={settingsFor}
                onClose={() => {
                    setSettingsFor(null);
                    requestAnimationFrame(() => pill.current?.focus());
                }}
            />
        </div>
    );
}
