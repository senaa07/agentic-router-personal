import type { OutgoingMessageType } from "commons/types";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { CopyButton } from "./ReplyText";

export type TaskDiff = Extract<OutgoingMessageType, { type: "task-diff" }>["payload"];

const MAX_LINES = 3000; // more would freeze the page; the copy button has it all

function lineColor(line: string) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) return "font-semibold";
    if (line.startsWith("+")) return "bg-emerald-500/15";
    if (line.startsWith("-")) return "bg-red-500/15";
    if (line.startsWith("@@")) return "text-muted-foreground";
    return undefined;
}

// What one task changed
export function DiffPanel({ diff, onClose }: { diff: TaskDiff | null; onClose(): void }) {
    const lines = diff?.diff.split("\n") ?? [];
    return (
        <Dialog open={!!diff} onOpenChange={(open) => !open && onClose()}>
            <DialogContent aria-describedby={undefined} className="flex max-h-[85vh] flex-col sm:max-w-3xl">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        Changes of task {diff?.n}
                        {diff?.diff && <CopyButton label="Copy diff" text={() => diff.diff} />}
                    </DialogTitle>
                </DialogHeader>
                {diff && (
                    <p className="max-h-20 overflow-y-auto text-xs break-all text-muted-foreground">
                        {diff.files.length ? diff.files.join(", ") : "This task changed no files."}
                    </p>
                )}
                {diff?.diff && (
                    <pre className="min-h-0 flex-1 overflow-auto rounded-md border p-2 font-mono text-xs">
                        {lines.slice(0, MAX_LINES).map((line, i) => (
                            <div key={i} className={cn("min-w-fit", lineColor(line))}>
                                {line || " "}
                            </div>
                        ))}
                    </pre>
                )}
                {(diff?.cut || lines.length > MAX_LINES) && <p className="text-xs text-muted-foreground">The diff is too long to show in full.</p>}
            </DialogContent>
        </Dialog>
    );
}
