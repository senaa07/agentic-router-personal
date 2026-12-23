import { useContext, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Bot, ChevronDown } from "lucide-react";
import type {
    AgentInfo,
    IncomingMessgageType,
    OutgoingMessageType,
    SessionInfo,
    Task,
    TaskStep,
    UndoPreview,
} from "commons/types";
import { AppContext } from "./context/AppContext";
import type { PendingModel } from "./localModelsFlow";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import type { TaskDiff } from "./DiffPanel";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

// Same as App.tsx's send; App imports this file, so it can't be shared from there
// The last text the composer sent, so a refused send can put it back. A message sent from anywhere else (a button, a command) clears it.
export const lastComposerText = { current: "" };

export function send(socket: WebSocket | null, msg: IncomingMessgageType): boolean {
    if (msg.type === "add-message") lastComposerText.current = "";
    if (socket?.readyState !== WebSocket.OPEN) {
        toast.error("Not connected to the server. Try again once it reconnects.");
        return false;
    }
    socket.send(JSON.stringify(msg));
    return true;
}

// The replies to list-steps and undo-preview, kept apart from App's own message handling
export function useTaskMessages(socket: WebSocket | null) {
    const [steps, setSteps] = useState<Record<string, TaskStep[]>>({});
    const [preview, setPreview] = useState<UndoPreview | null>(null);
    const [conflict, setConflict] = useState<{ sessionId: string; files: string[] } | null>(null);
    const [diff, setDiff] = useState<TaskDiff | null>(null);
    useEffect(() => {
        if (!socket) return;
        const onMessage = (event: MessageEvent) => {
            let data: OutgoingMessageType;
            try {
                data = JSON.parse(event.data);
            } catch {
                return; // App already reports it
            }
            if (data.type === "task-steps") {
                const { sessionId, n, steps } = data.payload;
                setSteps((all) => ({ ...all, [`${sessionId}:${n}`]: steps }));
            }
            if (data.type === "undo-preview") setPreview(data.payload);
            if (data.type === "redo-conflict") setConflict(data.payload);
            if (data.type === "task-diff") setDiff(data.payload);
        };
        socket.addEventListener("message", onMessage);
        return () => socket.removeEventListener("message", onMessage);
    }, [socket]);
    return { steps, preview, setPreview, conflict, setConflict, diff, setDiff };
}

export type RunOptions = { model?: string; mode: "default" | "acceptEdits" | "plan" }; // what a message from the composer would send

// What the buttons do; the typed /continue, /undo and /redo call the same
export const continueTask = (socket: WebSocket | null, session: SessionInfo, n: number, runOptions: RunOptions) =>
    send(socket, { type: "add-message", payload: { sessionId: session.id, message: "Continue", continues: n, agent: session.agent, ...runOptions } });
export const previewUndo = (socket: WebSocket | null, sessionId: string, n: number, step?: number) =>
    send(socket, { type: "undo-preview", payload: { sessionId, n, ...(step && { step }) } });
export const redoSession = (socket: WebSocket | null, sessionId: string) => send(socket, { type: "redo", payload: { sessionId } });

const STATUS_VARIANT = {
    running: "secondary",
    done: "outline",
    interrupted: "destructive",
    undone: "secondary",
} as const;

export function TaskPanel({
    session,
    task,
    steps,
    running,
    latest,
    socket,
    runOptions,
}: {
    session: SessionInfo;
    task: Task;
    steps?: TaskStep[];
    running: boolean;
    latest: boolean; // the newest task of the chat
    socket: WebSocket | null;
    runOptions: { current: RunOptions }; // a ref: a changed choice must not redraw every task
}) {
    const [open, setOpen] = useState(false);
    const undone = task.status === "undone";
    const busy = running || task.status === "running";
    const doneTodos = task.todos.filter((t) => t.done).length;
    // Kept fresh while open: an undo, a redo or the end of the task changes which steps count
    useEffect(() => {
        if (open) send(socket, { type: "list-steps", payload: { sessionId: session.id, n: task.n } });
    }, [open, task.status, task.undoneFrom]);
    const preview = (step?: number) => previewUndo(socket, session.id, task.n, step);

    return (
        <div className="mt-1 ml-auto w-fit max-w-full text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center justify-end gap-2">
                <Badge variant="outline">{task.agent}</Badge>
                <Badge variant={STATUS_VARIANT[task.status]}>
                    {task.status}
                    {task.status === "interrupted" && task.reason ? `: ${task.reason}` : ""}
                    {task.status === "interrupted" && task.undoneFrom ? ` (undone from step ${task.undoneFrom})` : ""}
                </Badge>
                {(task.status === "done" || task.status === "interrupted") && task.changedFiles === 0 && <span title="Files the app doesn't track, such as .env, build output and what .gitignore hides, are not counted.">no file changes recorded</span>}
                {task.todos.length > 0 && (
                    <span>
                        {doneTodos} of {task.todos.length}
                    </span>
                )}
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                >
                    {open ? "Hide steps" : "Steps"}
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={task.status === "running"} onClick={() => send(socket, { type: "task-diff", payload: { sessionId: session.id, n: task.n } })}>
                    Diff
                </Button>
                {session.continuable === task.n && (
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => continueTask(socket, session, task.n, runOptions.current)}
                    >
                        Continue
                    </Button>
                )}
                {!undone && (
                    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => preview()}>
                        Undo
                    </Button>
                )}
                {latest && session.canRedo && (
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => redoSession(socket, session.id)}
                    >
                        Redo
                    </Button>
                )}
            </div>
            {open && (
                <ol className="mt-2 space-y-1">
                    {steps === undefined ? (
                        <li>Loading steps...</li>
                    ) : steps.length === 0 ? (
                        <li>{undone ? "All steps were undone." : "No steps recorded."}</li>
                    ) : (
                        steps.map((s) => {
                            const added = s.files.reduce((n, f) => n + f.added, 0);
                            const removed = s.files.reduce((n, f) => n + f.removed, 0);
                            return (
                                <li key={s.n} className="flex flex-wrap items-center justify-end gap-2">
                                    <span>
                                        {s.n}. {s.name}
                                    </span>
                                    {(s.command ?? s.file) && <code className="max-w-60 truncate">{s.command ?? s.file}</code>}
                                    {s.exitCode ? <span>exit {s.exitCode}</span> : !s.ok && <span>failed</span>}
                                    {s.files.length > 0 && <span>+{added}/-{removed}</span>}
                                    {!undone && (
                                        <Button type="button" variant="link" size="sm" disabled={busy} onClick={() => preview(s.n)}>
                                            Undo from here
                                        </Button>
                                    )}
                                </li>
                            );
                        })
                    )}
                </ol>
            )}
        </div>
    );
}

const ACTIONS = { restore: "put back", merge: "only this chat's lines go", conflict: "conflict: left as it is" } as const;

// The other chats' tasks that also changed a file
function Others({ list }: { list: UndoPreview["files"][number]["others"] }) {
    if (!list?.length) return null;
    return <p className="text-xs text-muted-foreground">Also changed by {list.map((o) => `"${o.label}" (task ${o.n})`).join(", ")}</p>;
}

export function UndoDialog({
    preview,
    onConfirm,
    onClose,
}: {
    preview: UndoPreview | null;
    onConfirm(overwrite: string[]): void;
    onClose(): void;
}) {
    // Conflicts are off unless ticked
    const [overwrite, setOverwrite] = useState<string[]>([]);
    useEffect(() => setOverwrite([]), [preview]);
    const files = preview?.files ?? [];
    // Unsure ones share one tick. One with a conflict is listed by itself: its tick also takes another chat's lines
    const grouped = files.filter((f) => f.unsure && f.action !== "conflict");
    const unsure = grouped.map((f) => f.path);
    const unsureTicked = unsure.every((p) => overwrite.includes(p));
    const nothing = files.length > 0 && files.every((f) => (f.unsure || f.action === "conflict") && !overwrite.includes(f.path));
    const tick = (paths: string[], on: boolean) => setOverwrite((o) => (on ? [...o, ...paths] : o.filter((p) => !paths.includes(p))));
    return (
        <AlertDialog open={!!preview} onOpenChange={(open) => !open && onClose()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        Undo {preview?.step ? `task ${preview.n} from step ${preview.step}` : `task ${preview?.n}`}?
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        This takes back the task's changes to these files. The conversation stays. You can redo this until the next message.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="max-h-[50vh] space-y-2 overflow-y-auto text-sm">
                    {files.filter((f) => !grouped.includes(f)).map((f) => (
                        <li key={f.path} className="space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                                <code className="min-w-0 break-all">{f.path}</code>
                                <Badge variant={f.action === "conflict" ? "destructive" : "secondary"}>{f.action ? ACTIONS[f.action] : f.changedSince ? "changed since" : ACTIONS.restore}</Badge>
                            </div>
                            <Others list={f.others} />
                            {f.unsure && <p className="text-xs">Changed while a command ran: may include your own edits.</p>}
                            {f.action === "conflict" && (
                                <label className="flex items-center gap-2 text-xs">
                                    <input
                                        type="checkbox"
                                        className="accent-destructive"
                                        checked={overwrite.includes(f.path)}
                                        onChange={(e) => tick([f.path], e.target.checked)}
                                    />
                                    Overwrite anyway (the later changes in this file are lost)
                                </label>
                            )}
                        </li>
                    ))}
                    {unsure.length > 0 && (
                        <li className="space-y-1 rounded-md border border-amber-500/50 p-2">
                            <p className="text-xs">These files were changed while a command ran and may include your own edits.</p>
                            {grouped.map((f) => (
                                <div key={f.path}>
                                    <code className="block break-all">{f.path}</code>
                                    <Others list={f.others} />
                                </div>
                            ))}
                            <label className="flex items-center gap-2 text-xs">
                                <input type="checkbox" className="accent-destructive" checked={unsureTicked} onChange={(e) => tick(unsure, e.target.checked)} />
                                Undo these too
                            </label>
                        </li>
                    )}
                </ul>
                {nothing && (
                    <p role="status" className="text-sm text-muted-foreground">
                        Nothing would be undone: every file is left as it is unless you tick it.
                    </p>
                )}
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" disabled={nothing} onClick={() => onConfirm(overwrite)}>
                        Undo
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

export function RedoConflictDialog({
    conflict,
    onConfirm,
    onClose,
}: {
    conflict: { files: string[] } | null;
    onConfirm(): void;
    onClose(): void;
}) {
    return (
        <AlertDialog open={!!conflict} onOpenChange={(open) => !open && onClose()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Redo over newer changes?</AlertDialogTitle>
                    <AlertDialogDescription>These files changed since the undo. Redo will overwrite them:</AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="max-h-[50vh] space-y-1 overflow-y-auto text-sm">
                    {conflict?.files.map((f) => (
                        <li key={f}>
                            <code className="truncate">{f}</code>
                        </li>
                    ))}
                </ul>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={onConfirm}>
                        Redo anyway
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

// A menu keeps focus until its close animation ends; a dialog opened before that loses
// focus to <body>. So menu items queue the dialog (openAfterMenu), and it opens once the
// menu is gone (runAfterMenu, as the menu content's onCloseAutoFocus).
export function useAfterMenu() {
    const afterMenu = useRef<(() => void) | null>(null);
    return {
        openAfterMenu: (open: () => void) => {
            afterMenu.current = open;
        },
        runAfterMenu: (e: Event) => {
            if (!afterMenu.current) return; // nothing queued: focus goes back to the trigger
            e.preventDefault(); // a dialog follows, so don't refocus the trigger
            afterMenu.current();
            afterMenu.current = null;
        },
    };
}

// What to warn about before switching from one provider to another; no lines, no dialog.
// use: what this session relies on that the new provider may ignore
export function switchLines(
    from: AgentInfo,
    to: AgentInfo,
    mode: string,
    ran: string[],
    modeLabel: (mode: string) => string,
    use: { limits: boolean; skills: boolean } = { limits: false, skills: false },
): string[] {
    const effective = (a: AgentInfo) => (a.capabilities.modes.includes(mode as never) ? mode : (a.capabilities.modes[0] ?? "default"));
    const cur = effective(from);
    const asks = (a: AgentInfo) => a.capabilities.modes.includes("default");
    const loses = asks(from) && !asks(to);
    const only = new Set(ran);
    const first = only.size === 1 && !only.has(to.id);
    // ponytail: only Claude and local models apply the limits (Codex has none in its SDK); update this if another adapter does
    const ignored = [use.limits && to.id !== "claude" && to.id !== "local" && "the turn and budget limits", use.skills && !to.capabilities.skillFilter && "the skills you chose"].filter(Boolean);
    return [
        first &&
            `${to.name} will receive a summary of this session and the project memory. It can also open this session's step logs, which include command output.`,
        first && ignored.length > 0 && `${to.name} ignores ${ignored.join(" and ")} for this session.`,
        cur === "default" && !asks(to) && `${to.name} can't ask before each change. It will run in "${modeLabel(effective(to))}" mode.`,
        // Claude asks before every command in default and acceptEdits; Codex's sandbox (workspace-write, approvalPolicy never) doesn't
        (cur === "acceptEdits" || cur === "default") && loses &&
            `${to.name} runs commands without asking in this mode. Its sandbox limits file changes to the project folder and the project memory.`,
        cur === "plan" && loses && `${to.name} can run read-only commands without asking in this mode.`,
        !asks(to) && `${to.name} can read files outside the project.`,
    ].filter(Boolean) as string[];
}

// A switch asked for elsewhere; with a model when one of that provider was chosen
export type SwitchRequest = { agent: AgentInfo["id"]; model?: string };

// The header's provider name as a picker. Same mode rule as the composer: keep the mode if the new provider supports it, else its first.
export function ProviderPicker({
    session,
    tasks,
    agents,
    mode,
    running,
    socket,
    modeLabel,
    request,
    onRequestDone,
    onModelSwitch,
}: {
    session: SessionInfo;
    tasks: Task[]; // the loaded ones
    agents: AgentInfo[];
    mode: string; // the saved default mode
    running: boolean;
    socket: WebSocket | null;
    modeLabel(mode: string): string;
    request: SwitchRequest | null; // a typed /switch or another provider's model: handled like a pick from the menu
    onRequestDone(): void;
    onModelSwitch(pending: PendingModel): void; // the switch was asked for; the model waits for its answer
}) {
    const [target, setTarget] = useState<{ agent: AgentInfo; model?: string } | null>(null);
    const { openAfterMenu, runAfterMenu } = useAfterMenu();
    const trigger = useRef<HTMLButtonElement>(null);
    const current = agents.find((a) => a.id === session.agent);
    useEffect(() => {
        const a = agents.find((x) => x.id === request?.agent);
        if (!a || !current) return;
        onRequestDone();
        choose(a, request?.model);
    }, [request]);
    const { settings } = useContext(AppContext);
    if (!current) return null;
    const doSwitch = (a: AgentInfo, model?: string) => {
        const requestId = model ? `sw${Date.now().toString(36)}` : undefined;
        if (send(socket, { type: "switch-agent", requestId, payload: { sessionId: session.id, agent: a.id } }) && requestId && model)
            onModelSwitch({ id: requestId, agent: a.id, model });
    };
    const use = { limits: settings?.limits.maxTurns != null || settings?.limits.maxBudgetUsd != null, skills: (session.skills?.length ?? 0) > 0 };
    const lines = (a: AgentInfo) => switchLines(current, a, mode, tasks.map((t) => t.agent), modeLabel, use);
    const choose = (a: AgentInfo, model?: string) => (lines(a).length ? setTarget({ agent: a, model }) : doSwitch(a, model));
    return (
        <>
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                    <Button ref={trigger} variant="ghost" size="sm" disabled={running} className="mr-auto text-muted-foreground" aria-label={`Provider: ${current.name}. Change provider`}>
                        <Bot className="size-4" />
                        {current.name}
                        <ChevronDown className="size-3.5" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    align="start"
                    className="w-64"
                    onCloseAutoFocus={runAfterMenu}
                >
                    <DropdownMenuLabel>Run with</DropdownMenuLabel>
                    {agents.map((a) => (
                        <DropdownMenuItem
                            key={a.id}
                            disabled={!a.available || a.id === current.id}
                            className="items-start"
                            onSelect={() => (lines(a).length ? openAfterMenu(() => setTarget({ agent: a })) : doSwitch(a))}
                        >
                            <Bot className="mt-0.5" />
                            <span className="flex flex-col">
                                <span>
                                    {a.name}
                                    {a.id === current.id && <span className="ml-1.5 text-xs text-muted-foreground">current</span>}
                                </span>
                                {!a.available && <span className="text-xs text-muted-foreground">{a.reason}</span>}
                            </span>
                        </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
            <AlertDialog open={!!target} onOpenChange={(open) => !open && setTarget(null)}>
                <AlertDialogContent
                    onCloseAutoFocus={(e) => {
                        e.preventDefault(); // the menu's focus return was skipped, so go back to the picker ourselves
                        trigger.current?.focus();
                    }}
                >
                    <AlertDialogHeader>
                        <AlertDialogTitle>Switch to {target?.agent.name}?</AlertDialogTitle>
                        <AlertDialogDescription asChild>
                            <div className="space-y-2">{target && lines(target.agent).map((l) => <p key={l}>{l}</p>)}</div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={() => target && doSwitch(target.agent, target.model)}>Switch</AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
