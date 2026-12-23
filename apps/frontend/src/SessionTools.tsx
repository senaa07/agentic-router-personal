import { AppContext } from "./context/AppContext";
import type { SessionInfo } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, Plus } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { sessionLabel, send } from "./shared";

const SKILL_TEMPLATE = `# Instructions
What should the agent do when this skill applies?

## Steps
1.

## Notes
- `;

// Right-click a session -> pick its skills.
// `session` null = closed.
export function SessionToolsDialog({
    session,
    onClose,
}: {
    session: SessionInfo | null;
    onClose: () => void;
}) {
    const { socket, skillLists } = useContext(AppContext);
    // Keep showing the last session while the dialog animates closed
    const last = useRef(session);
    if (session) last.current = session;
    const shown = last.current;
    const listed = shown ? skillLists[shown.id] : undefined;
    // The list also holds the provider's own commands (for the / menu); the picker is for skills
    const skills = useMemo(() => listed?.filter((s) => !s.builtin), [listed]);

    const [allSkills, setAllSkills] = useState(true);
    const [picked, setPicked] = useState<string[]>([]);
    const [search, setSearch] = useState("");
    const [draft, setDraft] = useState<{
        name: string;
        description: string;
        body: string;
        submitted: boolean;
    } | null>(null);

    // Each time it opens: start from the session's saved choice and refresh the skill list
    useEffect(() => {
        if (!session) return;
        setAllSkills(!session.skills?.length);
        setPicked(session.skills ?? []);
        setSearch("");
        setDraft(null);
        send(socket, {
            type: "list-skills",
            payload: { sessionId: session.id },
        });
    }, [session?.id]);

    // A created skill shows up in the refreshed list: close the form and select it
    useEffect(() => {
        if (draft?.submitted && skills?.some((s) => s.name === draft.name)) {
            setPicked((p) => [...new Set([...p, draft.name])]);
            setDraft(null);
        }
    }, [skills]);

    const toggle = (list: string[], value: string) =>
        list.includes(value)
            ? list.filter((v) => v !== value)
            : [...list, value];
    const q = search.trim().toLowerCase();
    const visible = (skills ?? [])
        .filter(
            (s) =>
                !q ||
                s.name.toLowerCase().includes(q) ||
                s.description.toLowerCase().includes(q),
        )
        // Selected first, so a new or picked skill isn't buried in a long list
        .sort(
            (a, b) =>
                Number(picked.includes(b.name)) -
                Number(picked.includes(a.name)),
        );
    // Agents that can't load a subset (Codex) always use all skills
    const { agents } = useContext(AppContext);
    const agentInfo = agents.find((a) => a.id === shown?.agent);
    const canFilter = agentInfo?.capabilities.skillFilter ?? true;
    const canSave = !canFilter || allSkills || picked.length > 0;

    return (
        <Dialog open={!!session} onOpenChange={(open) => !open && onClose()}>
            <DialogContent
                aria-describedby={undefined}
                className="flex max-h-[85vh] flex-col sm:max-w-lg"
            >
                <DialogHeader>
                    <DialogTitle>Skills & tools</DialogTitle>
                    <p className="truncate text-sm text-muted-foreground">
                        For "{shown ? sessionLabel(shown) : ""}"
                    </p>
                </DialogHeader>

                {draft ? (
                    <div className="flex min-h-0 flex-col gap-2">
                        <Input
                            autoFocus
                            placeholder="skill-name (lowercase, dashes)"
                            value={draft.name}
                            onChange={(e) =>
                                setDraft({
                                    ...draft,
                                    name: e.target.value,
                                    submitted: false,
                                })
                            }
                        />
                        <Input
                            placeholder="When should the agent use it?"
                            value={draft.description}
                            onChange={(e) =>
                                setDraft({
                                    ...draft,
                                    description: e.target.value,
                                })
                            }
                        />
                        <Textarea
                            className="min-h-48 font-mono text-sm"
                            value={draft.body}
                            onChange={(e) =>
                                setDraft({ ...draft, body: e.target.value })
                            }
                        />
                        <p className="text-xs text-muted-foreground">
                            Saved to .claude/skills/{draft.name || "<name>"}
                            /SKILL.md in this workspace.
                        </p>
                        <div className="flex justify-end gap-2">
                            <Button
                                variant="outline"
                                onClick={() => setDraft(null)}
                            >
                                Cancel
                            </Button>
                            <Button
                                disabled={
                                    draft.submitted ||
                                    !draft.name.trim() ||
                                    !draft.description.trim()
                                }
                                onClick={() => {
                                    if (!shown) return;
                                    const sent = send(socket, {
                                        type: "create-skill",
                                        payload: {
                                            sessionId: shown.id,
                                            name: draft.name.trim(),
                                            description: draft.description,
                                            body: draft.body,
                                        },
                                    });
                                    // On error the server's toast explains; the form stays open
                                    if (sent)
                                        setDraft({ ...draft, submitted: true });
                                }}
                            >
                                {draft.submitted
                                    ? "Creating..."
                                    : "Create skill"}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <>
                        <div className="flex min-h-0 flex-col gap-2">
                            <div className="flex items-center justify-between">
                                <span className="text-sm font-medium">
                                    Skills
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                        setDraft({
                                            name: "",
                                            description: "",
                                            body: SKILL_TEMPLATE,
                                            submitted: false,
                                        })
                                    }
                                >
                                    <Plus /> New skill
                                </Button>
                            </div>
                            {!canFilter ? (
                                <>
                                    <p className="text-sm text-muted-foreground">
                                        {agentInfo?.name} always loads all of
                                        its skills:
                                    </p>
                                    <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-md border p-1">
                                        {!skills && (
                                            <p className="flex items-center gap-2 p-2 text-sm text-muted-foreground">
                                                <Loader2 className="size-3.5 animate-spin" />
                                                Loading skills...
                                            </p>
                                        )}
                                        {skills?.length === 0 && (
                                            <p className="p-2 text-sm text-muted-foreground">
                                                No skills found.
                                            </p>
                                        )}
                                        {skills?.map((s) => (
                                            <div
                                                key={s.name}
                                                className="px-2 py-1.5"
                                            >
                                                <span className="block truncate text-sm">
                                                    {s.name}
                                                </span>
                                                <span className="line-clamp-1 text-xs text-muted-foreground">
                                                    {s.description}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                </>
                            ) : (
                                <label className="flex items-center gap-2 text-sm">
                                    <input
                                        type="checkbox"
                                        className="accent-primary"
                                        checked={allSkills}
                                        onChange={(e) =>
                                            setAllSkills(e.target.checked)
                                        }
                                    />
                                    Use all skills (default)
                                </label>
                            )}
                            {canFilter && !allSkills && (
                                <>
                                    <Input
                                        placeholder={`Search ${skills?.length ?? ""} skills...`}
                                        value={search}
                                        onChange={(e) =>
                                            setSearch(e.target.value)
                                        }
                                    />
                                    <div className="max-h-56 min-h-0 space-y-0.5 overflow-y-auto rounded-md border p-1">
                                        {!skills && (
                                            <p className="flex items-center gap-2 p-2 text-sm text-muted-foreground">
                                                <Loader2 className="size-3.5 animate-spin" />
                                                Loading skills...
                                            </p>
                                        )}
                                        {skills && visible.length === 0 && (
                                            <p className="p-2 text-sm text-muted-foreground">
                                                No skills match.
                                            </p>
                                        )}
                                        {visible.map((s) => (
                                            <label
                                                key={s.name}
                                                className="flex cursor-pointer gap-2 rounded px-2 py-1.5 hover:bg-accent"
                                            >
                                                <input
                                                    type="checkbox"
                                                    className="mt-1 accent-primary"
                                                    checked={picked.includes(
                                                        s.name,
                                                    )}
                                                    onChange={() =>
                                                        setPicked((p) =>
                                                            toggle(p, s.name),
                                                        )
                                                    }
                                                />
                                                <span className="min-w-0">
                                                    <span className="block truncate text-sm">
                                                        {s.name}
                                                    </span>
                                                    <span className="line-clamp-1 text-xs text-muted-foreground">
                                                        {s.description}
                                                    </span>
                                                </span>
                                            </label>
                                        ))}
                                    </div>
                                    <p className="text-xs text-muted-foreground">
                                        {picked.length} selected
                                    </p>
                                </>
                            )}
                        </div>

                        <DialogFooter>
                            <Button variant="outline" onClick={onClose}>
                                Cancel
                            </Button>
                            <Button
                                disabled={!canSave}
                                title={
                                    canSave
                                        ? undefined
                                        : "Pick at least one skill"
                                }
                                onClick={() => {
                                    if (!shown) return;
                                    const sent = send(socket, {
                                        type: "update-session-tools",
                                        payload: {
                                            sessionId: shown.id,
                                            skills:
                                                !canFilter || allSkills
                                                    ? []
                                                    : picked,
                                        },
                                    });
                                    if (sent) onClose();
                                }}
                            >
                                Save
                            </Button>
                        </DialogFooter>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
