import { useCallback, useContext, useRef } from "react";
import type { AgentId, ModelOption, SessionInfo } from "commons/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Check, CircleAlert, Clock } from "lucide-react";
import { AppContext } from "./context/AppContext";
import { useNotice } from "./CommandMenu";
import { Composer, type ComposerHandle } from "./Composer";
import { DiffPanel } from "./DiffPanel";
import { MessageList } from "./MessageList";
import { ReplyText } from "./ReplyText";
import { RedoConflictDialog, UndoDialog, useTaskMessages, type RunOptions } from "./TaskPanel";
import { findRow, NEW_RUN } from "./chatState";
import type { Chats } from "./useChats";
import { send, fmtTokens, fmtDuration, fmtCost, type EditMode, EDIT_MODES } from "./shared";

// Totals across every response in the session (the server adds them up), plus how full the context is now
function SessionStats({ session }: { session: SessionInfo }) {
    const t = session.totals;
    if (!t.responses) return null;
    const ctx = t.contextTokens != null && t.contextWindow ? { used: t.contextTokens, of: t.contextWindow } : undefined;
    const pct = ctx ? (ctx.used / ctx.of) * 100 : 0;

    return (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Session total</span>
            <span>
                {t.responses} {t.responses === 1 ? "response" : "responses"}
            </span>
            <span className="flex items-center gap-1">
                <Clock className="size-3" />
                {fmtDuration(t.durationMs)}
            </span>
            <span title="Uncached input + cache read + cache write">{fmtTokens(t.inputTokens)} in</span>
            <span>{fmtTokens(t.outputTokens)} out</span>
            {/* Absent if no run reported a cost */}
            {t.costUsd != null && <span title="Estimated cost from the SDK">{fmtCost(t.costUsd)}</span>}
            {ctx && (
                <span className="ml-auto flex items-center gap-2" title={`${ctx.used.toLocaleString()} of ${ctx.of.toLocaleString()} tokens (${pct.toFixed(1)}%)`}>
                    Context {fmtTokens(ctx.used)} / {fmtTokens(ctx.of)}
                    <span className="h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                        {/* At least a sliver, so a small context still shows */}
                        <span className={cn("block h-full rounded-full", pct >= 90 ? "bg-destructive" : pct >= 70 ? "bg-amber-500" : "bg-primary")} style={{ width: `${Math.max(pct, 1)}%` }} />
                    </span>
                </span>
            )}
        </div>
    );
}

// Shown while no chat is open: what to do on the first run
function FirstSteps() {
    const { workspaces } = useContext(AppContext);
    const steps = [
        ["Add a project", "Type a folder's path at the top of the sidebar.", workspaces.length > 0],
        ["Start a session", "Open the project and choose New session, then who runs it.", workspaces.some((w) => w.sessions.length > 0)],
        ["Send a message", "Ask for a change. You approve edits, and every task can be undone.", workspaces.some((w) => w.sessions.some((s) => s.title || s.count > 0))],
    ] as const;
    if (steps.every((s) => s[2])) return <div className="flex flex-1 items-center justify-center text-muted-foreground">Select or create a session</div>;
    return (
        <div className="flex flex-1 items-center justify-center overflow-y-auto p-4">
            <ol className="max-w-sm space-y-4">
                {steps.map(([title, text, done], i) => (
                    <li key={title} className="flex gap-3">
                        <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border text-xs", done && "border-emerald-600 bg-emerald-600 text-white")}>
                            {done ? <Check className="size-3.5" aria-label="done" /> : i + 1}
                        </span>
                        <span>
                            <span className="block text-sm font-medium">{title}</span>
                            <span className="block text-sm text-muted-foreground">{text}</span>
                        </span>
                    </li>
                ))}
            </ol>
        </div>
    );
}

export function Conversation({
    sessionId,
    chats,
    jump,
    models,
    modelFor,
    mode,
    setMode,
    requestSwitch,
}: {
    sessionId: string | null;
    chats: Chats;
    jump?: { sessionId: string; seq: number };
    models: Partial<Record<AgentId, ModelOption[]>>;
    modelFor: Partial<Record<AgentId, string>>; // chosen model per agent (Settings > Defaults)
    mode: EditMode;
    setMode: (mode: EditMode) => void;
    requestSwitch: (agent: AgentId) => void;
}) {
    const { socket, agents } = useContext(AppContext);
    const { state, dispatch } = chats;
    const { notice, closeNotice } = useNotice(socket);
    const { steps, preview, setPreview, conflict, setConflict, diff, setDiff } = useTaskMessages(socket);
    const session = findRow(state, sessionId);
    const chat = session && state.chats[session.id];
    const run = session && (state.runs[session.id] ?? (session.running ? NEW_RUN : undefined));

    // A saved choice that's no longer offered falls back to the SDK default. Each agent has its own list
    const agentModels = (session && models[session.agent]) ?? [];
    const selected = agentModels.find((m) => m.value === (session && modelFor[session.agent])) ?? agentModels[0];
    // Edit modes this agent supports (Codex can't ask before each change)
    const supportedModes = agents.find((a) => a.id === session?.agent)?.capabilities.modes ?? ALL_MODES;
    // The saved default if this agent supports it, else the agent's first mode
    const effectiveMode: EditMode = supportedModes.includes(mode) ? mode : (supportedModes[0] ?? "default");
    const runOptions = useRef<RunOptions>({ mode: effectiveMode });
    runOptions.current = { model: selected && selected.value !== "default" ? selected.value : undefined, mode: effectiveMode };

    const composer = useRef<ComposerHandle>(null);
    const ask = useCallback((quoted: string) => composer.current?.quote(quoted), []);
    const queue = useCallback((id: string, payload?: Parameters<Chats["sendMessage"]>[0]) => dispatch({ type: "queue", sessionId: id, payload }), []);
    const switchRef = useRef(requestSwitch);
    switchRef.current = requestSwitch;
    const askSwitch = useCallback((agent: AgentId) => switchRef.current(agent), []);
    const modeRef = useRef(setMode);
    modeRef.current = setMode;
    const changeMode = useCallback((m: EditMode) => modeRef.current(m), []);

    if (!session) {
        // A chat no project lists has no messages to put its error in
        const refused = sessionId ? state.chats[sessionId]?.failed : undefined;
        return refused ? (
            <p role="alert" className="flex flex-1 items-center justify-center p-4 text-sm break-words text-destructive">
                {refused}
            </p>
        ) : (
            <FirstSteps />
        );
    }
    const failed = Object.entries(state.sends).filter(([, s]) => s.failed && s.payload.sessionId === session.id);
    return (
        <>
            <SessionStats session={session} />
            {chat ? (
                <MessageList
                    key={`list-${session.id}`}
                    session={session}
                    chat={chat}
                    run={run}
                    steps={steps}
                    socket={socket}
                    runOptions={runOptions}
                    jump={jump?.sessionId === session.id ? jump : undefined}
                    more={chats.more}
                    latest={chats.openNewest}
                    onAsk={ask}
                >
                    {failed.length
                        ? failed.map(([id, s]) => (
                              <div key={id} role="alert" className="ml-auto w-fit max-w-[75%]">
                                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm break-words whitespace-pre-wrap">{s.payload.message}</div>
                                  <div className="mt-1 flex flex-wrap items-center justify-end gap-2 text-xs text-destructive">
                                      <CircleAlert className="size-3 shrink-0" />
                                      <span>Not sent: {s.failed}</span>
                                      <Button
                                          size="sm"
                                          variant="outline"
                                          disabled={!!run}
                                          onClick={() => {
                                              if (chats.sendMessage({ ...s.payload, agent: session.agent })) dispatch({ type: "drop-send", requestId: id });
                                          }}
                                      >
                                          Try again
                                      </Button>
                                      <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "drop-send", requestId: id })}>
                                          Dismiss
                                      </Button>
                                  </div>
                              </div>
                          ))
                        : undefined}
                </MessageList>
            ) : (
                <div className="flex flex-1 items-center justify-center text-muted-foreground">Loading...</div>
            )}
            <Composer
                key={`box-${session.id}`}
                ref={composer}
                session={session}
                tasks={chat?.tasks ?? NO_TASKS}
                running={!!run}
                queued={state.queue[session.id]}
                selected={selected}
                mode={effectiveMode}
                supportedModes={supportedModes}
                setMode={changeMode}
                requestSwitch={askSwitch}
                sendMessage={chats.sendMessage}
                queue={queue}
            />
            <Dialog open={!!notice} onOpenChange={(open) => !open && closeNotice()}>
                <DialogContent aria-describedby={undefined} className="flex max-h-[80vh] flex-col">
                    <DialogHeader>
                        <DialogTitle>{notice?.title}</DialogTitle>
                    </DialogHeader>
                    <div className="min-h-0 overflow-y-auto">{notice && <ReplyText text={notice.text} />}</div>
                </DialogContent>
            </Dialog>
            <DiffPanel diff={diff?.sessionId === session.id ? diff : null} onClose={() => setDiff(null)} />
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
                onConfirm={(overwrite) => {
                    if (!preview) return;
                    const { n, step } = preview;
                    send(socket, { type: "undo", payload: { sessionId: session.id, n, ...(step && { step }), ...(overwrite.length && { overwrite }) } });
                    setPreview(null);
                }}
            />
        </>
    );
}

const ALL_MODES = EDIT_MODES.map((m) => m.value);
const NO_TASKS: never[] = [];
