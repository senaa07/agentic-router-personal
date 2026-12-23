import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PermissionRequest, SessionInfo, TaskStep } from "commons/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ArrowDown, Loader2, MessageSquareQuote } from "lucide-react";
import { AppContext } from "./context/AppContext";
import { ReplyRow, ToolRow, UserRow } from "./MessageRows";
import { ReplyText } from "./ReplyText";
import type { Chat, LiveRun } from "./chatState";
import type { RunOptions } from "./TaskPanel";
import { send } from "./shared";

// A tool call the agent is paused on, with Approve/Deny
function ApprovalCard({ request }: { request: PermissionRequest }) {
    const { socket } = useContext(AppContext);
    const answer = (allow: boolean) => send(socket, { type: "permission-response", payload: { requestId: request.requestId, allow } });
    const label = request.name === "ExitPlanMode" ? "Wants to start on this plan" : request.name === "Bash" ? "Wants to run a command" : `Wants to ${request.name.toLowerCase()}`;
    return (
        <div className="mb-3 rounded-md border border-amber-500/50 bg-background p-3">
            <div className="mb-2 text-sm">
                <span className="font-medium">{label}</span>
                {request.file && <code className="ml-2 text-xs break-all text-muted-foreground">{request.file}</code>}
            </div>
            {request.detail && <pre className="mb-2 max-h-48 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">{request.detail}</pre>}
            <div className="flex gap-2">
                <Button size="sm" onClick={() => answer(true)}>
                    Approve
                </Button>
                <Button size="sm" variant="outline" onClick={() => answer(false)}>
                    Deny
                </Button>
            </div>
        </div>
    );
}

function LiveBubble({ run }: { run: LiveRun }) {
    return (
        <div className="w-fit max-w-[85%] rounded-lg bg-muted px-4 py-3">
            {run.approvals.map((a) => (
                <ApprovalCard key={a.requestId} request={a} />
            ))}
            {run.tools.length > 0 && (
                <div className="mb-3 space-y-1 border-b pb-3">
                    {run.tools.map((t, i) => (
                        <ToolRow key={i} tool={t} />
                    ))}
                </div>
            )}
            {run.text && (
                <div className="mb-2">
                    <ReplyText text={run.text} />
                </div>
            )}
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                {run.stopping ? "Stopping..." : run.approvals.length ? "Waiting for your approval..." : "Working..."}
            </div>
        </div>
    );
}

type Props = {
    session: SessionInfo;
    chat: Chat;
    run?: LiveRun;
    steps: Record<string, TaskStep[]>;
    socket: WebSocket | null;
    runOptions: { current: RunOptions };
    jump?: { seq: number }; // scroll to this message once it is there
    more(sessionId: string, side: "before" | "after"): void;
    latest(sessionId: string): void;
    onAsk(quote: string): void;
    children?: ReactNode; // failed and queued messages, after the last one
};

export const MessageList = memo(function MessageList({ session, chat, run, steps, socket, runOptions, jump, more, latest, onAsk, children }: Props) {
    const { agents } = useContext(AppContext);
    const { messages, tasks } = chat;
    const list = useRef<HTMLDivElement>(null);
    const atBottom = useRef(true);
    const anchor = useRef<{ el: Element; top: number }>(null); // the first row in view, and where it was
    const [away, setAway] = useState(false);
    const [marked, setMarked] = useState<number>();
    const jumped = useRef<object>(null);
    const lastTop = useRef(0);
    const newer = useRef(false);
    newer.current = chat.hasNewer;

    const hold = () => {
        const el = list.current;
        if (!el) return;
        // At the bottom the view follows the end: no row to hold, and none to measure on every streamed piece
        if (atBottom.current && !chat.hasNewer) return void (anchor.current = null);
        const from = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll("[data-row]")].find((r) => r.getBoundingClientRect().bottom > from);
        anchor.current = row ? { el: row, top: row.getBoundingClientRect().top } : null;
    };

    // Follows the newest text while at the bottom; else what is being read stays where it is
    useLayoutEffect(() => {
        const el = list.current;
        if (!el) return;
        const target = jump && jumped.current !== jump ? el.querySelector(`[data-seq="${jump.seq}"]`) : null;
        if (target) {
            jumped.current = jump!;
            atBottom.current = false;
            target.scrollIntoView({ block: "center" });
            // Rows skipped by content-visibility get their real height once near the view: aim again
            requestAnimationFrame(() => target.scrollIntoView({ block: "center" }));
            setMarked(jump!.seq);
        } else if (atBottom.current && !chat.hasNewer) {
            el.scrollTop = el.scrollHeight;
        } else if (anchor.current?.el.isConnected) el.scrollTop += anchor.current.el.getBoundingClientRect().top - anchor.current.top;
        hold();
    });

    // Rows skipped by content-visibility get their real height only near the view, code and tables later still: stay at the end meanwhile
    const inner = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const watch = new ResizeObserver(() => {
            const el = list.current;
            if (el && atBottom.current && !newer.current) el.scrollTop = el.scrollHeight;
        });
        watch.observe(inner.current!);
        watch.observe(list.current!); // the window or the text box changed size
        return () => watch.disconnect();
    }, []);

    const stop = useCallback(() => send(socket, { type: "stop-run", payload: { sessionId: session.id } }), [socket, session.id]);

    // "Ask about this": text selected inside an agent reply, and where to show the button
    const [ask, setAsk] = useState<{ text: string; x: number; y: number; below: boolean } | null>(null);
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
        const below = rect.top < 120; // no room above the selection
        setAsk({ text, x: rect.left + rect.width / 2, y: below ? rect.bottom + 6 : rect.top - 6, below });
    };
    // Clicking elsewhere / clearing the selection hides the button
    useEffect(() => {
        const onChange = () => {
            if (!window.getSelection()?.toString().trim()) setAsk(null);
        };
        document.addEventListener("selectionchange", onChange);
        return () => document.removeEventListener("selectionchange", onChange);
    }, []);

    const byMessage = new Map(tasks.map((t) => [t.messageId, t]));
    const newestTask = chat.hasNewer ? undefined : tasks.at(-1)?.n;
    let asked: string | undefined; // the prompt the next answers belong to
    // Only an answer that arrived just now is read out, never the history
    const last = messages.at(-1);
    const announce = last?.role === "assistant" && last.seq === undefined ? last.payload.message.slice(0, 2000) : "";

    return (
        <div className="relative flex min-h-0 flex-1 flex-col">
            <div role="log" className="sr-only">
                {announce}
            </div>
            <div
                ref={list}
                onMouseUp={checkSelection}
                onKeyUp={checkSelection}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
                    // Only a scroll upwards leaves the bottom: rows growing under a still view don't
                    if (below < 40) atBottom.current = true;
                    else if (el.scrollTop < lastTop.current) atBottom.current = false;
                    lastTop.current = el.scrollTop;
                    setAway(below > 400);
                    if (ask) setAsk(null); // the selection moved; the button would float in the wrong spot
                    hold();
                    if (el.scrollTop < 300) more(session.id, "before");
                    if (below < 300) more(session.id, "after");
                }}
                className="flex-1 overflow-y-auto"
            >
                <div ref={inner} className="space-y-3 p-4">
                {chat.hasOlder && (
                    <Button variant="ghost" size="sm" className="mx-auto flex text-muted-foreground" disabled={chat.fetching} onClick={() => more(session.id, "before")}>
                        {chat.fetching ? "Loading..." : "Load older messages"}
                    </Button>
                )}
                {messages.length === 0 && chat.hasNewer && !chat.failed && <p className="text-center text-sm text-muted-foreground">Loading...</p>}
                {chat.failed && (
                    <div role="alert" className="flex items-center justify-center gap-2 text-sm text-destructive">
                        <span className="min-w-0 break-words">{chat.failed}</span>
                        <Button variant="outline" size="sm" onClick={() => latest(session.id)}>
                            Try again
                        </Button>
                    </div>
                )}
                {messages.map((m, i) => {
                    const mark = marked !== undefined && m.seq === marked;
                    if (m.role === "user") {
                        asked = m.id;
                        const task = byMessage.get(m.id);
                        const running = run && i === messages.length - 1 && !chat.hasNewer;
                        return (
                            <UserRow
                                key={m.id}
                                m={m}
                                mark={mark}
                                stop={running ? stop : undefined}
                                stopping={running ? run.stopping : undefined}
                                {...(task && { task, session, socket, runOptions, steps: steps[`${session.id}:${task.n}`], running: !!run, latest: task.n === newestTask })}
                            />
                        );
                    }
                    const command = asked === undefined ? undefined : byMessage.get(asked)?.commandRun;
                    return <ReplyRow key={m.id} m={m} mark={mark} run={command} provider={command && agents.find((a) => a.id === command.provider)?.name} />;
                })}
                {chat.hasNewer && messages.length > 0 && (
                    <Button variant="ghost" size="sm" className="mx-auto flex text-muted-foreground" disabled={chat.fetching} onClick={() => more(session.id, "after")}>
                        Load newer messages
                    </Button>
                )}
                {run && !chat.hasNewer && <LiveBubble run={run} />}
                {/* A card must be answerable while an old page is shown */}
                {run && chat.hasNewer && run.approvals.map((a) => <ApprovalCard key={a.requestId} request={a} />)}
                {children}
                </div>
            </div>
            {(chat.hasNewer || away) && (
                <Button
                    variant="outline"
                    size="sm"
                    className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full shadow-md dark:bg-popover"
                    onClick={() => {
                        atBottom.current = true;
                        setAway(false);
                        setMarked(undefined);
                        if (chat.hasNewer) latest(session.id);
                        else list.current!.scrollTop = list.current!.scrollHeight;
                    }}
                >
                    <ArrowDown /> Jump to latest
                </Button>
            )}
            {ask && (
                <button
                    type="button"
                    // mousedown would otherwise clear the selection before the click lands
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                        onAsk(ask.text);
                        setAsk(null);
                        window.getSelection()?.removeAllRanges();
                    }}
                    style={{ left: ask.x, top: ask.y }}
                    className={cn("fixed z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-md border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-md hover:bg-accent", !ask.below && "-translate-y-full")}
                >
                    <MessageSquareQuote className="size-3.5" />
                    Ask about this
                </button>
            )}
        </div>
    );
});
