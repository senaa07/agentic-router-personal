import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Keyboard } from "lucide-react";

const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
const mod = mac ? "⌘" : "Ctrl";

const LIST: [string, string][] = [
    [`${mod} Shift O`, "New session in the open project"],
    [`${mod} K`, "Search messages"],
    ["Esc", "Stop the running task"],
    ["Enter", "Send (Shift Enter: new line)"],
    ["?", "Show this list"],
];

export function Shortcuts({ onNew, onSearch, onStop }: { onNew(): void; onSearch(): void; onStop(): void }) {
    const [open, setOpen] = useState(false);
    const act = useRef({ onNew, onSearch, onStop });
    act.current = { onNew, onSearch, onStop };
    useEffect(() => {
        const down = (e: KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.repeat) return;
            const meta = mac ? e.metaKey : e.ctrlKey;
            const key = e.key.toLowerCase();
            const typing = e.target instanceof Element && !!e.target.closest("input, textarea, select, [contenteditable]");
            // Something open on top takes Esc for itself
            const covered = !!document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]");
            let run: (() => void) | undefined;
            if (meta && e.shiftKey && key === "o") run = act.current.onNew;
            else if (meta && !e.shiftKey && key === "k") run = act.current.onSearch;
            else if (key === "escape" && !covered) run = act.current.onStop;
            else if (key === "?" && !typing && !covered) run = () => setOpen(true);
            if (!run) return;
            e.preventDefault();
            run();
        };
        // Capture: a dialog that closes on this Esc is still there to be seen
        addEventListener("keydown", down, true);
        return () => removeEventListener("keydown", down, true);
    }, []);
    return (
        <>
            <Button variant="ghost" size="icon" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={() => setOpen(true)}>
                <Keyboard />
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent aria-describedby={undefined} className="sm:max-w-sm">
                    <DialogHeader>
                        <DialogTitle>Keyboard shortcuts</DialogTitle>
                    </DialogHeader>
                    <dl className="space-y-2 text-sm">
                        {LIST.map(([keys, what]) => (
                            <div key={keys} className="flex items-center justify-between gap-4">
                                <dt>{what}</dt>
                                <dd>
                                    <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs whitespace-nowrap">{keys}</kbd>
                                </dd>
                            </div>
                        ))}
                    </dl>
                </DialogContent>
            </Dialog>
        </>
    );
}
