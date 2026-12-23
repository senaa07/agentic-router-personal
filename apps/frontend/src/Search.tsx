import { useContext, useEffect, useState } from "react";
import type { OutgoingMessageType, SearchHit } from "commons/types";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AppContext } from "./context/AppContext";

// Search in prompts and chat names, on the server: every chat, not only the listed ones
export function SearchDialog({ open, onClose, onPick }: { open: boolean; onClose(): void; onPick(hit: SearchHit): void }) {
    const { socket, workspaces } = useContext(AppContext);
    const [query, setQuery] = useState("");
    const [found, setFound] = useState<{ query: string; hits: SearchHit[] }>();
    const q = query.trim();

    useEffect(() => {
        if (!socket) return;
        const hear = (e: MessageEvent) => {
            try {
                const data: OutgoingMessageType = JSON.parse(e.data);
                if (data.type === "search-results") setFound(data.payload);
            } catch {
                // App already reports it
            }
        };
        socket.addEventListener("message", hear);
        return () => socket.removeEventListener("message", hear);
    }, [socket]);

    // A pause in typing sends the search
    useEffect(() => {
        if (!open || q.length < 2) return;
        const timer = setTimeout(() => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: "search-chats", payload: { query: q } })), 250);
        return () => clearTimeout(timer);
    }, [q, open, socket]);

    const hits = found?.query === q ? found.hits : undefined;
    const pick = (h: SearchHit) => {
        onClose();
        onPick(h);
    };
    return (
        <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
            <DialogContent aria-describedby={undefined} className="flex max-h-[80vh] flex-col sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle>Search messages</DialogTitle>
                </DialogHeader>
                <Input autoFocus type="search" aria-label="Search prompts and session names" placeholder="Words from a message or a name..." maxLength={200} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && hits?.[0] && pick(hits[0])} />
                <p className="text-xs text-muted-foreground" role="status">
                    {q.length < 2 ? "Type at least 2 characters." : !hits ? "Searching..." : hits.length ? `${hits.length} found` : "Nothing found."}
                </p>
                <ul className="min-h-0 space-y-1 overflow-y-auto">
                    {hits?.map((h) => (
                        <li key={`${h.sessionId}:${h.seq ?? "name"}`}>
                            <button
                                type="button"
                                className="w-full rounded-md px-2 py-1.5 text-left hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                                onClick={() => pick(h)}
                            >
                                <span className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                                    <span className="truncate">
                                        {workspaces.find((w) => w.id === h.workspaceId)?.name} / {h.label}
                                    </span>
                                    <span className="shrink-0">{new Date(h.at).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>
                                </span>
                                <span className="line-clamp-2 text-sm break-words">{h.text}</span>
                            </button>
                        </li>
                    ))}
                </ul>
            </DialogContent>
        </Dialog>
    );
}
