import z from "zod";

// One memory for every provider. Only the app writes it; agents get a ready text.
const id = z.string().regex(/^[0-9a-f]{24}$/i, "Invalid id");
export const MEMORY_KINDS = ["rule", "preference", "fact", "decision", "howto"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_SCOPES = ["user", "project", "session"] as const; // user: every project
export type MemoryScope = (typeof MEMORY_SCOPES)[number];
export const MEMORY_TEXT_MAX = 300;

export type MemoryEntry = {
    id: string;
    kind: MemoryKind;
    scope: MemoryScope;
    scopeId: string; // "user", a workspace id or a session id
    key?: string; // the subject ("indentation"): one active entry per key and scope
    text: string;
    saidBy: "user" | "agent";
    source?: { sessionId: string; n: number; seq?: number; agent: string }; // where it was said
    status: "active" | "replaced" | "unsure" | "undone"; // undone: an agent's entry from a task that was undone
    pinned: boolean;
    validUntil?: string; // the user named an end; after it the entry is not sent
    claimed?: boolean; // unsure, and a model says the user said it: "Did you say this?" (confirm-memory)
    createdAt: string;
    updatedAt: string;
    lastUsedAt?: string;
};
// ok: false: the last update failed (error) or no model is set; the prompts stay queued
export type MemoryStatus = { model: string | null; pending: number; running: boolean; meaning: string | null; lastAt?: string; error?: string };

const text = z.string().trim().min(1).max(MEMORY_TEXT_MAX);
export const ListMemoriesSchema = z.object({ workspaceId: id.optional(), sessionId: id.optional() });
export const SaveMemorySchema = z.object({
    id: id.optional(), // set: change that entry
    kind: z.enum(MEMORY_KINDS),
    scope: z.enum(MEMORY_SCOPES),
    workspaceId: id.optional(), // needed for scope project
    sessionId: id.optional(), // needed for scope session
    text,
    pinned: z.boolean().default(false),
});
export const DeleteMemorySchema = z.object({ id });
export const ConfirmMemorySchema = z.object({ id }); // an unsure entry becomes the user's, and active
export const UpdateMemoryNowSchema = z.object({ sessionId: id });

export type MemoryIncoming =
    | { type: "list-memories"; payload: z.infer<typeof ListMemoriesSchema> }
    | { type: "save-memory"; payload: z.input<typeof SaveMemorySchema> }
    | { type: "delete-memory"; payload: z.infer<typeof DeleteMemorySchema> }
    | { type: "confirm-memory"; payload: z.infer<typeof ConfirmMemorySchema> }
    | { type: "update-memory-now"; payload: z.infer<typeof UpdateMemoryNowSchema> };
export type MemoryOutgoing =
    | { type: "memories"; payload: { workspaceId?: string; sessionId?: string; entries: MemoryEntry[]; status: MemoryStatus } }
    | { type: "memories-changed"; payload: Record<string, never> }; // to every tab: ask again if the screen is open
