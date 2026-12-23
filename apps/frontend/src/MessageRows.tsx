import { memo } from "react";
import type { CommandRecord, SessionInfo, Task, TaskStep, ToolUse, Usage } from "commons/types";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { CircleAlert, Clock, Gauge, Square } from "lucide-react";
import { CommandLine } from "./CommandMenu";
import { CopyButton, ReplyText } from "./ReplyText";
import { TaskPanel, type RunOptions } from "./TaskPanel";
import type { Row } from "./chatState";
import { fmtCost, fmtDuration, fmtTokens, inputBreakdown, inputTotal } from "./shared";

function MessageStats({ usage: u }: { usage: Usage }) {
    return (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1" title={`Total ${fmtDuration(u.durationMs)}, of which API ${fmtDuration(u.durationApiMs)}`}>
                <Clock className="size-3" />
                {fmtDuration(u.durationMs)}
            </span>
            <span>
                {u.numTurns} {u.numTurns === 1 ? "turn" : "turns"}
            </span>
            <span title={inputBreakdown(u)}>
                {fmtTokens(inputTotal(u))} in
                {u.cacheReadTokens > 0 && ` (${fmtTokens(u.cacheReadTokens)} cached)`}
            </span>
            <span>{fmtTokens(u.outputTokens)} out</span>
            {/* Measured for local models only */}
            {u.tokensPerSecond != null && (
                <span className="flex items-center gap-1">
                    <Gauge className="size-3" aria-hidden />
                    {u.tokensPerSecond.toFixed(1)} tok/s
                </span>
            )}
            {u.firstTokenMs != null && <span title="Time to the first token">{fmtDuration(u.firstTokenMs)} to first token</span>}
            {/* Not every agent reports cost (Codex doesn't) */}
            {u.costUsd != null && <span title="Estimated cost from the SDK">{fmtCost(u.costUsd)}</span>}
            {u.model && <span>{u.model}</span>}
        </div>
    );
}

export function ToolRow({ tool }: { tool: ToolUse }) {
    return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">tool: {tool.name}</Badge>
            {tool.file && <code className="truncate">{tool.file}</code>}
        </div>
    );
}

// Rows far off screen are skipped by layout and paint
const ROW = "[content-visibility:auto] [contain-intrinsic-size:auto_5rem]";
const found = "rounded-lg ring-2 ring-amber-500";

export type TaskProps = { task: Task; steps?: TaskStep[]; session: SessionInfo; running: boolean; latest: boolean; socket: WebSocket | null; runOptions: { current: RunOptions } };

type UserProps = { m: Row; stop?: () => void; stopping?: boolean; mark: boolean } & Partial<TaskProps>;

export const UserRow = memo(function UserRow({ m, stop, stopping, mark, task, ...t }: UserProps) {
    const text = m.payload.message;
    return (
        <div data-row data-seq={m.seq} className={cn("ml-auto w-fit max-w-[75%]", ROW, mark && found)}>
            <div className="rounded-lg bg-primary px-3 py-2 text-sm break-words whitespace-pre-wrap text-primary-foreground">{text}</div>
            {/* Stop sits under the message that started the running reply */}
            {stop && (
                <button type="button" disabled={stopping} onClick={stop} className="mt-1 ml-auto block px-1 text-xs text-muted-foreground transition-colors hover:text-destructive disabled:hover:text-muted-foreground">
                    {stopping ? "Stopping..." : "Stop"}
                </button>
            )}
            {task && <TaskPanel task={task} {...(t as Omit<TaskProps, "task">)} />}
        </div>
    );
});

export const ReplyRow = memo(function ReplyRow({ m, run, provider, mark }: { m: Extract<Row, { role: "assistant" }>; run?: CommandRecord; provider?: string; mark: boolean }) {
    const { type, message, tools, usage } = m.payload;
    return (
        <div data-row data-seq={m.seq} className={cn("group w-fit max-w-[85%]", ROW, mark && found)}>
            <div className={cn("rounded-lg px-4 py-3", type === "error" ? "border border-destructive/40 bg-destructive/10" : "bg-muted")}>
                {tools?.length ? (
                    <div className="mb-3 space-y-1 border-b pb-3">
                        {tools.map((t, i) => (
                            <ToolRow key={i} tool={t} />
                        ))}
                    </div>
                ) : null}
                {type === "error" ? (
                    <div className="flex gap-2 text-sm text-destructive">
                        <CircleAlert className="mt-0.5 size-4 shrink-0" />
                        <div className="break-words whitespace-pre-wrap">{message}</div>
                    </div>
                ) : (
                    <ReplyText text={message} />
                )}
                {type === "stopped" && (
                    <div className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", message && "mt-2 border-t pt-2")}>
                        <Square className="size-3" />
                        {message ? "Stopped" : "Stopped before any response"}
                    </div>
                )}
            </div>
            {message && <CopyButton label="Copy answer" text={() => message} className="mt-0.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100" />}
            {usage && <MessageStats usage={usage} />}
            {run && <CommandLine run={run} provider={provider ?? run.provider} />}
        </div>
    );
});
