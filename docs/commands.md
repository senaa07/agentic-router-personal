# Commands

Type `/` in the message box. "App" = AgenticRouter runs it, the same for every provider. "Provider" = the provider runs it. "Hint" = not run; the app says why or where to find it. Aliases (both providers, unless the provider lists the name itself): `review` = `code-review`, `btw` = `side`, `branch` = `fork`, `cost` and `stats` = `usage`.

## Claude

| Command | Who runs it | Note |
|---|---|---|
| stop, continue, undo, redo, switch, status, memory, compact | App | |
| effort, diff, metrics, rename, fork | App | `/effort low\|medium\|high\|xhigh\|max\|auto` is saved on the session. `/diff`: uncommitted changes plus untracked names, only in the project's own folder, cut at 100,000 characters. `/fork`: a copy with the chat, rules (checked again from task 1), what the thread was told, and the thread; no tasks or undo history |
| plan | Provider | plan mode, read-only |
| code-review (review) | Provider | read-only unless `--fix` or `--comment` |
| side (btw) | Provider | answered in a copy of the thread; the thread stays as it was |
| goal, usage (cost, stats), recap, init | Provider | its own; `recap` and `init` fall back to a prompt if it doesn't list them |
| Its other listed commands and skills | Provider | run as typed |
| clear, new, model, config, mcp, resume, login, logout, permissions | Hint | the app has its own control |
| ps, apps, memories | Hint | Codex only |
| skills, hooks, plugin | Hint | skills are in the `/` menu; hooks and plugins are not changed here |
| advisor, autocompact, color, output-style, fast, focus, reload-skills, extra-usage, usage-credits, design-consent, design-revoke | Hint | listed by Claude but they do nothing in a run per message |
| theme | Hint | terminal looks aren't used |
| the rest of the documented list (access, add-dir, agents, export, help, ide, voice, ...) | Hint | only works in Claude Code's own terminal |
| doctor, run, design, design-sync, team-onboarding, list-agents, batch, loop, debug, ... | Provider | when Claude lists them; otherwise a hint |

Claude Code doesn't list some documented commands (/schedule, /batch, ...) every time: then the app says so, it never sends them as text. A name that is a skill of yours is yours, even if a provider command has the same name (`/branch` too). `/side` takes words, not a command.

A reply that is only "/x isn't available ..." counts as an error, never as confirmed.

## Codex

| Command | Who runs it | Note |
|---|---|---|
| stop, continue, undo, redo, switch, status, memory, compact, effort, diff, rename, fork | App | as above (`/compact` is Codex's own compact) |
| plan, code-review (review) | Provider | plan mode and review, through the app server |
| side (btw) | Provider | an ephemeral fork of the thread |
| goal | Provider | `/goal <objective>` sets it and follows every turn until it is complete, paused, blocked or out of budget; `/goal` shows it; `pause`, `resume`, `clear`. Stop, an error or a stuck goal pause it, and a goal a crash left active is paused before the next run on that thread (if that fails, nothing runs) |
| usage (cost, stats) | Provider | rate limits and tokens (when there are any); no model turn |
| ps | Provider | background terminals of the thread |
| skills, hooks, plugins, apps, memories | Provider | view only, no model turn; `/apps` shows only connected, enabled apps |
| recap, init | App | a prompt, with no lookup first |
| Its skills | Provider | run as skills |
| clear, new, model, config, mcp, resume, permissions, import, logout | Hint | the app has its own control |
| fast | Hint | pick it in the app's own controls |
| vim, theme | Hint | terminal looks aren't used |
| ide, keymap, agents, archive, delete, copy, exit, approve, feedback, mention, presets, voice, export, cd, worktree, ... | Hint | only works in Codex's own terminal |

A skill of your own with the same name as a hinted command still runs. Names the app runs through the provider itself (`usage`, `goal`, `side`, and on Codex `skills`, `hooks`, `plugins`, `apps`, `memories`, `ps`) come before a skill of that name.
