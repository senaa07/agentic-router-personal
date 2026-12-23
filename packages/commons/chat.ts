import z from "zod";
import type { AgentId } from "./incoming";
import type { Message, PermissionRequest, Task, ToolUse } from "./outgoing";

// Long chats: a page gets the list of chats first, then the messages of the open one in pages of PAGE_SIZE

const id = z.string().regex(/^[0-9a-f]{24}$/i, "Invalid id");
const seq = z.number().int().min(0);
export const PAGE_SIZE = 50;
export const MAX_MESSAGE_CHARS = 200_000;

// At most one of before, after, around (a seq). None: the newest page
export const OpenSessionSchema = z
    .object({ sessionId: id, before: seq.optional(), after: seq.optional(), around: seq.optional() })
    .refine((o) => [o.before, o.after, o.around].filter((x) => x !== undefined).length <= 1, "Use one of before, after, around");
export const ListSessionsSchema = z.object({ workspaceId: id, before: z.string().max(100).optional() }); // before: the cursor of the last answer
export const SearchChatsSchema = z.object({ query: z.string().trim().min(2).max(200), workspaceId: id.optional() });
export const TaskDiffSchema = z.object({ sessionId: id, n: z.number().int().min(1) });

export type ChatMessage = Message & { seq: number; n?: number; at: string }; // n: the task it belongs to
export type SessionTotals = { responses: number; durationMs: number; inputTokens: number; outputTokens: number; costUsd?: number; contextTokens?: number; contextWindow?: number };
export type SessionInfo = {
    id: string;
    agent: AgentId;
    name?: string;
    title?: string; // the start of the first prompt
    skills?: string[];
    canRedo: boolean;
    count: number; // messages
    totals: SessionTotals;
    updatedAt: string; // ISO
    running: boolean;
    waiting: boolean; // an approval card is open
    continuable?: number; // the task that can be continued
};
// A project as `init` sends it: its newest PAGE_SIZE chats. next: more of them, for list-sessions' before
export type ProjectInfo = { id: string; name: string; path: string; integrations: string[]; sessions: SessionInfo[]; next?: string };
// A run in progress, for a tab that opens or reloads the chat. text-delta's `at` continues from text.length
export type LiveState = { text: string; tools: ToolUse[]; approvals: PermissionRequest[]; stopping: boolean; startedAt: string };
export type SearchHit = { sessionId: string; workspaceId: string; label: string; seq?: number; text: string; at: string }; // no seq: the chat's name matched

export type ChatIncoming =
    | { type: "open-session"; payload: z.infer<typeof OpenSessionSchema> }
    | { type: "list-sessions"; payload: z.infer<typeof ListSessionsSchema> }
    | { type: "search-chats"; payload: z.infer<typeof SearchChatsSchema> }
    | { type: "task-diff"; payload: z.infer<typeof TaskDiffSchema> };
export type ChatOutgoing =
    // tasks: those of these messages. live: only while a run is in progress and only for the newest page
    | { type: "session-page"; payload: { session: SessionInfo; messages: ChatMessage[]; tasks: Task[]; hasOlder: boolean; hasNewer: boolean; at: "latest" | "before" | "after" | "around"; live?: LiveState } }
    | { type: "session-list"; payload: { workspaceId: string; sessions: SessionInfo[]; next?: string } }
    | { type: "search-results"; payload: { query: string; hits: SearchHit[] } }
    | { type: "task-diff"; payload: { sessionId: string; n: number; diff: string; files: string[]; cut: boolean } };
