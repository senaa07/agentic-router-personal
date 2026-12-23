import { AppContext } from "./context/AppContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useAfterMenu } from "./TaskPanel";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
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
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { Bot, Folder, Loader2, MessageSquare, MoreHorizontal, Pencil, Plus, Search as SearchIcon, Sparkles, Trash2 } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { sessionLabel, send } from "./shared";
import { SessionToolsDialog } from "./SessionTools";
import { findRow, type ChatState } from "./chatState";

// Running or waiting for an approval
function Dot({ waiting, running }: { waiting: boolean; running: boolean }) {
    if (!waiting && !running) return null;
    const label = waiting ? "Waiting for your approval" : "Running";
    return <span role="img" aria-label={label} title={label} className={cn("size-2 shrink-0 rounded-full", waiting ? "bg-amber-500" : "animate-pulse bg-emerald-500 motion-reduce:animate-none")} />;
}

export function Sidebar({
    activeSessionId,
    setActiveSessionId,
    chats,
    onSearch,
}: {
    activeSessionId: string | null;
    setActiveSessionId: (id: string) => void;
    chats: ChatState;
    onSearch: () => void;
}) {
    const { workspaces, socket, agents, settings } = useContext(AppContext);
    const [filter, setFilter] = useState("");
    const [asked, setAsked] = useState<string>(); // the cursor whose answer is awaited
    const q = filter.trim().toLowerCase();
    const [opened, setOpened] = useState<string[]>([]);
    // While filtering, the projects with a match are open and the others hidden
    const shown = workspaces
        .map((w) => ({ w, sessions: q ? w.sessions.filter((s) => sessionLabel(s).toLowerCase().includes(q)) : w.sessions }))
        .filter((x) => !q || x.sessions.length);
    const defaultAgent = settings?.defaults.agent ?? "claude";
    // The default agent (Settings > Defaults) first
    const pickerAgents = [...agents].sort(
        (a, b) => Number(b.id === defaultAgent) - Number(a.id === defaultAgent),
    );
    const [path, setPath] = useState("");
    // Clear the path box once a workspace is actually added
    const workspaceCount = useRef(workspaces.length);
    useEffect(() => {
        if (workspaces.length > workspaceCount.current) setPath("");
        workspaceCount.current = workspaces.length;
    }, [workspaces.length]);
    // `open` is separate from the target so dialog text doesn't blank out during the close animation
    const [renaming, setRenaming] = useState<{
        id: string;
        name: string;
        open: boolean;
    } | null>(null);
    const [deleting, setDeleting] = useState<{
        kind: "workspace" | "session";
        id: string;
        label: string;
        open: boolean;
    } | null>(null);
    // Session whose "Skills & tools" dialog is open
    const [toolsFor, setToolsFor] = useState<string | null>(null);
    const toolsSession = findRow(chats, toolsFor) ?? null;
    const { openAfterMenu, runAfterMenu } = useAfterMenu();
    return (
        <>
            <form
                className="flex gap-2"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (!path.trim()) return;
                    // Not cleared here: if the server rejects the path, the user can fix the typo
                    send(socket, {
                        type: "create-workspace",
                        payload: { path },
                    });
                }}
            >
                <Input
                    placeholder="Enter a path..."
                    type="text"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                />
                <Button
                    type="submit"
                    size="icon"
                    aria-label="Add workspace"
                    disabled={!path.trim()}
                >
                    <Plus />
                </Button>
            </form>

            <div className="flex gap-2">
                <Input type="search" aria-label="Filter the listed sessions" placeholder="Filter sessions..." value={filter} onChange={(e) => setFilter(e.target.value)} />
                <Button type="button" size="icon" variant="outline" aria-label="Search messages" title="Search messages" onClick={onSearch}>
                    <SearchIcon />
                </Button>
            </div>

            {q && !shown.length && (
                <p role="status" className="px-1 text-sm text-muted-foreground">
                    No listed session matches.{" "}
                    <button type="button" className="underline" onClick={onSearch}>
                        Search everything
                    </button>
                </p>
            )}
            <Accordion type="multiple" className="space-y-2" value={q ? shown.map((x) => x.w.id) : opened} onValueChange={(v) => !q && setOpened(v)}>
                {shown.map(({ w, sessions }) => (
                    <AccordionItem
                        key={w.id}
                        value={w.id}
                        className="rounded-lg border bg-card px-3 shadow-xs last:border-b"
                    >
                        <div className="flex items-center gap-1">
                            {/* Menu sits beside the trigger: a button can't be nested inside another button */}
                            <div className="min-w-0 flex-1">
                                <AccordionTrigger className="min-w-0 items-center py-3 hover:no-underline">
                                    <div className="flex min-w-0 flex-1 items-center gap-2">
                                        <Folder className="size-4 shrink-0 text-muted-foreground" />
                                        <div className="min-w-0">
                                            <div className="truncate font-medium">
                                                {w.name}
                                            </div>
                                            <div className="truncate text-xs font-normal text-muted-foreground">
                                                {w.path}
                                            </div>
                                        </div>
                                        <span className="ml-auto flex items-center gap-1.5">
                                            <Dot waiting={w.sessions.some((s) => s.waiting)} running={w.sessions.some((s) => s.running)} />
                                            <Badge variant="secondary">
                                                {w.sessions.length}
                                                {w.next ? "+" : ""}
                                            </Badge>
                                        </span>
                                    </div>
                                </AccordionTrigger>
                            </div>
                            <DropdownMenu modal={false}>
                                <DropdownMenuTrigger asChild>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={`Options for ${w.name}`}
                                    >
                                        <MoreHorizontal />
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                    align="end"
                                    onCloseAutoFocus={runAfterMenu}
                                >
                                    <DropdownMenuItem
                                        variant="destructive"
                                        onSelect={() =>
                                            openAfterMenu(() =>
                                                setDeleting({
                                                    kind: "workspace",
                                                    id: w.id,
                                                    label: w.name,
                                                    open: true,
                                                }),
                                            )
                                        }
                                    >
                                        <Trash2 /> Delete workspace
                                    </DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>
                        </div>
                        <AccordionContent className="space-y-1">
                            {sessions.map((s) => (
                                <ContextMenu key={s.id} modal={false}>
                                    <ContextMenuTrigger asChild>
                                        <button
                                            onClick={() =>
                                                setActiveSessionId(s.id)
                                            }
                                            className={cn(
                                                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent data-[state=open]:bg-accent",
                                                s.id === activeSessionId &&
                                                    "bg-accent",
                                            )}
                                        >
                                            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
                                            <span className="truncate">
                                                {sessionLabel(s)}
                                            </span>
                                            <span className="ml-auto flex items-center gap-1.5">
                                                <Dot waiting={s.waiting} running={s.running || !!chats.runs[s.id]} />
                                                <Badge variant="outline">{s.count}</Badge>
                                            </span>
                                        </button>
                                    </ContextMenuTrigger>
                                    <ContextMenuContent
                                        onCloseAutoFocus={runAfterMenu}
                                    >
                                        <ContextMenuItem
                                            onSelect={() =>
                                                openAfterMenu(() =>
                                                    setRenaming({
                                                        id: s.id,
                                                        name: sessionLabel(s),
                                                        open: true,
                                                    }),
                                                )
                                            }
                                        >
                                            <Pencil /> Rename
                                        </ContextMenuItem>
                                        <ContextMenuItem
                                            onSelect={() =>
                                                openAfterMenu(() =>
                                                    setToolsFor(s.id),
                                                )
                                            }
                                        >
                                            <Sparkles /> Skills & tools
                                        </ContextMenuItem>
                                        <ContextMenuSeparator />
                                        <ContextMenuItem
                                            variant="destructive"
                                            onSelect={() =>
                                                openAfterMenu(() =>
                                                    setDeleting({
                                                        kind: "session",
                                                        id: s.id,
                                                        label: sessionLabel(s),
                                                        open: true,
                                                    }),
                                                )
                                            }
                                        >
                                            <Trash2 /> Delete
                                        </ContextMenuItem>
                                    </ContextMenuContent>
                                </ContextMenu>
                            ))}
                            {w.next && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="w-full text-muted-foreground"
                                    disabled={asked === w.next}
                                    onClick={() => send(socket, { type: "list-sessions", payload: { workspaceId: w.id, before: w.next } }) && setAsked(w.next!)}
                                >
                                    {asked === w.next ? <Loader2 className="animate-spin" /> : null} Show older sessions
                                </Button>
                            )}
                            {/* Pick the agent up front: a session stays on one agent, since
                                only that agent can resume its history */}
                            <DropdownMenu modal={false}>
                                <DropdownMenuTrigger asChild>
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        className="w-full justify-start text-muted-foreground"
                                    >
                                        <Plus /> New session
                                    </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                    align="start"
                                    className="w-64"
                                >
                                    <DropdownMenuLabel>
                                        Run with
                                    </DropdownMenuLabel>
                                    {agents.length === 0 && (
                                        <DropdownMenuItem disabled>
                                            Loading agents...
                                        </DropdownMenuItem>
                                    )}
                                    {pickerAgents.map((a) => (
                                        <DropdownMenuItem
                                            key={a.id}
                                            disabled={!a.available}
                                            onSelect={() =>
                                                send(socket, {
                                                    type: "create-session",
                                                    payload: {
                                                        workspaceId: w.id,
                                                        agent: a.id,
                                                    },
                                                })
                                            }
                                            className="items-start"
                                        >
                                            <Bot className="mt-0.5" />
                                            <span className="flex flex-col">
                                                <span>
                                                    {a.name}
                                                    {a.id === defaultAgent && (
                                                        <span className="ml-1.5 text-xs text-muted-foreground">
                                                            default
                                                        </span>
                                                    )}
                                                </span>
                                                {!a.available && (
                                                    <span className="text-xs text-muted-foreground">
                                                        {a.reason}
                                                    </span>
                                                )}
                                            </span>
                                        </DropdownMenuItem>
                                    ))}
                                </DropdownMenuContent>
                            </DropdownMenu>
                        </AccordionContent>
                    </AccordionItem>
                ))}
            </Accordion>

            <SessionToolsDialog
                session={toolsSession}
                onClose={() => setToolsFor(null)}
            />

            <Dialog
                open={!!renaming?.open}
                onOpenChange={(open) =>
                    !open && setRenaming((r) => r && { ...r, open: false })
                }
            >
                <DialogContent aria-describedby={undefined}>
                    <form
                        className="space-y-4"
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (!renaming || !renaming.name.trim()) return;
                            // Stays open if not sent, so the typed name isn't lost
                            const sent = send(socket, {
                                type: "rename-session",
                                payload: {
                                    sessionId: renaming.id,
                                    name: renaming.name,
                                },
                            });
                            if (sent) setRenaming({ ...renaming, open: false });
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle>Rename session</DialogTitle>
                        </DialogHeader>
                        <Input
                            autoFocus
                            maxLength={100}
                            value={renaming?.name ?? ""}
                            onChange={(e) =>
                                setRenaming(
                                    (r) => r && { ...r, name: e.target.value },
                                )
                            }
                        />
                        <DialogFooter>
                            <DialogClose asChild>
                                <Button type="button" variant="outline">
                                    Cancel
                                </Button>
                            </DialogClose>
                            <Button
                                type="submit"
                                disabled={!renaming?.name.trim()}
                            >
                                Save
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>

            <AlertDialog
                open={!!deleting?.open}
                onOpenChange={(open) =>
                    !open && setDeleting((d) => d && { ...d, open: false })
                }
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            Delete {deleting?.kind}?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            "{deleting?.label}"
                            {deleting?.kind === "workspace"
                                ? " and all of its sessions"
                                : " and its messages"}{" "}
                            will be permanently deleted. This can't be undone.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            onClick={() =>
                                deleting &&
                                send(
                                    socket,
                                    deleting.kind === "workspace"
                                        ? {
                                              type: "delete-workspace",
                                              payload: {
                                                  workspaceId: deleting.id,
                                              },
                                          }
                                        : {
                                              type: "delete-session",
                                              payload: {
                                                  sessionId: deleting.id,
                                              },
                                          },
                                )
                            }
                        >
                            Delete
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
