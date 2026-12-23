import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Brain, Download, Folder, MessageSquare, Settings, Telescope } from "lucide-react";
import { Popover } from "radix-ui";
import { useContext, useEffect, useState } from "react";
import { AppContext } from "./context/AppContext";
import { viewOf, type View } from "./localModelsFlow";
import { Progress } from "./ModelInfo";
import { clean } from "./MarketplaceParts";

// The view is the address, so back and reload work
export function useView(): View {
    const [view, setView] = useState(() => viewOf(location.hash));
    useEffect(() => {
        const hear = () => setView(viewOf(location.hash));
        addEventListener("hashchange", hear);
        return () => removeEventListener("hashchange", hear);
    }, []);
    return view;
}

const item = "relative flex size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none";

// The icon rail at the far left
export function Rail({ view, onSettings }: { view: View; onSettings: (from: HTMLElement) => void }) {
    const links: [View, string, string, typeof Folder][] = [
        ["chat", "#/", "Chat", MessageSquare],
        ["discover", "#/discover", "Discover", Telescope],
        ["models", "#/models", "My Models", Folder],
        ["memory", "#/memory", "Memory", Brain],
    ];
    return (
        <nav aria-label="Views" className="flex w-12 shrink-0 flex-col items-center gap-1 border-r py-2">
            {links.map(([id, href, label, Icon]) => (
                <a key={id} href={href} title={label} aria-label={label} aria-current={view === id ? "page" : undefined} className={cn(item, view === id && "bg-accent text-foreground")}>
                    <Icon className="size-5" aria-hidden />
                </a>
            ))}
            <div className="mt-auto flex flex-col gap-1">
                <Downloads />
                <button type="button" title="Settings" aria-label="Settings" className={item} onClick={(e) => onSettings(e.currentTarget)}>
                    <Settings className="size-5" aria-hidden />
                </button>
            </div>
        </nav>
    );
}

function Downloads() {
    const { local } = useContext(AppContext);
    const downloads = local.state?.downloads ?? [];
    const running = downloads.filter((d) => d.status === "running").length;
    const label = running ? `Downloads, ${running} running` : "Downloads";
    return (
        <Popover.Root>
            <Popover.Trigger title={label} aria-label={label} className={item}>
                <Download className="size-5" aria-hidden />
                {running > 0 && <span className="absolute top-0 right-0 flex size-4 items-center justify-center rounded-full bg-emerald-600 text-[10px] font-medium text-white">{running}</span>}
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content side="right" align="end" sideOffset={8} aria-label="Downloads" className="z-50 max-h-[70vh] w-80 space-y-3 overflow-y-auto rounded-md border bg-popover p-3 text-popover-foreground shadow-md">
                    <h2 className="text-sm font-medium">Downloads</h2>
                    {!downloads.length && <p className="text-xs text-muted-foreground">Nothing is downloading.</p>}
                    {downloads.map((d) => (
                        <div key={d.name} className="space-y-1.5 border-t pt-2">
                            <p className="text-xs font-medium break-all">{clean(d.name, 300)}</p>
                            <Progress download={d} />
                            <div className="flex gap-2">
                                {d.status !== "running" && (
                                    <Button size="sm" variant="outline" disabled={!local.state?.ollama.running} aria-label={`Resume ${d.name}`} onClick={() => local.send({ type: "download-model", payload: { repo: d.repo, tag: d.tag } })}>
                                        Resume
                                    </Button>
                                )}
                                <Button size="sm" variant="ghost" aria-label={`${d.status === "running" ? "Stop" : "Remove"} ${d.name}`} onClick={() => local.send({ type: "cancel-download", payload: { name: d.name } })}>
                                    {d.status === "running" ? "Stop" : "Remove"}
                                </Button>
                            </div>
                        </div>
                    ))}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    );
}
