import type { ChatOutgoing, ProjectInfo, SessionInfo } from "./chat";
import type { MemoryOutgoing } from "./memory";
import z from "zod";
import {
    AGENT_IDS,
    type AgentId,
    type EDIT_MODES,
    type ProviderId,
    type THEMES,
} from "./incoming";
import type { ModelsOutgoing } from "./models";

export const WorkspaceCreatedSchema = z.object({
    id: z.string(),
    name: z.string(),
    path: z.string(),
});

export type WorkspaceCreatedSchemaType = z.infer<typeof WorkspaceCreatedSchema>;

export const SessionCreatedSchema = z.object({
    id: z.string(),
    workspaceId: z.string(),
    agent: z.enum(AGENT_IDS),
    // Set on the copy sent to the other tabs: they add the session but keep what they show
    fromOtherTab: z.boolean().optional(),
    // A copy (/fork) comes with its name and chat
    name: z.string().optional(),
    messages: z.custom<Message[]>().optional(),
    // The chat's row, so a copy shows its name and size before it is opened
    session: z.custom<SessionInfo>().optional(),
});

export type SessionCreatedSchemaType = z.infer<typeof SessionCreatedSchema>;

export const MessageAddedSchema = z.object({
    sessionId: z.string(),
    message: z.object({
        id: z.string(),
        role: z.literal("user"),
        payload: z.object({ message: z.string() }),
        // Where it is in the chat, as in ChatMessage
        seq: z.number().optional(),
        n: z.number().optional(),
        at: z.string().optional(),
    }),
});

export type MessageAddedSchemaType = z.infer<typeof MessageAddedSchema>;

export type AssistantMessageAddedType = {
    sessionId: string;
    message: Message;
};

// requestId: set on the answer to (or the error for) a request that had one; never on broadcasts
export type OutgoingMessageType = OutgoingBody & { requestId?: string };
type OutgoingBody =
    | ModelsOutgoing
    | ChatOutgoing
    | MemoryOutgoing
    | {
          type: "workspace-created";
          payload: WorkspaceCreatedSchemaType;
      }
    | {
          type: "session-created";
          payload: SessionCreatedSchemaType;
      }
    | {
          type: "message-added";
          payload: MessageAddedSchemaType;
      }
    | {
          type: "init";
          // Each project with its newest chats, without messages
          workspaces: ProjectInfo[];
      }
    | {
          type: "assistant-message";
          payload: AssistantMessageAddedType;
      }
    | {
          // Streamed live while the agent runs, one per tool call
          type: "tool-use";
          payload: { sessionId: string; tool: ToolUse };
      }
    | {
          type: "workspace-deleted";
          payload: { id: string };
      }
    | {
          type: "session-deleted";
          payload: { id: string };
      }
    | {
          type: "session-updated";
          // tasks: the changed ones, merged into the page's own by n. session: the row of the chat list
          payload: { id: string; agent: AgentId; tasks: Task[]; canRedo: boolean; session?: SessionInfo };
      }
    | {
          type: "task-steps";
          payload: { sessionId: string; n: number; steps: TaskStep[] };
      }
    | {
          type: "undo-preview";
          payload: UndoPreview;
      }
    | {
          // Redo changed nothing: these files changed since the undo. Send redo with force to overwrite them
          type: "redo-conflict";
          payload: { sessionId: string; files: string[] };
      }
    | {
          // Text for the user from a command, as Markdown. Never ends a running task
          type: "notice";
          payload: { sessionId: string; title: string; text: string };
      }
    | {
          type: "session-renamed";
          payload: { id: string; name: string };
      }
    | {
          // Any failed request. sessionId is set when the request was about a session
          type: "error";
          // code "agent-changed": add-message was refused because the session was switched to another provider
          payload: { message: string; sessionId?: string; code?: "agent-changed" };
      }
    | {
          // Sent once per connection, when the SDK's model list is ready
          type: "models";
          payload: { agent: AgentId; models: ModelOption[] };
      }
    | {
          // Sent on connect: which agents exist and which can run here
          type: "agents";
          payload: { agents: AgentInfo[] };
      }
    | {
          // Streamed live: a chunk of the agent's reply text, from the API's text_delta events
          type: "text-delta";
          // at: how many characters came before it, so a tab that joined late neither repeats nor misses any
          payload: { sessionId: string; text: string; at?: number };
      }
    | {
          // Ack for stop-run; the run then ends with an assistant-message of type "stopped"
          type: "stop-requested";
          payload: { sessionId: string };
      }
    | {
          // The agent is paused until the user approves or denies this tool call
          type: "permission-request";
          payload: { sessionId: string; request: PermissionRequest };
      }
    | {
          // The request was answered (by the user, or denied because the run stopped)
          type: "permission-resolved";
          payload: { sessionId: string; requestId: string };
      }
    | {
          // Sent on connect and after any change: the full list
          type: "integrations";
          payload: { integrations: Integration[] };
      }
    | {
          // The project's switched-on integrations changed; the rest of the project is left as the tab has it
          type: "workspace-updated";
          payload: { id: string; integrations: string[] };
      }
    | {
          // Reply to list-skills / create-skill
          type: "skills";
          payload: { sessionId: string; agent: AgentId; skills: SkillInfo[] }; // agent: whose list it is (the session may have been switched since it was asked for)
      }
    | {
          type: "session-tools-updated";
          payload: { id: string; skills: string[] };
      }
    | {
          // Sent on connect and after every update
          type: "settings";
          payload: { settings: ClientSettings };
      }
    | {
          type: "provider-verified";
          payload: { provider: ProviderId; ok: boolean; message: string };
      }
    | {
          // Reply to browse-marketplace (only the tab that asked)
          type: "marketplace";
          payload:
              | { tab: "mcp"; servers: CatalogServer[]; next?: string }
              | { tab: "plugins"; plugins: MarketplacePlugin[] };
      }
    | {
          // The page to open to sign in; never holds a token
          type: "sign-in-url";
          // host: where the page is, to show next to the link; warning: set when the sign-in spans several sites
          payload: { id: string; server: string; url: string; host: string; warning?: string };
      }
    | {
          // How a sign-in ended, for the tab that asked (every tab gets the new integrations list)
          type: "sign-in-finished";
          payload: { id: string; server: string; ok: boolean; message?: string };
      }
    | {
          // How a project's Cursor file stands after a sync (and when a tab connects): names only, never values.
          // `server` is the resolved server name (<plugin>-<server> for a plugin's); no server = the whole file or folder.
          type: "cursor-status";
          payload: { workspaceId: string; written: string[]; problems: { server?: string; text: string }[]; envVars: { server: string; name: string }[] };
      }
    | {
          type: "integration-tested";
          payload: {
              id: string;
              name: string;
              ok: boolean;
              status: string; // e.g. "connected", "failed", "needs-auth"
              error?: string;
          };
      };

// One thing the user fills in before installing a registry server; the value is never echoed back
export type CatalogInput = {
    key: string;
    description?: string;
    required: boolean;
    secret: boolean;
    default?: string;
    choices?: string[];
    repeated?: boolean; // several values, one per line
};
// One way to run a registry server: a package or a remote
export type CatalogOption = {
    kind: "package" | "remote";
    index: number;
    label: string; // e.g. "npm @a/b 1.2.0"
    inputs: CatalogInput[];
    preview: string; // command or URL, with <KEY> where a value goes
    // The registry's own package or remote, so the form builds what will be saved with the same code as the server (run in commons/registry)
    raw?: unknown;
    // Every env var and header that will be saved: fixed values as they are, typed ones as <KEY>
    pairs: { kind: "env" | "header"; name: string; value: string }[];
    // Docker arguments that widen what the container can reach, to show before Install
    warnings?: string[];
    unsupported?: string;
};
// Catalogue text is untrusted: show it as plain text, links only if https
export type CatalogServer = {
    name: string;
    version: string;
    title?: string;
    description: string;
    websiteUrl?: string;
    options: CatalogOption[];
    unsupported?: string; // set when no option can be installed
};
// A plugin as the browser sees it (display fields only)
export type MarketplacePlugin = {
    name: string;
    description: string;
    category?: string;
    homepage?: string;
    author?: string;
    version?: string;
    // Where it is fetched from, shown before Install. https only, never with a user name, password or token.
    // commit: the commit the catalogue pins (absent = the repository's current head is fetched)
    source?: { url: string; commit?: string; ref?: string; path?: string };
    // What the catalogue entry itself declares (the files may hold more or less: the install shows what was found)
    declares?: { skills?: number; commands?: number; agents?: number; hooks?: boolean; mcpServers?: string[]; lspServers?: string[] };
    unsupported?: string;
};

// builtin, argumentHint, aliases: the provider's own commands (Claude's), for the menu and for resolving; the skills picker shows only what is not builtin
export type SkillInfo = { name: string; description: string; builtin?: boolean; prompt?: boolean; argumentHint?: string; aliases?: string[] }; // prompt: the app sends it as a prompt (a Codex builtin without a command of its own)

// An MCP server or plugin, as the browser sees it. Env and header values are never
// sent (they're usually API keys); only their names are.
export type Integration = {
    id: string;
    name: string;
    kind: "stdio" | "http" | "sse" | "plugin";
    trusted: boolean;
    summary: string; // command line, URL or plugin folder
    secretKeys: string[];
    // Plugins: what they contain, what is missing, their servers' names
    parts?: { skills: string[]; commands: string[]; agents: string[]; hooks: boolean; lspServers?: string[] };
    missing?: string[];
    unsupported?: string[]; // plugin parts that can't be used, and why
    needsAuth?: boolean; // a remote server that needs signing in
    serversMissing?: string[]; // plugin: names of its servers that wait for a value
    serversNeedingAuth?: string[]; // plugin: names of its remote servers that need signing in
    servers?: string[];
    // Where it was installed from; none for what was added by hand
    origin?: { catalog: "registry" | "plugins"; name: string; version?: string };
    // Remote servers with a usable stored sign-in: "" is the integration itself, else a plugin's server name
    signedIn?: string[];
};

export type PermissionRequest = {
    requestId: string;
    name: string; // tool name, e.g. "Edit", "Bash", "ExitPlanMode"
    file?: string;
    detail?: string; // what it will do: the diff, command or plan (truncated)
};

// From the SDK's supportedModels(); `value` is what add-message's `model` takes
export type ModelOption = {
    value: string;
    displayName: string;
    description: string;
};

export type Workspace = {
    id: string;
    name: string;
    path: string;
    integrations: string[]; // switched-on Integration ids
    sessions: Session[];
};

export type AgentInfo = {
    id: AgentId;
    name: string; // e.g. "Claude Code"
    available: boolean;
    reason?: string; // why it isn't available (not installed, not implemented...)
    // What the UI may offer for this agent's sessions
    capabilities: {
        skills: boolean; // lists skills
        skillFilter: boolean; // can load just a chosen subset
        integrations: boolean; // MCP servers
        modes: (typeof EDIT_MODES)[number][]; // edit modes it supports
    };
};

export type Session = {
    id: string;
    agent: AgentId;
    name?: string;
    messages: Message[];
    skills?: string[]; // empty/absent = all skills
    tasks: Task[];
    canRedo: boolean;
};

export type Message =
    | {
          id: string;
          role: "user";
          payload: {
              message: string;
          };
      }
    | {
          id: string;
          role: "assistant";
          // "error" = the agent run failed; message holds the reason.
          // "stopped" = the user stopped it; message holds the text streamed until then
          payload: {
              type?: "result" | "error" | "stopped";
              message: string;
              tools?: ToolUse[];
              // Absent if the run crashed before the SDK reported a result
              usage?: Usage;
          };
      };

export type ToolUse = { name: string; file?: string };

// One agent run, from the SDK's result message. Token counts are summed over all its turns.
export type Usage = {
    durationMs: number;
    durationApiMs: number;
    numTurns: number;
    costUsd?: number; // absent when the agent doesn't report cost (Codex)
    inputTokens: number; // uncached input
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    model?: string;
    // Context in use: the last API call's prompt size (input + cache read + cache write) vs the model's window
    contextTokens?: number;
    contextWindow?: number;
    // Local models: measured from the stream, over the whole run
    tokensPerSecond?: number;
    firstTokenMs?: number; // from sending the first request to its first token
};

// App settings as the browser sees them. API keys are never sent: only whether one is set
// and its last 4 characters.
export type ClientSettings = {
    profile: { name: string };
    theme: (typeof THEMES)[number];
    defaults: {
        agent: AgentId;
        mode: (typeof EDIT_MODES)[number];
        models: Partial<Record<AgentId, string>>;
    };
    limits: { maxTurns: number | null; maxBudgetUsd: number | null };
    providers: {
        id: ProviderId;
        name: string; // "Anthropic"
        agents: AgentId[]; // which agents use it
        keySet: boolean;
        keyHint?: string; // "…1234"
        note: string; // e.g. "Leave empty to use your Claude Code login."
    }[];
};

// What a command really did: the route taken, what was sent (cut at 200 characters) and whether the provider's own signal was seen
export type CommandRecord = { name: string; provider: AgentId; route: "command" | "mode" | "prompt"; sent: string; confirmed?: boolean; proof?: string }; // confirmed: not set for a prompt, which has nothing to confirm
export type Todo = { text: string; done: boolean };
export type FileChange = { path: string; added: number; removed: number };
export type Task = {
    n: number;
    agent: AgentId;
    prompt: string;
    messageId: string;
    continues?: number;
    command?: string; // a provider command's name; continuing the task runs it the same way (older tasks: "plan", "code-review")
    commandRun?: CommandRecord;
    status: "running" | "done" | "interrupted" | "undone";
    reason?: string;
    todos: Todo[];
    changedFiles?: number; // how many files the steps changed, counted when the task ended, without what the snapshots leave out (.env, ignored files); absent = not known
    undoneFrom?: number; // steps from this number on were undone
    reverted?: { path: string; from: number }[]; // files an undo has put back while the task stayed: their changes from that step on are gone
    startedAt: string;
    endedAt?: string; // ISO
};
// The latest interrupted task that no later task, not undone, continues. Undone tasks can't be continued either.
export function continuable(tasks: Task[]): Task | undefined {
    return tasks.findLast((t) => t.status === "interrupted" && !tasks.some((c) => c.n > t.n && c.continues === t.n && c.status !== "undone"));
}
// What an undo would change; changedSince = the file differs from what this session last left there
export type UndoPreview = {
    sessionId: string;
    n: number;
    step?: number;
    // restore: back to the state before. merge: only this chat's lines go, later changes stay. conflict: both changed the same lines, so it is left alone unless chosen
    // others: later tasks of other chats in this file
    // action, unsure and others are independent: one file can be a conflict, unsure and have others at once
    // unsure: changed while a command ran, so it may include the user's own edits: left alone unless in overwrite
    files: { path: string; changedSince: boolean; unsure?: boolean; action?: "restore" | "merge" | "conflict"; others?: { sessionId: string; label: string; n: number }[] }[];
};
export type TaskStep = {
    n: number;
    at: string;
    name: string;
    file?: string;
    command?: string;
    ok: boolean;
    exitCode?: number;
    files: FileChange[];
};
