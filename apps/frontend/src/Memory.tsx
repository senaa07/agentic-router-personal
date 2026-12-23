import { useContext, useEffect, useRef, useState } from "react";
import { MEMORY_KINDS, MEMORY_SCOPES, MEMORY_TEXT_MAX, type MemoryEntry, type MemoryKind, type MemoryScope, type MemoryStatus, type OutgoingMessageType } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Loader2, Pencil, Pin, PinOff, Plus, Trash2 } from "lucide-react";
import { AppContext } from "./context/AppContext";
import { cn } from "@/lib/utils";
import { send, sessionLabel } from "./shared";

const KIND_LABEL: Record<MemoryKind, string> = { rule: "Rules", preference: "Preferences", fact: "Facts", decision: "Decisions", howto: "How-tos" };
const SCOPE_LABEL: Record<MemoryScope, string> = { session: "This session", project: "This project", user: "Every project" };
const SCOPE_ORDER = [...MEMORY_SCOPES].reverse(); // session, project, user
const select = "min-w-0 max-w-64 rounded-md border bg-background px-2 py-1.5 text-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none";

type Draft = { id?: string; kind: MemoryKind; scope: MemoryScope; text: string; pinned: boolean; sent?: string };

export function MemoryView({ shown, activeSessionId, onOpen }: { shown: boolean; activeSessionId: string | null; onOpen(sessionId: string, seq?: number): void }) {
    const { workspaces, socket, connected } = useContext(AppContext);
    const [chosen, setChosen] = useState<{ workspaceId?: string; sessionId?: string }>({});
    const [data, setData] = useState<{ key: string; entries: MemoryEntry[]; status: MemoryStatus }>();
    const [query, setQuery] = useState("");
    const [all, setAll] = useState(false); // replaced and undone ones too
    const [draft, setDraft] = useState<Draft | null>(null);
    const [deleting, setDeleting] = useState<MemoryEntry | null>(null);
    const [open, setOpen] = useState(false); // of the delete question, kept apart so its text doesn't blank while closing

    // Opening the screen starts at the open chat
    useEffect(() => {
        if (!shown) return;
        const project = workspaces.find((w) => w.sessions.some((s) => s.id === activeSessionId));
        if (project) setChosen({ workspaceId: project.id, sessionId: activeSessionId! });
    }, [shown]);

    const project = workspaces.find((w) => w.id === chosen.workspaceId) ?? workspaces[0];
    const session = project?.sessions.find((s) => s.id === chosen.sessionId);
    const ids = { ...(project && { workspaceId: project.id }), ...(session && { sessionId: session.id }) };
    const key = `${ids.workspaceId ?? ""}:${ids.sessionId ?? ""}`;
    const ask = () => send(socket, { type: "list-memories", payload: ids });
    const latest = useRef({ ask, key });
    latest.current = { ask, key };

    useEffect(() => {
        if (shown && connected) latest.current.ask();
    }, [shown, connected, key]);
    useEffect(() => {
        if (!socket || !shown) return;
        const hear = (e: MessageEvent) => {
            let m: OutgoingMessageType;
            try {
                m = JSON.parse(e.data);
            } catch {
                return; // App already reports it
            }
            if (m.type === "memories") {
                const { workspaceId, sessionId, entries, status } = m.payload;
                if (`${workspaceId ?? ""}:${sessionId ?? ""}` === latest.current.key) setData({ key: latest.current.key, entries, status });
            }
            if (m.type === "memories-changed") latest.current.ask();
            // The dialog closes once its save was accepted; a refusal leaves the text to be fixed
            if (m.type !== "error" && m.requestId) setDraft((d) => (d?.sent === m.requestId ? null : d));
            if (m.type === "error" && m.requestId) setDraft((d) => (d && d.sent === m.requestId ? { ...d, sent: undefined } : d));
        };
        socket.addEventListener("message", hear);
        return () => socket.removeEventListener("message", hear);
    }, [socket, shown]);

    const save = (d: Draft, requestId?: string) =>
        send(socket, {
            type: "save-memory",
            requestId,
            payload: {
                id: d.id,
                kind: d.kind,
                scope: d.scope,
                text: d.text,
                pinned: d.pinned,
                ...(d.scope !== "user" && { workspaceId: project?.id }),
                ...(d.scope === "session" && { sessionId: session?.id }),
            },
        });

    const current = data?.key === key ? data : undefined;
    const status = current?.status;
    const q = query.trim().toLowerCase();
    const entries = (current?.entries ?? []).filter((e) => (all || e.status === "active" || e.status === "unsure") && (!q || `${e.key ?? ""} ${e.text}`.toLowerCase().includes(q)));

    return (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="mx-auto max-w-3xl space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                    <h1 className="mr-auto text-lg font-semibold">Memory</h1>
                    <select aria-label="Project" className={select} value={project?.id ?? ""} onChange={(e) => setChosen({ workspaceId: e.target.value })}>
                        {!workspaces.length && <option value="">No projects</option>}
                        {workspaces.map((w) => (
                            <option key={w.id} value={w.id}>
                                {w.name}
                            </option>
                        ))}
                    </select>
                    <select aria-label="Session" className={select} value={session?.id ?? ""} onChange={(e) => setChosen({ workspaceId: project?.id, sessionId: e.target.value || undefined })}>
                        <option value="">No session</option>
                        {project?.sessions.map((s) => (
                            <option key={s.id} value={s.id}>
                                {sessionLabel(s).slice(0, 60)}
                            </option>
                        ))}
                    </select>
                </div>

                {status && (
                    <div className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm" role="status">
                        <div className="min-w-0 flex-1">
                            <p>
                                {status.running ? (
                                    <span className="flex items-center gap-1.5">
                                        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden /> Updating...
                                    </span>
                                ) : status.error ? (
                                    <span className="text-destructive">The last update failed: {status.error}</span>
                                ) : !status.model ? (
                                    "No model is set up to write memory, so prompts wait in line."
                                ) : status.lastAt ? (
                                    `Last updated ${new Date(status.lastAt).toLocaleString()}`
                                ) : (
                                    "Not updated yet."
                                )}
                            </p>
                            <p className="text-xs text-muted-foreground">
                                {status.pending} {status.pending === 1 ? "task" : "tasks"} waiting{status.model ? ` · written by ${status.model}` : ""}
                            </p>
                            <p className="text-xs text-muted-foreground">
                                {status.meaning ? `Found by meaning (${status.meaning})` : "By words: install qwen3-embedding:0.6b under Models for search by meaning"}
                            </p>
                        </div>
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={!session || status.running || !status.model}
                            title={session ? undefined : "Choose a session first"}
                            onClick={() => session && send(socket, { type: "update-memory-now", payload: { sessionId: session.id } })}
                        >
                            Update now
                        </Button>
                    </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                    <Input type="search" aria-label="Search memory" placeholder="Search memory..." className="min-w-40 flex-1" value={query} onChange={(e) => setQuery(e.target.value)} />
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <input type="checkbox" className="accent-primary" checked={all} onChange={(e) => setAll(e.target.checked)} />
                        Show replaced and undone
                    </label>
                    <Button size="sm" onClick={() => setDraft({ kind: "rule", scope: project ? "project" : "user", text: "", pinned: false })}>
                        <Plus /> Add
                    </Button>
                </div>

                {!current ? (
                    <p className="text-sm text-muted-foreground">Loading...</p>
                ) : !entries.length ? (
                    <p className="text-sm text-muted-foreground">{q ? "Nothing matches." : "Nothing remembered yet. Add a rule, or keep working and it fills itself."}</p>
                ) : (
                    SCOPE_ORDER.map((scope) => {
                        const inScope = entries.filter((e) => e.scope === scope);
                        if (!inScope.length) return null;
                        return (
                            <section key={scope} aria-label={SCOPE_LABEL[scope]} className="space-y-2">
                                <h2 className="text-sm font-semibold">{SCOPE_LABEL[scope]}</h2>
                                {MEMORY_KINDS.map((kind) => {
                                    const list = inScope.filter((e) => e.kind === kind).sort((a, b) => Number(b.pinned) - Number(a.pinned));
                                    if (!list.length) return null;
                                    return (
                                        <div key={kind}>
                                            <h3 className="mb-1 text-xs text-muted-foreground">{KIND_LABEL[kind]}</h3>
                                            <ul className="divide-y rounded-md border">
                                                {list.map((e) => (
                                                    <li key={e.id} className="flex items-start gap-2 p-2">
                                                        <div className="min-w-0 flex-1">
                                                            <p className={cn("text-sm break-words", (e.status === "replaced" || e.status === "undone") && "text-muted-foreground line-through")}>{e.text}</p>
                                                            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                                                {e.status !== "active" && <Badge variant="secondary">{e.status}</Badge>}
                                                                {e.validUntil && (new Date(e.validUntil) < new Date() ? <Badge variant="secondary">expired</Badge> : <span>until {new Date(e.validUntil).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>)}
                                                                {e.key && <span>{e.key}</span>}
                                                                <span>said by {e.saidBy === "user" ? "you" : (e.source?.agent ?? "an agent")}</span>
                                                                {e.source ? (
                                                                    <button type="button" className="underline hover:text-foreground" onClick={() => onOpen(e.source!.sessionId, e.source!.seq)}>
                                                                        from task {e.source.n}
                                                                    </button>
                                                                ) : (
                                                                    <span>added here</span>
                                                                )}
                                                                <span>{new Date(e.updatedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>
                                                            </p>
                                                            {e.status === "unsure" && e.claimed && (
                                                                <p className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                                                                    Did you say this?
                                                                    <Button size="sm" variant="outline" onClick={() => send(socket, { type: "confirm-memory", payload: { id: e.id } })}>
                                                                        Yes, keep it
                                                                    </Button>
                                                                </p>
                                                            )}
                                                        </div>
                                                        <Button size="icon-sm" variant="ghost" aria-label={e.pinned ? "Unpin" : "Pin"} aria-pressed={e.pinned} title={e.pinned ? "Unpin" : "Pin"} onClick={() => save({ ...e, pinned: !e.pinned })}>
                                                            {e.pinned ? <PinOff /> : <Pin />}
                                                        </Button>
                                                        <Button size="icon-sm" variant="ghost" aria-label={`Edit: ${e.text}`} title="Edit" onClick={() => setDraft({ id: e.id, kind: e.kind, scope: e.scope, text: e.text, pinned: e.pinned })}>
                                                            <Pencil />
                                                        </Button>
                                                        <Button
                                                            size="icon-sm"
                                                            variant="ghost"
                                                            aria-label={`Delete: ${e.text}`}
                                                            title="Delete"
                                                            onClick={() => {
                                                                setDeleting(e);
                                                                setOpen(true);
                                                            }}
                                                        >
                                                            <Trash2 />
                                                        </Button>
                                                    </li>
                                                ))}
                                            </ul>
                                        </div>
                                    );
                                })}
                            </section>
                        );
                    })
                )}
            </div>

            <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
                <DialogContent aria-describedby={undefined}>
                    <DialogHeader>
                        <DialogTitle>{draft?.id ? "Edit memory" : "Add memory"}</DialogTitle>
                    </DialogHeader>
                    {draft && (
                        <form
                            className="space-y-3"
                            onSubmit={(e) => {
                                e.preventDefault();
                                if (!draft.text.trim()) return;
                                const requestId = `me${Date.now().toString(36)}`;
                                if (save(draft, requestId)) setDraft({ ...draft, sent: requestId });
                            }}
                        >
                            <div className="flex flex-wrap gap-2">
                                <select aria-label="Kind" className={select} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as MemoryKind })}>
                                    {MEMORY_KINDS.map((k) => (
                                        <option key={k} value={k}>
                                            {k}
                                        </option>
                                    ))}
                                </select>
                                <select aria-label="Scope" className={select} value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value as MemoryScope })}>
                                    {SCOPE_ORDER.filter((s) => s === "user" || (s === "project" ? project : session)).map((s) => (
                                        <option key={s} value={s}>
                                            {SCOPE_LABEL[s]}
                                        </option>
                                    ))}
                                </select>
                            </div>
                            <Textarea autoFocus aria-label="Text" maxLength={MEMORY_TEXT_MAX} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
                            <p className="text-right text-xs text-muted-foreground">
                                {draft.text.length} / {MEMORY_TEXT_MAX}
                            </p>
                            <DialogFooter>
                                <Button type="button" variant="outline" onClick={() => setDraft(null)}>
                                    Cancel
                                </Button>
                                <Button type="submit" disabled={!draft.text.trim() || !!draft.sent}>
                                    Save
                                </Button>
                            </DialogFooter>
                        </form>
                    )}
                </DialogContent>
            </Dialog>
            <AlertDialog open={open} onOpenChange={setOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Delete this memory?</AlertDialogTitle>
                        <AlertDialogDescription>"{deleting?.text}" won't be sent to any agent again. This can't be undone.</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" onClick={() => deleting && send(socket, { type: "delete-memory", payload: { id: deleting.id } })}>
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}
