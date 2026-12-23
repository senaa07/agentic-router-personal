import type { ModelCapability, ModelDownload, ModelFit } from "commons/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { CircleAlert, CircleCheck, TriangleAlert } from "lucide-react";
import { fmtBytes, percent, timeLeft } from "./localModelsFlow";
import { clean } from "./MarketplaceParts";

// Small parts the model pages share

const CAPABILITIES: Record<ModelCapability, [string, string]> = {
    tools: ["Tools", "Can use tools: it can read and change files as an agent"],
    vision: ["Vision", "Can read images"],
    thinking: ["Thinking", "Reasons before it answers"],
    embedding: ["Embedding", "Turns text into numbers; not for chat"],
};
export const Tag = ({ children, title, className }: { children: React.ReactNode; title?: string; className?: string }) => (
    <Badge variant="outline" title={title} className={cn("rounded px-1.5 py-0 text-[11px] font-normal", className)}>
        {children}
    </Badge>
);
export const Capabilities = ({ list }: { list: ModelCapability[] }) => (
    <>
        {list.map((c) => (
            <Tag key={c} title={CAPABILITIES[c][1]}>
                {CAPABILITIES[c][0]}
            </Tag>
        ))}
    </>
);
export const ChatOnly = ({ model: m }: { model: { chat: boolean; capabilities: ModelCapability[] } }) =>
    m.chat && !m.capabilities.includes("tools") ? <Tag title="Can't use tools, so it can't work on your files">Chat only</Tag> : null;

const FIT: Record<ModelFit, [string, string, typeof CircleCheck, string?]> = {
    good: ["Runs well", "text-emerald-600 dark:text-emerald-400", CircleCheck],
    tight: ["Tight", "text-amber-600 dark:text-amber-400", TriangleAlert],
    "too-big": ["Too big", "text-destructive", CircleAlert, "Too big for this computer"],
};
export function Fit({ fit }: { fit: ModelFit }) {
    const [text, color, Icon, title] = FIT[fit];
    return (
        <span className={cn("inline-flex items-center gap-1 text-xs whitespace-nowrap", color)} title={title}>
            <Icon className="size-3.5 shrink-0" aria-hidden /> {text}
        </span>
    );
}

// Progress bar with done/total, speed and time left
export function Progress({ download: d }: { download: ModelDownload }) {
    const running = d.status === "running";
    const pct = percent(d);
    const parts = [
        d.status === "stopped" ? "Stopped" : d.status === "failed" ? "Failed" : clean(d.phase, 60) || "Downloading",
        d.total ? `${fmtBytes(d.done)} of ${fmtBytes(d.total)} (${pct}%)` : "",
        running && d.speed ? `${fmtBytes(d.speed)}/s` : "",
        running ? timeLeft(d) : "",
    ];
    return (
        <div className="space-y-1">
            <div role="progressbar" aria-label={`Download of ${d.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className={running ? "h-full bg-emerald-600" : "h-full bg-muted-foreground"} style={{ width: `${pct}%` }} />
            </div>
            <p className="text-xs text-muted-foreground">{parts.filter(Boolean).join(" · ")}</p>
            {d.error && <p className="text-xs break-words text-destructive">{clean(d.error, 500)}</p>}
        </div>
    );
}
