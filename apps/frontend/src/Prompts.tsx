import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { FileText, GripVertical, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useStored, type Prompt } from "./shared";

const PROMPT_TEMPLATE = `## Task
What should the agent do?

## Context
- Relevant files:
- Background:

## Requirements
-

## Done when
- `;

// Saved prompt templates. Not modal (no overlay), so a prompt can be dragged
// from here and dropped into the message box behind it.
export function PromptsDialog() {
    const [prompts, setPrompts] = useStored<Prompt[]>("prompts", []);
    const [draft, setDraft] = useState<Prompt | null>(null); // being added or edited
    const save = () => {
        if (!draft || !draft.name.trim() || !draft.body.trim()) return;
        setPrompts((ps) =>
            ps.some((p) => p.id === draft.id)
                ? ps.map((p) => (p.id === draft.id ? draft : p))
                : [...ps, draft],
        );
        setDraft(null);
    };

    return (
        <Dialog modal={false} onOpenChange={() => setDraft(null)}>
            <DialogTrigger asChild>
                <Button variant="ghost" size="sm">
                    <FileText /> Custom prompts
                </Button>
            </DialogTrigger>
            {/* Stays open while dropping into the message box (that's a click outside) */}
            <DialogContent
                aria-describedby={undefined}
                className="flex max-h-[80vh] flex-col sm:max-w-lg"
                onInteractOutside={(e) => e.preventDefault()}
            >
                <DialogHeader>
                    <DialogTitle>Custom prompts</DialogTitle>
                    <p className="text-sm text-muted-foreground">
                        Drag a prompt into the message box to use it.
                    </p>
                </DialogHeader>

                {draft ? (
                    <div className="flex min-h-0 flex-col gap-2">
                        <Input
                            autoFocus
                            placeholder="Name"
                            value={draft.name}
                            onChange={(e) =>
                                setDraft({ ...draft, name: e.target.value })
                            }
                        />
                        <Textarea
                            className="min-h-60 font-mono text-sm"
                            placeholder="Write the prompt in Markdown"
                            value={draft.body}
                            onChange={(e) =>
                                setDraft({ ...draft, body: e.target.value })
                            }
                        />
                        <div className="flex justify-end gap-2">
                            <Button
                                variant="outline"
                                onClick={() => setDraft(null)}
                            >
                                Cancel
                            </Button>
                            <Button
                                onClick={save}
                                disabled={
                                    !draft.name.trim() || !draft.body.trim()
                                }
                            >
                                Save
                            </Button>
                        </div>
                    </div>
                ) : (
                    <>
                        <div className="min-h-0 space-y-2 overflow-y-auto">
                            {prompts.length === 0 && (
                                <p className="py-6 text-center text-sm text-muted-foreground">
                                    No prompts yet.
                                </p>
                            )}
                            {prompts.map((p) => (
                                <div
                                    key={p.id}
                                    draggable
                                    onDragStart={(e) => {
                                        // Plain text: the textarea inserts it at the drop point natively
                                        e.dataTransfer.setData(
                                            "text/plain",
                                            p.body,
                                        );
                                        e.dataTransfer.effectAllowed = "copy";
                                    }}
                                    className="flex cursor-grab items-center gap-2 rounded-md border bg-card p-2 active:cursor-grabbing"
                                >
                                    <GripVertical className="size-4 shrink-0 text-muted-foreground" />
                                    <div className="min-w-0 flex-1">
                                        <div className="truncate text-sm font-medium">
                                            {p.name}
                                        </div>
                                        <div className="truncate text-xs text-muted-foreground">
                                            {p.body.split("\n").find(Boolean)}
                                        </div>
                                    </div>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={`Edit ${p.name}`}
                                        onClick={() => setDraft(p)}
                                    >
                                        <Pencil />
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={`Delete ${p.name}`}
                                        onClick={() =>
                                            setPrompts((ps) =>
                                                ps.filter((x) => x.id !== p.id),
                                            )
                                        }
                                    >
                                        <Trash2 />
                                    </Button>
                                </div>
                            ))}
                        </div>
                        <Button
                            variant="outline"
                            onClick={() =>
                                setDraft({
                                    id: crypto.randomUUID(),
                                    name: "",
                                    body: PROMPT_TEMPLATE,
                                })
                            }
                        >
                            <Plus /> New prompt
                        </Button>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
