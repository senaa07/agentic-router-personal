# More provider commands: design and plan

**Why:** the owner wants one central `/` list that covers most (about 80%) of what each provider's docs list, run by the provider itself, not rebuilt as prompts. Today Claude's live list passes through unchecked and Codex has three commands plus skills.

**Sources (read 2026-12-14):** code.claude.com/docs/en/commands, learn.chatgpt.com/docs/developer-commands, Codex 0.160.0's own protocol (`codex app-server generate-ts --experimental`), and real probes of both.

**Goal:** every documented command of both providers is either (a) run by the provider, (b) done by the app for both, or (c) answered with a one-line hint saying why not or where to find it. None is silently sent as text.

**Not doing:** terminal looks (`/theme`, `/vim`, ...), account and setup changes (login, config, plugins install), cloud hand-offs.

## Found by probing
- Claude LISTS commands it then refuses: the reply is `/x isn't available in this environment.` or `/focus isn't available here yet`, 0 turns, success. Today that counts as confirmed. It is a failure.
- `/effort`, `/color`, `/output-style`, `/reload-skills` only last for one process; the app starts one per message, so they do nothing. `/autocompact <n>` writes the owner's `settings.json`.
- Codex `thread/goal/set` starts turns by itself and reports `thread/goal/updated` with `active | paused | blocked | usageLimited | budgetLimited | complete`.
- `thread/fork` with `ephemeral: true` needs `excludeTurns: true`. `app/list` took more than 25 s: give it 60 s and report a timeout as an error.

## Commands
**Aliases, both providers** (an exact name in the live list wins): `review`=code-review, `btw`=side, `branch`=fork, `cost` and `stats`=usage.

**App commands, the same for both:**
| command | does |
|---|---|
| `/effort <low\|medium\|high\|xhigh\|max\|auto>` | saved on the session; given to Claude as its `effort` option and to Codex as its reasoning effort (SDK option `modelReasoningEffort` and app-server config `model_reasoning_effort`; both know `max`). `auto` clears it. No argument: shows the current one |
| `/diff` | the project's uncommitted changes, untracked file names included, in the notice dialog. Our own git call: refuse if `gitRunsPrograms`, and pass `-c core.fsmonitor=false --no-ext-diff --no-textconv`. Cut at 100,000 characters and say so. No repository: say so |
| `/rename <name>` | the existing rename-session message |
| `/fork` | a new session in the same workspace: the provider's own fork (Codex `thread/fork`, Claude SDK `forkSession`), the chat messages and the session rules copied, the thread's cost total copied; tasks and undo history are NOT copied. No thread yet: say so |

**Provider commands:**
| command | Claude | Codex (app server) |
|---|---|---|
| `/side <question>` | `resume` + `forkSession: true` + `persistSession: false` | ephemeral fork + `turn/start` |
| `/goal ...` | its own `/goal` | `<objective>`: `thread/goal/set`, follow ALL turns until the goal leaves `active`; none: `get`; `pause`, `resume`, `clear` |
| `/usage` | its own | `account/rateLimits/read` + `account/usage/read`: used percent, window, reset time, tokens. Never print account ids |
| `/ps` | hint | `thread/backgroundTerminals/list` |
| `/skills` `/hooks` `/plugins` `/apps` `/memories` | hint | view only: `skills/list`, `hooks/list`, `plugin/installed`, `app/list`, `memory/status` |
| `/recap` | its own | prompt (FALLBACKS) |
| `/init` | its own | prompt (exists) |

- `/side` is read-only, and never becomes the session's thread (`onThread`/`onSession` not called). No thread yet: an error saying there is nothing to ask about.
- Codex view commands make no model turn: the text is the reply, proof `answered`. They need no thread, except `/ps`.
- **A Codex goal must never be left active when the run ends early** (Stop, error, or no new turn within 30 s of a finished one): set it to `paused` (bounded, 2 s) before the server is killed; otherwise a later resume would start working by itself. The reply says how the goal ended.
- Proofs: goal = `thread/goal/updated` seen; side = the fork's id differs from the thread's; view = the answer.

**Refused with a hint:** a per-provider table in commons (`NOT_HERE`) for every other documented command. The hint is short and useful: where the app has it ("Pick the model next to the message box"), or "Only works in Claude Code's own terminal." Claude's listed-but-useless ones go there too (`advisor`, `agents`, `autocompact`, `color`, `output-style`, `fast`, `focus`, `reload-skills`, `extra-usage`, `usage-credits`, `design-consent`, `design-revoke`), so the menu hides them.

**Safety net:** a Claude reply that is only `/name isn't available ...` is an error, never confirmed.

## Documented names (the test's list)
Claude: access add-dir advisor agents artifacts auto-mode-setup autocompact autofix-pr background batch branch btw bug cd changelog chrome claude-api clear code-review color compact config context copy cost dataviz debug deep-research design design-login design-sync desktop diff doctor effort exit export fast feedback fewer-permission-prompts focus fork goal heapdump help hooks ide import init insights install-github-app install-slack-app keybindings list-agents login logout loop mcp memory mobile model output-style passes permissions plan plugin powerup privacy-settings radio rate-limit-options recap release-notes reload-plugins reload-skills remote-control remote-env rename restart resume review rewind run run-skill-generator sandbox schedule scroll-speed security-review setup-bedrock setup-vertex ship simplify skill-doctor skills stats status statusline steward stickers stop subtask tags tasks team-onboarding teleport terminal-setup theme tui ultrareview update-config upgrade usage usage-credits verify voice web-setup workflows
Codex: permissions ide config keymap vim setup-default-sandbox agents subagents apps plugins hooks clear rename archive delete compact copy diff exit experimental approve memories skills import feedback init logout mcp mention model presets fast daybreak voice plan goal ps stop fork app side btw raw resume new quit review status usage debug-config statusline title theme pets tui export recap cd pwd worktree daemon warnings

## Plan
1. Commons + backend: aliases, `NOT_HERE`, the safety net, the Codex commands, `/side`, `/effort`, `/diff`, `/fork`.
2. Frontend: the new app commands in the menu and handled; `docs/commands.md`: one table per provider (command, who runs it, note).
3. Tests (few, behavior only): every documented name resolves to something other than "unknown" for its provider (with Claude's live list as a fixture); the safety net; a goal over two turns, stopped, and stuck, each leaving no active goal; `/side` keeps the session's thread; `/fork`; `/diff` on a repository whose config starts a program; effort reaching both adapters.
