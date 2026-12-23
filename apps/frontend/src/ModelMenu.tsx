import type { AgentId, AgentInfo, ModelOption } from "commons/types";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Fragment } from "react";
import { clean } from "./MarketplaceParts";

const MORE = "more";

// The model menu next to the message box: every provider's models, grouped
export function ModelMenu({ agents, models, agent, selected, busy, onChoose, onMore }: {
    agents: AgentInfo[];
    models: Partial<Record<AgentId, ModelOption[]>>;
    agent: AgentId; // the session's provider
    selected?: ModelOption;
    busy: boolean; // a task runs, so the provider can't change
    onChoose: (agent: AgentId, model: string) => void;
    onMore: () => void;
}) {
    return (
        // An item's value names its provider too: two providers can both have a "default"
        <Select
            value={selected ? `${agent}:${selected.value}` : ""}
            onValueChange={(v) => {
                const at = v.indexOf(":");
                if (v === MORE) onMore();
                else onChoose(v.slice(0, at) as AgentId, v.slice(at + 1));
            }}
        >
            <SelectTrigger className="max-w-64 shrink-0" aria-label="Model" title={selected?.description}>
                <SelectValue placeholder={models[agent] ? "No model" : "Loading models..."}>{selected && clean(selected.displayName, 100)}</SelectValue>
            </SelectTrigger>
            <SelectContent className="max-h-[min(28rem,var(--radix-select-content-available-height))] max-w-sm">
                {agents.map((a, i) => {
                    const other = a.id !== agent;
                    return (
                        <Fragment key={a.id}>
                            {i > 0 && <SelectSeparator />}
                            <SelectGroup>
                                <SelectLabel>
                                    {a.name}
                                    {a.available && other && busy && " (stop the task to switch)"}
                                </SelectLabel>
                                {!a.available && (
                                    <SelectItem value={`${a.id}:`} disabled>
                                        <span className="whitespace-normal">{a.reason ?? "Not available"}</span>
                                    </SelectItem>
                                )}
                                {a.available &&
                                    (models[a.id] ?? []).map((m) => (
                                        <SelectItem key={m.value} value={`${a.id}:${m.value}`} disabled={other && busy}>
                                            <div className="flex flex-col">
                                                <span className="break-all">{clean(m.displayName, 200)}</span>
                                                <span className="text-xs text-muted-foreground">{clean(m.description, 300)}</span>
                                            </div>
                                        </SelectItem>
                                    ))}
                                {a.id === "local" && <SelectItem value={MORE}>Get more models...</SelectItem>}
                            </SelectGroup>
                        </Fragment>
                    );
                })}
            </SelectContent>
        </Select>
    );
}
