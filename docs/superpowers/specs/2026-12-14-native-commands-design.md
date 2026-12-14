# Provider commands: built-in first

## Why

`/plan`, `/code-review` and `/compact` were rebuilt by AgenticRouter with its own prompts. The owner wants the providers' built-in features used as far as they go, from one central command list, and proof of what really ran.

Owner's decisions: the provider's own command if it exists; else its mode or switch; only if neither exists, a prompt with the user's text. Hooks and checks confirm that the right thing was sent, per provider.

## Approaches

- **A. Own prompts for every provider (until now):** same behaviour everywhere, but ignores what the providers built. Dropped by the owner.
- **B. Pass the typed text through:** works for Claude, but Codex takes "/review" as plain text.
- **C. One list, each adapter maps a command to the provider's own feature (chosen):** with a prompt as the last resort, and the route recorded.

## What was tested (Claude Agent SDK 0.3.286, Codex 0.160.0, real accounts)

| Command | Claude | Proof | Codex (`codex app-server`) | Proof |
|---|---|---|---|---|
| code-review | prompt `/code-review <args>` | hook `UserPromptExpansion`, `command_name` | `review/start` | items `enteredReviewMode`, `exitedReviewMode` |
| plan | `permissionMode: "plan"`, the task as typed | `init.permissionMode` | `turn/start` with `collaborationMode.mode: "plan"` (experimental API) | item `plan` |
| compact | prompt `/compact <args>` | `compact_boundary`, hook `PostCompact` | `thread/compact/start` | item `contextCompaction` |
| others | any name in `supportedCommands()` | `UserPromptExpansion` | skills: input item `{type:"skill", name, path}` from `skills/list` | the item is accepted |

- An unknown Claude command fires no `UserPromptExpansion`; Claude treats it as text.
- Codex threads started by the SDK can be resumed by the app server and the other way round.
- Claude's review runs in a subagent: **the main conversation doesn't know its result**. Codex's does.
- Claude's review runs `git diff ...` through Bash. The app's plan mode denies every command, so it would fail today.
- Claude's `/compact` can refuse ("Not enough messages to compact.").

## Design

### One list, three routes

- App commands stay the app's: stop, continue, undo, redo, switch, status, memory. They work across providers.
- Every other command is resolved on the server, per message, for the session's provider: `resolveCommand(adapter, name, args) -> { route: "command" | "mode" | "prompt" | "refused", ... }`.
  1. The provider has it (live list or a method the adapter maps): **command**.
  2. The provider has a mode for it: **mode**. The user's text is sent as typed, without words of ours.
  3. Known, but not here: **prompt**. Central fallback texts for `code-review`, `plan`, `security-review` and `init`; for a command another provider lists, its description plus the user's text.
  4. Known nowhere: sent as typed, as today.
- **Refused with a hint**, because the app has its own control or they would change the provider's setup past the approval cards: `clear`, `model`, `config`, `mcp`, `resume`, `login`, `logout`, `permissions`, `hooks`, `auto-mode-setup`, `import`, `reload-plugins`, `heapdump`, names starting with `__`, `workflow-launch-exec`.
- A new command is one entry in the list and one line in each adapter that has it.

### Claude

- The command text goes out as the prompt. A `UserPromptExpansion` hook records the name; a different name than the one resolved is blocked.
- `/code-review` runs in plan mode. During a review the policy allows commands that only read git, parsed strictly (`cd` inside the project, `git diff|status|log|show|merge-base|rev-parse|ls-files` with plain arguments, joined by `;` or `&&`, with `2>/dev/null`); `--output`, `--ext-diff`, `--textconv`, `-c` and everything else goes to the approval card. Edits stay denied.
- With `--fix` or `--comment` the review runs in the session's own mode, with the normal approvals.
- The review's result is given to the next run as context (at most 2,000 characters), because Claude doesn't know it.

### Codex

- `adapters/codexServer.ts`: a small client for `codex app-server` over stdio, one process per command run, ended afterwards. Normal messages keep using the SDK.
- Same sandbox, model, MCP servers, plugins and environment as a normal run; approval policy `never`; every request from the server is refused.
- Its items are translated to the SDK's shapes, so the adapter's existing item handling is reused.
- `/code-review` without text: `uncommittedChanges`; `base <branch>` and `commit <sha>`: those targets; other text: `custom` with the user's text.
- API key: the app server ignores `CODEX_API_KEY` and `OPENAI_API_KEY` (tested). With a key from Settings it starts with `-c cli_auth_credentials_store="ephemeral"` and gets `account/login/start { type: "apiKey" }` after `initialize`: the key stays in memory, no `auth.json` is written, and it is never in arguments or logs. Without a key `account/login/start` is never called, so the user's own login is untouched.
- A missing method, or a server that doesn't start: the prompt route, recorded as such.

### Compact

Runs the provider's own compact on the same thread and answers with a notice naming the route. Without a thread there is nothing to compact, and the notice says so. If the provider refuses, its reason is shown. A provider without one gets today's fresh thread. After a compact the session rules are handed over again with the next message.

### Checks

- **Before sending:** the name must be in the provider's live list or the adapter's map; otherwise the next route is taken.
- **While running:** the proof from the table is awaited. `confirmed` is true only with that proof.
- **After:** for `code-review` and `plan`, the project's snapshot before and after is compared; changed files are named in the reply (unless `--fix`).
- **Record:** the task keeps `{ name, provider, route, sent, confirmed, proof }`. `commands.log.md` in the session folder gets a row per command (date, provider, command, route, what was sent, confirmed, files changed). `sent` is cut at 200 characters. `/status` shows the last one.
- **In the chat:** a small line under the reply, e.g. "Claude's own /code-review", "Codex plan mode", "No built-in command: sent as a prompt". Not confirmed is shown as a warning.

### Menu

`/` lists the app's commands, then the provider's, marked with the provider's name. Refused ones are left out.

## Limits

- Reviews differ between providers: each uses its own.
- `/code-review` needs git: Codex's target and Claude's command both read the git diff. Files git tracks are visible to it, also an `.env` that was committed.
- Codex's plan mode is marked experimental by OpenAI; if it goes away, the read-only prompt takes over.

## Plan

Global: small diffs, no new dependency, the layer rule of `apps/backend/README.md`, minimal tests. Sonnet writes, Opus reviews.

1. **Routes, Claude, checks:** commons list and types, `resolveCommand`, fallback prompts, Claude's routes and hook, review policy, record and log, `/status`, review result as context, compact through `adapter.run`.
2. **Codex app server:** the client, item translation, review, plan, compact, skills, fallback.
3. **Screen:** menu with the provider's commands, the line under the reply.

## Changed while building

- **Plans:** in plan mode Claude may write its plan to `~/.claude/plans/*.md`, its own place (a folder of ours outside the project is ignored). `canUseTool` has to be set for Claude to get its "plan finished" tool, also in the normal "Plan only" mode, and an approved plan needs `updatedInput` in the hook's answer.
- **Git reads during a review** run without a card only if the repository's own settings can't start a program and there is no nested repository; checked before every command, settings first.
- **Claude's local built-ins** (`/context`) fire no hook: their proof is an answer without a model call. A failed one shows its reason (`/security-review` needs a remote, `origin/HEAD`).
- **Codex with an API key:** the app server ignores the environment, so it gets an in-memory login; the owner's own login file isn't touched.
- **Codex's review** reports no token usage, so its reply shows none.
- **Names:** compared in lower case, exact names before aliases. Task text after `/plan` can't start with "/".
