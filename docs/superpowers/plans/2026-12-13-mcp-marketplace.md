# MCP and plugin marketplace: plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Sonnet implements, Opus reviews.

**Goal:** Install MCP servers and plugins once, use them in Claude, Codex and the Cursor editor, with an on/off switch per project.
**Architecture:** The backend owns catalogues, installs and secrets. `resolveIntegrations(workspace)` turns what a project has on into the `RunIntegration[]` the adapters already take.
**Tech stack:** Bun, TypeScript, Zod, Mongoose, React 19, `@modelcontextprotocol/sdk` ^1.31.0 (already in the lockfile through the Claude SDK).
**Spec:** `docs/superpowers/specs/2026-12-13-mcp-marketplace-design.md` (the authority; read the sections each task names)

## Global constraints

- Work only in the worktree. Never touch the main checkout, ports 8080/3000/27017, any `.env`, or the real `~/.codex`, `~/.claude`, `~/.cursor`. Tests use temp folders and a temp `CODEX_HOME`.
- Smallest code that works; no new dependency besides the one above. Match each file's formatting.
- Secrets (env and header values, secret arguments, tokens) never reach the browser, logs, errors or `.cursor/mcp.json`.
- Every incoming message has a Zod schema in `packages/commons/incoming.ts`. Catalogue responses are parsed with Zod too.
- Fix root causes; never swallow an error silently.
- Commits: no Claude attribution, no co-author. Stage files by name.
- Tests only where a task lists them, all in `apps/backend/marketplace.test.ts`.

## Review focus

1. A plugin or catalogue entry escaping its folder (`path: "../.."`, symlinks, a name with `/`).
2. A secret showing up in `summary`, an error text or `.cursor/mcp.json`.
3. The user's own entries in `.cursor/mcp.json` changed or lost.
4. A project getting something that was turned on in another project.
5. Uninstall, or a failed install, leaving files, switches or Cursor entries behind.

### Task 1: per-project integrations (spec 6, 7, 10)

**Files:** `packages/db/index.ts`, `packages/commons/{incoming,outgoing}.ts`, create `apps/backend/integrations.ts`, modify `apps/backend/User.ts`, `apps/frontend/src/App.tsx`, `apps/frontend/src/context/AppContext.tsx`

**Produces:**
- `Workspace.integrations: ObjectId[]` (default `[]`), `Workspace.cursorServers: string[]` (default `[]`); `Session.integrations` removed. The browser's `Workspace` type gains `integrations: string[]`.
- `IntegrationConfig` and stored type: stdio gains `secretArgs?: boolean`; plugin becomes `{ kind: "plugin", path, version, source, servers: PluginServer[], parts: { skills: string[], commands: string[], agents: string[], hooks: boolean }, missing: string[] }`, `PluginServer = { name: string, config: stdio | http | sse }`. The manual-add schema keeps `{ kind: "plugin", path }`. `auth?: Record<serverName, unknown>` and `values?: Record<string, string>` are stored beside `config`.
- `resolveIntegrations(workspaceId): Promise<RunIntegration[]>`: the plugin entry plus its servers as `<plugin>-<server>`, with the plugin's `trusted`.
- `handleIntegration(msg): Promise<OutgoingMessage | null>` holding the moved handlers.
- Messages: `set-integration { workspaceId, id, enabled }`, `trust-integration { id, trusted }`. Changes broadcast `integrations` and `workspace-updated` to every tab. `update-session-tools` keeps only `skills`.
- Outgoing `Integration` gains `parts?`, `missing?`, `needsAuth?`, `servers?: string[]`. `summary` hides arguments when `secretArgs` is set.

- [ ] Migration in `migrate()` as the spec describes, safe to run twice
- [ ] Refuse a toggle, trust change or uninstall while a task runs in an affected project (`runningSessions`)
- [ ] The existing dialogs keep working: the session dialog shows skills only, the Integrations dialog gets a switch for the current project (replaced in Task 6)
- [ ] `bun test`, backend type check, commit `feat: integrations are switched on per project`

### Task 2: catalogues and MCP install (spec 3, 4)

**Files:** create `apps/backend/catalog.ts`, `apps/backend/marketplace.test.ts`; modify `integrations.ts`, commons

**Produces:**
- `searchServers(search: string, cursor?: string): Promise<{ items: CatalogServer[]; next?: string }>`
- `listPlugins(): Promise<CatalogPlugin[]>` (cached for an hour; failures aren't cached)
- `buildConfig(server: RegistryServer, choice: { kind: "package" | "remote"; index: number }, values: Record<string, string>): IntegrationConfig`
- Messages: `browse-marketplace { tab: "mcp" | "plugins", search, cursor? }` -> `marketplace`; `install-server { name, version, choice, values, label, trusted, workspaceId? }`
- `CatalogServer` carries each option's inputs (`key`, `description`, `required`, `secret`, `default`, `choices`), a command preview with `<KEY>` placeholders, and `unsupported?: string`

- [ ] Tests, failing first: npm `{identifier:"@a/b", version:"1.2.0", packageArguments:[{type:"positional",value:"mcp"}]}` -> `npx` `["-y","@a/b@1.2.0","mcp"]`; pypi -> `uvx` `["x==0.1.2", ...]`; oci with a runtime argument `-e GITHUB_TOKEN={token}` (secret) -> args contain `-e`, `GITHUB_TOKEN` and not the value, and env holds it; a missing required value throws an error naming the key; a secret positional argument sets `secretArgs: true`
- [ ] Implement. An OCI identifier may already include its tag. An unknown `{x}` stays as it is
- [ ] Try the real registry with `github`, `filesystem` and an empty search; report any entry shape that fails to parse
- [ ] Commit `feat: browse the MCP registry and install servers`

### Task 3: plugins for both agents (spec 5)

**Files:** create `apps/backend/plugins.ts`; modify `integrations.ts`, `adapters/codex.ts`, `adapters/claude.ts`, commons, the test file

**Produces:**
- `installPlugin(entry: CatalogPlugin | { path: string }, name: string): Promise<PluginConfig>`, `removePlugin(name)`, `ensureCodexCopy(name, config)`
- Messages: `install-plugin { name, workspaceId?, trusted }`, `set-plugin-values { id, values }`; `create-integration` with a plugin folder uses `installPlugin`
- `codex.ts`: passes `plugins: { "<name>@agenticrouter": { enabled: true } }`; `capabilities` and `test()` no longer say plugins are Claude-only; `listCommands` includes plugin skills

- [ ] Tests, failing first: a plugin with `.mcp.json` using `${CLAUDE_PLUGIN_ROOT}` and `${TOKEN}` -> servers extracted with the real path, `missing: ["TOKEN"]`, no MCP servers left in the installed copy; `path: "../x"` and a symlink to outside are refused; `commands/fix.md` -> `skills/fix/SKILL.md` in the Codex copy, with no `hooks` folder
- [ ] Fetch with `git init`, `git fetch --depth 1 <url> <sha>`, `git checkout`, with `GIT_TERMINAL_PROMPT=0`, `-c core.hooksPath=/dev/null`, `-c protocol.allow=never -c protocol.https.allow=always`. Build in a temp folder under `.AgenticRouter/plugins` and rename when complete
- [ ] Check with the bundled `codex ... debug prompt-input` and a temp `CODEX_HOME` that a real catalogue plugin's skill appears only when enabled
- [ ] Commit `feat: plugins work in Claude and Codex`

### Task 4: sign-in for remote servers (spec 8)

**Files:** create `apps/backend/oauth.ts`; modify `integrations.ts`, `apps/backend/package.json`, commons

**Produces:** `startSignIn(id, server): Promise<{ url: string }>`, `accessToken(id, server): Promise<string | null>` (refreshes; null = sign in again), messages `sign-in { id, server? }` -> `sign-in-url`, then `integrations` when finished, and `sign-out { id, server? }`

- [ ] `resolveIntegrations` adds the header; a server that can't get a token is left out and named in a note shown in the chat
- [ ] Check against a local throwaway OAuth server (metadata, registration, authorize, token with refresh): sign in, expired token refreshes, wrong `state` refused, 5 minute limit, port closed afterwards
- [ ] Commit `feat: sign in to remote MCP servers once for every agent`

### Task 5: Cursor editor (spec 9)

**Files:** create `apps/backend/cursorConfig.ts`; modify `integrations.ts`, the test file

**Produces:** `syncCursor(workspace, servers: RunIntegration[], oauth: Set<string>): Promise<{ written: string[]; problems: string[]; envVars: string[] }>`, called after install, toggle, value change, sign-in or out, uninstall and workspace delete. The result is sent as `cursor-status { workspaceId, ... }`.

- [ ] Tests, failing first: the user's own entry and other top-level keys survive adding and removing; no env or header value appears in the file and the env file has mode 600; invalid JSON is left byte for byte and reported; a name the user already uses is reported, not replaced
- [ ] Commit `feat: write a project's MCP servers for the Cursor editor`

### Task 6: the Marketplace screen (spec 1, 5, 6, 7, 8, 9)

**Files:** create `apps/frontend/src/Marketplace.tsx`; modify `App.tsx`, `AppContext.tsx`

- [ ] One dialog from the top bar with a project picker (starts on the open project) and three tabs: MCP servers, Plugins, Installed. It replaces `IntegrationsDialog`
- [ ] MCP servers: search (300 ms delay), Load more, Install opens a form with the inputs, the exact command or URL, and the trust switch. Plugins: search and category, source repository, what it contains, what Codex won't get. Installed: per-project switch, trust switch, Claude / Codex / Cursor badges with the reason when one won't use it, Test, Sign in/out, fill in missing values, Uninstall (asks first), and the manual add form
- [ ] Loading, empty, error-with-Retry and already-installed states; keyboard and screen-reader labels; light and dark
- [ ] Commit `feat: marketplace screen`

### Task 7: final review and real run (controller)

- [ ] Opus reviews the whole branch; one fix round
- [ ] Browser check, then a real run with Claude and Codex in a temp project: an npm server, a remote server, a catalogue plugin; on in one project and off in another; uninstall leaves nothing behind
- [ ] Merge into `dev`; `main` only when the owner says so
