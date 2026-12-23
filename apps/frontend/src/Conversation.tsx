import { AppContext } from "./context/AppContext";
import type { Session, ToolUse, AgentId, ModelOption, PermissionRequest, Usage } from "commons/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { RedoConflictDialog, TaskPanel, UndoDialog, useTaskMessages } from "./TaskPanel";
import { CommandLine, CommandList, runCommand, useCommandMenu, useNotice, useRestoreRefused } from "./CommandMenu";
import { APP_COMMANDS, parseCommand, parseSlash } from "commons/types";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { CircleAlert, Gauge, Clock, Loader2, MessageSquareQuote, Square } from "lucide-react";
import { ModelLoader } from "./ModelLoader";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useContext, useEffect, useRef, useState } from "react";
import { App } from "./App";
import { send, fmtTokens, fmtDuration, fmtCost, inputTotal, inputBreakdown, type LiveRun, type EditMode, NO_ASK_MODE_DESCRIPTIONS, EDIT_MODES } from "./shared";

function MessageStats({ usage: u }: { usage: Usage }) {
    return (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1 text-xs text-muted-foreground">
            <span
                className="flex items-center gap-1"
                title={`Total ${fmtDuration(u.durationMs)}, of which API ${fmtDuration(u.durationApiMs)}`}
            >
                <Clock className="size-3" />
                {fmtDuration(u.durationMs)}
            </span>
            <span>
                {u.numTurns} {u.numTurns === 1 ? "turn" : "turns"}
            </span>
            <span title={inputBreakdown(u)}>
                {fmtTokens(inputTotal(u))} in
                {u.cacheReadTokens > 0 &&
                    ` (${fmtTokens(u.cacheReadTokens)} cached)`}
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
            {u.costUsd != null && (
                <span title="Estimated cost from the SDK">
                    {fmtCost(u.costUsd)}
                </span>
            )}
            {u.model && <span>{u.model}</span>}
        </div>
    );
}

// Totals across every response in the session, plus how full the context is now
function SessionStats({ session }: { session: Session }) {
    const runs = session.messages.flatMap((m) =>
        m.role === "assistant" && m.payload.usage ? [m.payload.usage] : [],
    );
    if (!runs.length) return null;
    const sum = (f: (u: Usage) => number) => runs.reduce((a, u) => a + f(u), 0);
    // Context only grows within a session, so the latest run's size is the current one
    const ctx = runs.findLast(
        (u) => u.contextTokens != null && u.contextWindow,
    );
    const pct = ctx ? (ctx.contextTokens! / ctx.contextWindow!) * 100 : 0;

    return (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Session total</span>
            <span>
                {runs.length} {runs.length === 1 ? "response" : "responses"}
            </span>
            <span className="flex items-center gap-1">
                <Clock className="size-3" />
                {fmtDuration(sum((u) => u.durationMs))}
            </span>
            <span title="Uncached input + cache read + cache write">
                {fmtTokens(sum(inputTotal))} in
            </span>
            <span>{fmtTokens(sum((u) => u.outputTokens))} out</span>
            {/* Sum only runs that reported a cost; hidden if none did */}
            {runs.some((u) => u.costUsd != null) && (
                <span title="Estimated cost from the SDK">
                    {fmtCost(sum((u) => u.costUsd ?? 0))}
                </span>
            )}
            {ctx && (
                <span
                    className="ml-auto flex items-center gap-2"
                    title={`${ctx.contextTokens!.toLocaleString()} of ${ctx.contextWindow!.toLocaleString()} tokens (${pct.toFixed(1)}%)`}
                >
                    Context {fmtTokens(ctx.contextTokens!)} /{" "}
                    {fmtTokens(ctx.contextWindow!)}
                    <span className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                        <span
                            className={cn(
                                "block h-full rounded-full",
                                pct >= 90
                                    ? "bg-destructive"
                                    : pct >= 70
                                      ? "bg-amber-500"
                                      : "bg-primary",
                            )}
                            // At least a sliver, so a small context still shows
                            style={{ width: `${Math.max(pct, 1)}%` }}
                        />
                    </span>
                </span>
            )}
        </div>
    );
}

// A tool call the agent is paused on, with Approve/Deny
function ApprovalCard({ request }: { request: PermissionRequest }) {
    const { socket } = useContext(AppContext);
    const answer = (allow: boolean) =>
        send(socket, {
            type: "permission-response",
            payload: { requestId: request.requestId, allow },
        });
    const label =
        request.name === "ExitPlanMode"
            ? "Wants to start on this plan"
            : request.name === "Bash"
              ? "Wants to run a command"
              : `Wants to ${request.name.toLowerCase()}`;
    return (
        <div className="mb-3 rounded-md border border-amber-500/50 bg-background p-3">
            <div className="mb-2 text-sm">
                <span className="font-medium">{label}</span>
                {request.file && (
                    <code className="ml-2 text-xs text-muted-foreground">
                        {request.file}
                    </code>
                )}
            </div>
            {request.detail && (
                <pre className="mb-2 max-h-48 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">
                    {request.detail}
                </pre>
            )}
            <div className="flex gap-2">
                <Button size="sm" onClick={() => answer(true)}>
                    Approve
                </Button>
                <Button
                    size="sm"
                    variant="outline"
                    onClick={() => answer(false)}
                >
                    Deny
                </Button>
            </div>
        </div>
    );
}

function ReplyText({ text }: { text: string }) {
    return (
        // data-reply: where "Ask about this" selections are allowed
        <div
            data-reply
            className="prose prose-sm max-w-none dark:prose-invert prose-code:before:content-none prose-code:after:content-none"
        >
            <Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown>
        </div>
    );
}

function ToolRow({ tool }: { tool: ToolUse }) {
    return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">tool: {tool.name}</Badge>
            {tool.file && <code className="truncate">{tool.file}</code>}
        </div>
    );
}

export function Conversation({
    sessionId,
    liveRun,
    models,
    modelFor,
    mode,
    setMode,
    requestSwitch,
}: {
    sessionId: string | null;
    liveRun?: LiveRun;
    models: Partial<Record<AgentId, ModelOption[]>>;
    modelFor: Partial<Record<AgentId, string>>; // chosen model per agent (Settings > Defaults)
    mode: EditMode;
    setMode: (mode: EditMode) => void;
    requestSwitch: (agent: AgentId) => void;
}) {
    const { workspaces, socket } = useContext(AppContext);
    const [text, setText] = useState("");
    const remember = useRestoreRefused(socket, setText);
    const { notice, closeNotice } = useNotice(socket);
    const { steps, preview, setPreview, conflict, setConflict } = useTaskMessages(socket);
    const session = workspaces
        .flatMap((w) => w.sessions)
        .find((s) => s.id === sessionId);
    // A saved choice that's no longer offered falls back to the SDK default
    // This session's agent's models (each agent has its own list)
    const agentModels = (session && models[session.agent]) ?? [];
    const model = session ? modelFor[session.agent] : undefined;
    const selected =
        agentModels.find((m) => m.value === model) ?? agentModels[0];
    // Edit modes this agent supports (Codex can't ask before each change)
    const { agents } = useContext(AppContext);
    const agentInfo = agents.find((a) => a.id === session?.agent);
    const supportedModes =
        agentInfo?.capabilities.modes ?? EDIT_MODES.map((m) => m.value);
    // Agents that can't ask (Codex) run modes differently, so describe them accordingly
    const canAsk = supportedModes.includes("default");
    // The saved default if this agent supports it, else the agent's first mode
    const effectiveMode: EditMode = supportedModes.includes(mode)
        ? mode
        : (supportedModes[0] ?? "default");

    // The provider's own commands: the skills list, asked for again when the session or its provider changes
    const { skillLists, skillAgents } = useContext(AppContext);
    const sessionSkills = session && skillAgents[session.id] === session.agent ? skillLists[session.id] : undefined; // a late list of the old provider isn't the new one's
    useEffect(() => {
        if (session) send(socket, { type: "list-skills", payload: { sessionId: session.id } });
    }, [session?.id, session?.agent]);
    const menu = useCommandMenu(text, setText, !!liveRun, sessionSkills ?? null, agentInfo?.name ?? "", session?.agent ?? "");

    // Follow new text as it streams, unless the user scrolled up to read
    const listRef = useRef<HTMLDivElement>(null);
    const atBottom = useRef(true);
    useEffect(() => {
        const el = listRef.current;
        if (el && atBottom.current) el.scrollTop = el.scrollHeight;
    });

    // "Ask about this": text selected inside an agent reply, and where to show the button
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const [ask, setAsk] = useState<{
        text: string;
        x: number;
        y: number;
        below: boolean; // no room above the selection (near the top of the list)
    } | null>(null);
    const checkSelection = () => {
        const sel = window.getSelection();
        const text = sel?.toString().trim();
        if (!sel || !text || !sel.rangeCount) return setAsk(null);
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        const el = node instanceof Element ? node : node.parentElement;
        // Only within a single reply; not user messages, stats or across bubbles
        if (!el?.closest("[data-reply]")) return setAsk(null);
        const rect = range.getBoundingClientRect();
        const below = rect.top < 120;
        setAsk({
            text,
            x: rect.left + rect.width / 2,
            y: below ? rect.bottom + 6 : rect.top - 6,
            below,
        });
    };
    // Clicking elsewhere / clearing the selection hides the button
    useEffect(() => {
        const onChange = () => {
            if (!window.getSelection()?.toString().trim()) setAsk(null);
        };
        document.addEventListener("selectionchange", onChange);
        return () => document.removeEventListener("selectionchange", onChange);
    }, []);
    const askAbout = () => {
        if (!ask) return;
        // Quoted as Markdown, then a blank line for the user's question
        const quote = ask.text
            .split("\n")
            .map((line) => `> ${line}`.trimEnd())
            .join("\n");
        setText((t) => `${quote}\n\n${t}`);
        setAsk(null);
        window.getSelection()?.removeAllRanges();
        requestAnimationFrame(() => {
            const input = inputRef.current;
            if (!input) return;
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
        });
    };

    if (!session) {
        return (
            <div className="flex flex-1 items-center justify-center text-muted-foreground">
                Select or create a session
            </div>
        );
    }
    return (
        <>
            <SessionStats session={session} />
            {ask && (
                <button
                    type="button"
                    // mousedown would otherwise clear the selection before the click lands
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={askAbout}
                    style={{ left: ask.x, top: ask.y }}
                    className={cn(
                        "fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-md border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-md hover:bg-accent",
                        !ask.below && "-translate-y-full",
                    )}
                >
                    <MessageSquareQuote className="size-3.5" />
                    Ask about this
                </button>
            )}
            <div
                ref={listRef}
                onMouseUp={checkSelection}
                onKeyUp={checkSelection}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    atBottom.current =
                        el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                    setAsk(null); // the selection moved; the button would float in the wrong spot
                }}
                className="flex-1 space-y-3 overflow-y-auto p-4"
            >
                {session.messages.map((m, i) =>
                    m.role === "user" ? (
                        <div key={m.id} className="ml-auto w-fit max-w-[75%]">
                            <div className="rounded-lg bg-primary px-3 py-2 text-sm whitespace-pre-wrap text-primary-foreground">
                                {m.payload.message}
                            </div>
                            {/* Stop sits under the message that started the running reply */}
                            {liveRun && i === session.messages.length - 1 && (
                                <button
                                    type="button"
                                    disabled={liveRun.stopping}
                                    onClick={() =>
                                        send(socket, {
                                            type: "stop-run",
                                            payload: { sessionId: session.id },
                                        })
                                    }
                                    className="mt-1 ml-auto block px-1 text-xs text-muted-foreground transition-colors hover:text-destructive disabled:hover:text-muted-foreground"
                                >
                                    {liveRun.stopping ? "Stopping..." : "Stop"}
                                </button>
                            )}
                            {(() => {
                                const task = session.tasks.find((t) => t.messageId === m.id);
                                return (
                                    task && (
                                        <TaskPanel
                                            session={session}
                                            task={task}
                                            steps={steps[`${session.id}:${task.n}`]}
                                            running={!!liveRun}
                                            socket={socket}
                                            runOptions={{
                                                model: selected && selected.value !== "default" ? selected.value : undefined,
                                                mode: effectiveMode,
                                            }}
                                        />
                                    )
                                );
                            })()}
                        </div>
                    ) : (
                        <div key={m.id} className="w-fit max-w-[85%]">
                            <div
                                className={cn(
                                    "rounded-lg px-4 py-3",
                                    m.payload.type === "error"
                                        ? "border border-destructive/40 bg-destructive/10"
                                        : "bg-muted",
                                )}
                            >
                                {m.payload.tools?.length ? (
                                    <div className="mb-3 space-y-1 border-b pb-3">
                                        {m.payload.tools.map((t, i) => (
                                            <ToolRow key={i} tool={t} />
                                        ))}
                                    </div>
                                ) : null}
                                {m.payload.type === "error" ? (
                                    <div className="flex gap-2 text-sm text-destructive">
                                        <CircleAlert className="mt-0.5 size-4 shrink-0" />
                                        <div className="whitespace-pre-wrap">
                                            {m.payload.message}
                                        </div>
                                    </div>
                                ) : (
                                    <ReplyText text={m.payload.message} />
                                )}
                                {m.payload.type === "stopped" && (
                                    <div
                                        className={cn(
                                            "flex items-center gap-1.5 text-xs text-muted-foreground",
                                            m.payload.message &&
                                                "mt-2 border-t pt-2",
                                        )}
                                    >
                                        <Square className="size-3" />
                                        {m.payload.message
                                            ? "Stopped"
                                            : "Stopped before any response"}
                                    </div>
                                )}
                            </div>
                            {m.payload.usage && (
                                <MessageStats usage={m.payload.usage} />
                            )}
                            {(() => {
                                const asked = session.messages.slice(0, i).findLast((x) => x.role === "user");
                                const run = session.tasks.find((t) => t.messageId === asked?.id)?.commandRun;
                                return run && <CommandLine run={run} provider={agents.find((a) => a.id === run.provider)?.name ?? run.provider} />;
                            })()}
                        </div>
                    ),
                )}
                {liveRun && (
                    <div className="w-fit max-w-[85%] rounded-lg bg-muted px-4 py-3">
                        {liveRun.approvals.map((a) => (
                            <ApprovalCard key={a.requestId} request={a} />
                        ))}
                        {liveRun.tools.length > 0 && (
                            <div className="mb-3 space-y-1 border-b pb-3">
                                {liveRun.tools.map((t, i) => (
                                    <ToolRow key={i} tool={t} />
                                ))}
                            </div>
                        )}
                        {liveRun.text && (
                            <div className="mb-2">
                                <ReplyText text={liveRun.text} />
                            </div>
                        )}
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin" />
                            {liveRun.stopping
                                ? "Stopping..."
                                : liveRun.approvals.length
                                  ? "Waiting for your approval..."
                                  : "Working..."}
                        </div>
                    </div>
                )}
            </div>
            <form
                className="relative flex flex-wrap items-center gap-2 border-t p-3"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (!text.trim()) return;
                    // A command of ours is handled here; any other text goes to the agent as typed
                    const handled = runCommand(text, {
                        socket,
                        session,
                        agents,
                        running: !!liveRun,
                        runOptions: { model: selected && selected.value !== "default" ? selected.value : undefined, mode: effectiveMode },
                        requestSwitch,
                        skills: sessionSkills ?? null,
                    });
                    if (handled !== "send") {
                        if (handled) {
                            remember(text);
                            setText("");
                        }
                        return;
                    }
                    if (liveRun) return;
                    const sent = send(socket, {
                        type: "add-message",
                        payload: {
                            sessionId: session.id,
                            message: text,
                            // Not one of the app's own: the server resolves it for this provider
                            ...(parseSlash(text) && !APP_COMMANDS.includes(parseSlash(text)!.name) && { command: parseSlash(text)!.name }),
                            agent: session.agent,
                            // "default" = let the SDK pick, same as not passing one
                            model:
                                selected && selected.value !== "default"
                                    ? selected.value
                                    : undefined,
                            mode: effectiveMode,
                        },
                    });
                    if (sent) {
                        remember(text);
                        setText("");
                    }
                }}
            >
                {menu.open && <CommandList matches={menu.matches} active={menu.active} onPick={menu.pick} />}
                {/* Typing stays enabled during a run; only sending waits (the server allows one run per session).
                    Multi-line so dropped Markdown prompts keep their line breaks; Enter sends, Shift+Enter is a newline */}
                <Textarea
                    ref={inputRef}
                    rows={1}
                    className="max-h-48 min-h-9 basis-full resize-none py-1.5"
                    placeholder={
                        liveRun
                            ? "Agent is working... you can send when it finishes, or type /stop"
                            : "Send a message... or type / for commands"
                    }
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    {...menu.inputProps}
                    onKeyDown={(e) => {
                        if (menu.onKeyDown(e)) return;
                        if (
                            e.key === "Enter" &&
                            !e.shiftKey &&
                            !e.nativeEvent.isComposing
                        ) {
                            e.preventDefault();
                            e.currentTarget.form?.requestSubmit();
                        }
                    }}
                />
                <ModelLoader agent={session.agent} selected={selected} busy={!!liveRun} />
                <Select
                    value={effectiveMode}
                    onValueChange={(v) => setMode(v as EditMode)}
                >
                    <SelectTrigger size="sm" className="ml-auto shrink-0" aria-label="Edit mode">
                        <SelectValue>
                            {
                                EDIT_MODES.find(
                                    (m) => m.value === effectiveMode,
                                )?.label
                            }
                        </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        {EDIT_MODES.map((m) => {
                            const supported = supportedModes.includes(m.value);
                            return (
                                <SelectItem
                                    key={m.value}
                                    value={m.value}
                                    disabled={!supported}
                                >
                                    <div className="flex flex-col">
                                        <span>{m.label}</span>
                                        <span className="text-xs text-muted-foreground">
                                            {!supported
                                                ? `Not supported by ${agentInfo?.name}: it can't ask before each change`
                                                : canAsk
                                                  ? m.description
                                                  : NO_ASK_MODE_DESCRIPTIONS[
                                                        m.value
                                                    ]}
                                        </span>
                                    </div>
                                </SelectItem>
                            );
                        })}
                    </SelectContent>
                </Select>
                <Button type="submit" size="sm" disabled={!text.trim() || (!!liveRun && parseCommand(text)?.name !== "stop")}>
                    Send
                </Button>
            </form>
            <Dialog open={!!notice} onOpenChange={(open) => !open && closeNotice()}>
                <DialogContent aria-describedby={undefined} className="flex max-h-[80vh] flex-col">
                    <DialogHeader>
                        <DialogTitle>{notice?.title}</DialogTitle>
                    </DialogHeader>
                    <div className="min-h-0 overflow-y-auto">{notice && <ReplyText text={notice.text} />}</div>
                </DialogContent>
            </Dialog>
            <RedoConflictDialog
                conflict={conflict?.sessionId === session.id ? conflict : null}
                onClose={() => setConflict(null)}
                onConfirm={() => {
                    send(socket, { type: "redo", payload: { sessionId: session.id, force: true } });
                    setConflict(null);
                }}
            />
            <UndoDialog
                preview={preview?.sessionId === session.id ? preview : null}
                onClose={() => setPreview(null)}
                onConfirm={() => {
                    if (!preview) return;
                    const { n, step } = preview;
                    send(socket, { type: "undo", payload: { sessionId: session.id, n, ...(step && { step }) } });
                    setPreview(null);
                }}
            />
        </>
    );
}

export default App;
