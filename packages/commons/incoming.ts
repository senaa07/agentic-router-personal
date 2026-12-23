import z from "zod";
import type { ChatIncoming } from "./chat";
import type { MemoryIncoming } from "./memory";
import type { ModelsIncoming } from "./models";

// For the backend, which parses catalogue responses with it but has no zod of its own
export { z };

// Mongo ObjectId; checked here so a bad id gets a clear message instead of a Mongo CastError
const objectId = z.string().regex(/^[0-9a-f]{24}$/i, "Invalid id");

// Agent permission modes, and UI themes
export const EDIT_MODES = ["default", "acceptEdits", "plan"] as const;
export const THEMES = ["system", "light", "dark"] as const;

export const CreateWorkspaceSchema = z.object({
    path: z.string().trim().min(1, "Path is required"),
});

export type CreateWorkspaceSchemaType = z.infer<typeof CreateWorkspaceSchema>;

// Coding agents a session can run on. Each has an adapter in apps/backend/src/adapters
export const AGENT_IDS = ["claude", "codex", "cursor", "local"] as const;
export type AgentId = (typeof AGENT_IDS)[number];

export const CreateSessionSchema = z.object({
    workspaceId: objectId,
    // The session's first provider; switch-agent changes it later
    agent: z.enum(AGENT_IDS).default("claude"),
});

export type CreateSessionSchemaType = z.infer<typeof CreateSessionSchema>;

export const AddMessageSchema = z.object({
    sessionId: objectId,
    message: z.string().trim().min(1, "Message can't be empty"),
    // A ModelInfo.value from the "models" list; omitted = the SDK's default
    model: z.string().trim().min(1).max(300).optional(),
    // SDK permission mode. "default" asks before edits and commands; omitted = "default"
    mode: z.enum(EDIT_MODES).optional(),
    // The provider the sender is showing; a mismatch means the session was switched meanwhile
    agent: z.enum(AGENT_IDS).optional(),
    // Task number of an interrupted task this message continues; the server checks it against the stored session
    continues: z.number().int().positive().optional(),
    // A provider command's name (an older tab sends "plan" or "code-review"); the server resolves it for the session's provider
    command: z.string().trim().min(1).max(100).optional(),
});

export type AddMessageSchemaType = z.infer<typeof AddMessageSchema>;

export const CompactSessionSchema = z.object({ sessionId: objectId });
export type CompactSessionSchemaType = z.infer<typeof CompactSessionSchema>;

// What /status, /memory and /diff show
export const SessionInfoSchema = z.object({ sessionId: objectId, what: z.enum(["status", "memory", "diff", "metrics"]) });
export type SessionInfoSchemaType = z.infer<typeof SessionInfoSchema>;

// /effort: a level, "auto" clears it, none shows the current one
export const SetEffortSchema = z.object({ sessionId: objectId, effort: z.enum(["low", "medium", "high", "xhigh", "max", "auto"]).optional() });
export type SetEffortSchemaType = z.infer<typeof SetEffortSchema>;

// /fork: a copy of the session
export const ForkSessionSchema = z.object({ sessionId: objectId });
export type ForkSessionSchemaType = z.infer<typeof ForkSessionSchema>;

export const SwitchAgentSchema = z.object({
    sessionId: objectId,
    agent: z.enum(AGENT_IDS),
});

export type SwitchAgentSchemaType = z.infer<typeof SwitchAgentSchema>;

export const DeleteWorkspaceSchema = z.object({
    workspaceId: objectId,
});

export type DeleteWorkspaceSchemaType = z.infer<typeof DeleteWorkspaceSchema>;

export const DeleteSessionSchema = z.object({
    sessionId: objectId,
});

export type DeleteSessionSchemaType = z.infer<typeof DeleteSessionSchema>;

export const RenameSessionSchema = z.object({
    sessionId: objectId,
    name: z
        .string()
        .trim()
        .min(1, "Name can't be empty")
        .max(100, "Name must be 100 characters or less"),
});

export type RenameSessionSchemaType = z.infer<typeof RenameSessionSchema>;

export const StopRunSchema = z.object({
    sessionId: objectId,
});

export type StopRunSchemaType = z.infer<typeof StopRunSchema>;

// The user's answer to a "permission-request"
export const PermissionResponseSchema = z.object({
    requestId: z.string().min(1),
    allow: z.boolean(),
});

export type PermissionResponseSchemaType = z.infer<
    typeof PermissionResponseSchema
>;

// Task n of a session; step (1-based) = undo from that step on, omitted = the whole task
const taskRef = z.object({
    sessionId: objectId,
    n: z.number().int().positive(),
});

export const ListStepsSchema = taskRef;
export type ListStepsSchemaType = z.infer<typeof ListStepsSchema>;

// n 0 = the server picks the latest task, not undone, that changed files (the typed /undo)
export const UndoSchema = taskRef.extend({ n: z.number().int().nonnegative(), step: z.number().int().positive().optional(), overwrite: z.array(z.string().max(4096)).max(1000).optional() }); // overwrite: files in conflict to put back anyway
export type UndoSchemaType = z.infer<typeof UndoSchema>;

// force: redo even over files that changed since the undo
export const RedoSchema = z.object({ sessionId: objectId, force: z.boolean().optional() });
export type RedoSchemaType = z.infer<typeof RedoSchema>;

// Skills the agent can use in this session's workspace
export const ListSkillsSchema = z.object({
    sessionId: objectId,
});

export type ListSkillsSchemaType = z.infer<typeof ListSkillsSchema>;

export const UpdateSessionToolsSchema = z.object({
    sessionId: objectId,
    // Skill names to load; empty = all discovered skills (the SDK default)
    skills: z.array(z.string().min(1).max(200)).max(500),
});

export type UpdateSessionToolsSchemaType = z.infer<
    typeof UpdateSessionToolsSchema
>;

// Writes <workspace>/.claude/skills/<name>/SKILL.md
export const CreateSkillSchema = z.object({
    sessionId: objectId,
    name: z
        .string()
        .regex(
            /^[a-z0-9][a-z0-9-]{0,63}$/,
            "Skill name: lowercase letters, numbers and dashes",
        ),
    description: z.string().trim().min(1, "Description is required").max(500),
    body: z.string().trim().min(1, "Instructions are required").max(50_000),
});

export type CreateSkillSchemaType = z.infer<typeof CreateSkillSchema>;

// No underscores: MCP tools are named mcp__<server>__<tool>, so "__" would be ambiguous
export const integrationName = z
    .string()
    .regex(
        /^[a-zA-Z0-9-]{1,40}$/,
        "Name: letters, numbers and dashes (max 40)",
    );
const stringRecord = z.record(z.string().min(1), z.string());

const stdioConfig = z.object({
    kind: z.literal("stdio"),
    command: z.string().trim().min(1, "Command is required"),
    args: z.array(z.string()),
    env: stringRecord,
    // The arguments hold a secret: the browser and Cursor's file never get them
    secretArgs: z.boolean().optional(),
});
const remoteConfig = z.object({
    kind: z.enum(["http", "sse"]),
    url: z.url("Enter a valid URL"),
    headers: stringRecord,
    // The URL holds a secret after its host: the browser gets the origin only
    secretUrl: z.literal("path").optional(),
});

export type PluginServer = {
    name: string;
    config: z.infer<typeof stdioConfig> | z.infer<typeof remoteConfig>;
};

// What is stored. A plugin's servers are flattened into the run as "<plugin>-<server>".
export type IntegrationConfig =
    | z.infer<typeof stdioConfig>
    | z.infer<typeof remoteConfig>
    | {
          kind: "plugin";
          path: string;
          version: string;
          source: string;
          servers: PluginServer[];
          parts: {
              skills: string[];
              commands: string[];
              agents: string[];
              hooks: boolean;
              lspServers?: string[]; // language servers (Claude only)
          };
          missing: string[];
          // Parts that can't be used (an MCP bundle, an unreadable server entry, a missing folder)
          unsupported?: string[];
      };

// Adding by hand: a plugin is just its folder (the rest is filled in on install)
export const CreateIntegrationSchema = z.object({
    name: integrationName,
    // Trusted: its MCP tools run without asking, even in "Ask before edits"
    trusted: z.boolean(),
    config: z.discriminatedUnion("kind", [
        stdioConfig,
        remoteConfig,
        z.object({
            kind: z.literal("plugin"),
            path: z.string().trim().min(1, "Plugin folder is required"),
        }),
    ]),
});

export type CreateIntegrationSchemaType = z.infer<
    typeof CreateIntegrationSchema
>;

export const IntegrationIdSchema = z.object({
    id: objectId,
});

export type IntegrationIdSchemaType = z.infer<typeof IntegrationIdSchema>;

// Sign in to / out of a remote server. server: a plugin's server name; omitted = the integration itself
export const SignInSchema = z.object({
    id: objectId,
    server: integrationName.optional(),
});
export type SignInSchemaType = z.infer<typeof SignInSchema>;

// Switch an integration on or off for one project
export const SetIntegrationSchema = z.object({
    workspaceId: objectId,
    id: objectId,
    enabled: z.boolean(),
});
export type SetIntegrationSchemaType = z.infer<typeof SetIntegrationSchema>;

export const TrustIntegrationSchema = z.object({
    id: objectId,
    trusted: z.boolean(),
});
export type TrustIntegrationSchemaType = z.infer<typeof TrustIntegrationSchema>;

// Browse the MCP registry or the plugin catalogue (the backend fetches; the browser never does)
export const BrowseMarketplaceSchema = z.object({
    tab: z.enum(["mcp", "plugins"]),
    search: z.string().trim().max(200),
    cursor: z.string().max(500).optional(),
});
export type BrowseMarketplaceSchemaType = z.infer<typeof BrowseMarketplaceSchema>;

// Install a registry server: the backend fetches the entry again and builds the config from it
export const InstallServerSchema = z.object({
    name: z.string().min(1).max(300), // registry name, e.g. "io.github.x/y"
    version: z.string().min(1).max(100),
    choice: z.object({ kind: z.enum(["package", "remote"]), index: z.number().int().min(0).max(50) }),
    values: z.record(z.string().min(1).max(200), z.string().max(10_000)),
    label: integrationName, // the name it is saved under
    trusted: z.boolean(),
    workspaceId: objectId.optional(), // switch it on here too
});
export type InstallServerSchemaType = z.infer<typeof InstallServerSchema>;

// Install a plugin from the catalogue (the backend fetches the entry again by name)
export const InstallPluginSchema = z.object({
    name: z.string().min(1).max(200), // catalogue name
    label: integrationName.optional(), // the name it is saved under; default: the catalogue name made valid
    trusted: z.boolean(),
    workspaceId: objectId.optional(), // switch it on here too
    // The source and commit the user was shown; the install is refused if the catalogue now says otherwise
    shown: z.object({ url: z.string().max(500), commit: z.string().max(100).optional(), ref: z.string().max(100).optional(), path: z.string().max(300).optional() }).optional(),
});
export type InstallPluginSchemaType = z.infer<typeof InstallPluginSchema>;

// Values for the ${NAME} a plugin's servers still ask for (stored with the integration, never shown again)
export const SetPluginValuesSchema = z.object({
    id: objectId,
    values: z.record(z.string().min(1).max(200), z.string().max(10_000)),
});
export type SetPluginValuesSchemaType = z.infer<typeof SetPluginValuesSchema>;

// API-key providers. Each agent authenticates with one (claude -> anthropic, codex -> openai)
export const PROVIDER_IDS = ["anthropic", "openai", "cursor"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

// A partial update: only the fields present change
export const UpdateSettingsSchema = z
    .object({
        profile: z
            .object({ name: z.string().trim().max(60, "Name is too long") })
            .optional(),
        theme: z.enum(THEMES).optional(),
        defaults: z
            .object({
                agent: z.enum(AGENT_IDS).optional(),
                mode: z.enum(EDIT_MODES).optional(),
                // Model per agent (a value from that agent's model list)
                models: z
                    .partialRecord(
                        z.enum(AGENT_IDS),
                        z.string().trim().min(1).max(300),
                    )
                    .optional(),
            })
            .optional(),
        // null = no limit
        limits: z
            .object({
                maxTurns: z
                    .number()
                    .int()
                    .min(1)
                    .max(500)
                    .nullable()
                    .optional(),
                maxBudgetUsd: z
                    .number()
                    .positive()
                    .max(1000)
                    .nullable()
                    .optional(),
            })
            .optional(),
        // null removes the key (Claude then falls back to the Claude Code login)
        apiKeys: z
            .partialRecord(
                z.enum(PROVIDER_IDS),
                z
                    .string()
                    .trim()
                    .min(8, "That key looks too short")
                    .max(500)
                    .nullable(),
            )
            .optional(),
    })
    .strict();

export type UpdateSettingsSchemaType = z.infer<typeof UpdateSettingsSchema>;

export const VerifyProviderSchema = z.object({
    provider: z.enum(PROVIDER_IDS),
});

export type VerifyProviderSchemaType = z.infer<typeof VerifyProviderSchema>;

// requestId: optional, chosen by the sender; the answer and any error for this request carry it back
export type IncomingMessgageType = IncomingBody & { requestId?: string };
type IncomingBody =
    | ModelsIncoming
    | ChatIncoming
    | MemoryIncoming
    | {
          type: "create-workspace";
          payload: CreateWorkspaceSchemaType;
      }
    | {
          type: "create-session";
          payload: CreateSessionSchemaType;
      }
    | {
          type: "add-message";
          payload: AddMessageSchemaType;
      }
    | {
          type: "delete-workspace";
          payload: DeleteWorkspaceSchemaType;
      }
    | {
          type: "delete-session";
          payload: DeleteSessionSchemaType;
      }
    | {
          type: "rename-session";
          payload: RenameSessionSchemaType;
      }
    | {
          type: "stop-run";
          payload: StopRunSchemaType;
      }
    | {
          type: "permission-response";
          payload: PermissionResponseSchemaType;
      }
    | {
          type: "list-skills";
          payload: ListSkillsSchemaType;
      }
    | {
          type: "update-session-tools";
          payload: UpdateSessionToolsSchemaType;
      }
    | {
          type: "create-skill";
          payload: CreateSkillSchemaType;
      }
    | {
          type: "create-integration";
          payload: CreateIntegrationSchemaType;
      }
    | {
          type: "delete-integration";
          payload: IntegrationIdSchemaType;
      }
    | {
          type: "set-integration";
          payload: SetIntegrationSchemaType;
      }
    | {
          type: "trust-integration";
          payload: TrustIntegrationSchemaType;
      }
    | { type: "sign-in"; payload: SignInSchemaType }
    | { type: "sign-out"; payload: SignInSchemaType }
    | {
          type: "test-integration";
          payload: IntegrationIdSchemaType;
      }
    | {
          type: "browse-marketplace";
          payload: BrowseMarketplaceSchemaType;
      }
    | {
          type: "install-server";
          payload: InstallServerSchemaType;
      }
    | {
          type: "install-plugin";
          payload: InstallPluginSchemaType;
      }
    | {
          type: "set-plugin-values";
          payload: SetPluginValuesSchemaType;
      }
    | {
          type: "update-settings";
          payload: UpdateSettingsSchemaType;
      }
    | {
          type: "verify-provider";
          payload: VerifyProviderSchemaType;
      }
    | { type: "list-steps"; payload: ListStepsSchemaType }
    | { type: "undo-preview"; payload: UndoSchemaType }
    | { type: "undo"; payload: UndoSchemaType }
    | { type: "redo"; payload: RedoSchemaType }
    | { type: "switch-agent"; payload: SwitchAgentSchemaType }
    | { type: "compact-session"; payload: CompactSessionSchemaType }
    | { type: "session-info"; payload: SessionInfoSchemaType }
    | { type: "set-effort"; payload: SetEffortSchemaType }
    | { type: "fork-session"; payload: ForkSessionSchemaType };
