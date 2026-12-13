import { useEffect, useState } from "react";
import { toast } from "sonner";
import type {
    IncomingMessgageType,
    OutgoingMessageType,
    Session,
    Task,
    TaskStep,
    UndoPreview,
} from "commons/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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

// Same as App.tsx's send; App imports this file, so it can't be shared from there
function send(socket: WebSocket | null, msg: IncomingMessgageType): boolean {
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
        };
        socket.addEventListener("message", onMessage);
        return () => socket.removeEventListener("message", onMessage);
    }, [socket]);
    return { steps, preview, setPreview, conflict, setConflict };
}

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
    socket,
}: {
    session: Session;
    task: Task;
    steps?: TaskStep[];
    running: boolean;
    socket: WebSocket | null;
}) {
    const [open, setOpen] = useState(false);
    const undone = task.status === "undone";
    const busy = running || task.status === "running";
    const latest = session.tasks.reduce((max, t) => Math.max(max, t.n), 0) === task.n;
    const doneTodos = task.todos.filter((t) => t.done).length;
    // Kept fresh while open: an undo, a redo or the end of the task changes which steps count
    useEffect(() => {
        if (open) send(socket, { type: "list-steps", payload: { sessionId: session.id, n: task.n } });
    }, [open, task.status, task.undoneFrom]);
    const preview = (step?: number) =>
        send(socket, {
            type: "undo-preview",
            payload: { sessionId: session.id, n: task.n, ...(step && { step }) },
        });

    return (
        <div className="mt-1 ml-auto w-fit max-w-full text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center justify-end gap-2">
                <Badge variant="outline">{task.agent}</Badge>
                <Badge variant={STATUS_VARIANT[task.status]}>
                    {task.status}
                    {task.status === "interrupted" && task.reason ? `: ${task.reason}` : ""}
                    {task.status === "interrupted" && task.undoneFrom ? ` (undone from step ${task.undoneFrom})` : ""}
                </Badge>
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
                        onClick={() => send(socket, { type: "redo", payload: { sessionId: session.id } })}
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
                        <li>No steps recorded.</li>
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

export function UndoDialog({
    preview,
    onConfirm,
    onClose,
}: {
    preview: UndoPreview | null;
    onConfirm(): void;
    onClose(): void;
}) {
    return (
        <AlertDialog open={!!preview} onOpenChange={(open) => !open && onClose()}>
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>
                        Undo {preview?.step ? `task ${preview.n} from step ${preview.step}` : `task ${preview?.n}`}?
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                        These files go back to how they were before. The conversation stays. You can redo this until the next message.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
                    {preview?.files.map((f) => (
                        <li key={f.path} className="flex items-center gap-2">
                            <code className="truncate">{f.path}</code>
                            {f.changedSince && <Badge variant="secondary">changed since</Badge>}
                        </li>
                    ))}
                </ul>
                <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={onConfirm}>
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
                <ul className="max-h-60 space-y-1 overflow-y-auto text-sm">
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
