import type { ModelCapability, ModelDownload } from "commons/types";
import { Badge } from "@/components/ui/badge";
import { fmtBytes, percent, timeLeft } from "./localModelsFlow";
import { clean } from "./MarketplaceParts";

// Small parts both tabs of Local models show

const CAPABILITIES: Record<ModelCapability, [string, string]> = {
    tools: ["Tools", "Can use tools: it can read and change files as an agent"],
    vision: ["Vision", "Can read images"],
    thinking: ["Thinking", "Reasons before it answers"],
    embedding: ["Embedding", "Turns text into numbers; not for chat"],
};
export const Capabilities = ({ list }: { list: ModelCapability[] }) => (
    <>
        {list.map((c) => (
            <Badge key={c} variant="outline" title={CAPABILITIES[c][1]}>
                {CAPABILITIES[c][0]}
            </Badge>
        ))}
    </>
);

export const Specs = ({ items }: { items: [string, string | undefined][] }) => (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm lg:grid-cols-3">
        {items.map(
            ([label, value]) =>
                value && (
                    <div key={label} className="min-w-0">
                        <dt className="text-xs text-muted-foreground">{label}</dt>
                        <dd className="break-words">{value}</dd>
                    </div>
                ),
        )}
    </dl>
);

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
                <div className={running ? "h-full bg-primary" : "h-full bg-muted-foreground"} style={{ width: `${pct}%` }} />
            </div>
            <p className="text-xs text-muted-foreground">{parts.filter(Boolean).join(" · ")}</p>
            {d.error && <p className="break-words text-xs text-destructive">{clean(d.error, 500)}</p>}
        </div>
    );
}
