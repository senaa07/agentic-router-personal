# Provider switching, shared memory, checkpoints and undo

Status: approved 2026-12-13. Items marked **(call)** are the author's choices, not the owner's.

## 1. Why

A task running on one provider can be cut off by a Stop, a usage limit, an error or a crash. Today that work is stranded: each provider's history is private to it, and AgenticRouter keeps only the chat. The owner wants to pick up the same task, with the same or another provider, without explaining it again, and to undo what any provider did.

## 2. Goals

1. After a task ends or is interrupted, continue it with any available provider.
2. Checkpoint every step of every task, whichever provider ran it: the command or file, the result, and what changed.
3. Undo file changes the same way for every provider.
4. One organised project memory, shared by all providers.
5. One set of chat commands that means the same thing for every provider.
6. Pass on only what matters. The full log stays on disk.

**Non-goals:** switching while a task runs; a working Cursor or open-model adapter (they get all of this once their `run()` exists); undoing anything other than files (sent emails, database writes, installed packages); embeddings or memory search.

**Anti-goals:** lots of code, a big test suite, the same validation repeated in several layers, or dumping whole logs into the next provider's context.

## 3. Approaches considered

| | Trade-off |
|---|---|
| A. Log only what providers report | Least code. Codex reports only path and add/edit/delete, and shell edits are missed |
| **B. Snapshot files after each step, in a separate git history (chosen)** | Same for every provider, catches shell edits, gives undo. Costs some disk space |
| C. Agent writes its own checkpoints | Costs tokens and fails on a crash or usage limit |
| Providers' own checkpointing | Claude's is per prompt and misses Bash-only edits. Codex 0.160 lists `undo` as removed. Neither can be used by the other |

Owner's decisions: B; agents write the memory; undo for all providers, following Claude's logic; no full logs in the next provider's context; unified commands.

## 4. Files on disk

In the AgenticRouter repo root, located from the backend's own path. Gitignored, folder mode 700.

```
.AgenticRouter/
  memory/<project>-<workspaceId>/
    MEMORY.md         index: one line per file plus the 5-10 facts that matter most
    project.md        what it is, who uses it, stack, how to run it
    preferences.md    how the owner likes work done
    rules.md          must and must-not
    features.md       built features, one entry each
    plan.md           what is next, in progress, dropped
    decisions.md      decision and reason
    imported/         copy of Claude's own memory for this project (first run only)
  session/<project>-<sessionId>/
    session.md        provider thread ids, and a table of tasks with status
    claude/001.md     checkpoint for task 1 (readable)
    claude/001.jsonl  full step log for task 1
    codex/002.md      task 2, "continues 001"
  history/<project>-<workspaceId>.git    file snapshots
```

- `<project>` is the workspace name with anything outside `[A-Za-z0-9._-]` replaced by `-`. Ids are the MongoDB ids, so two projects with the same name don't collide.
- **(call)** Each provider has one thread per session, so its folder is that provider's session. The thread id is in `session.md` and in each task file.
- **(call)** Snapshots are per project, not per session, so a project is copied once. Each session has its own ref (`refs/sessions/<sessionId>`) and index file.
- Deleting a session removes its folder and ref. Deleting a workspace removes all three of its folders.

## 5. Database

MongoDB is the source of truth for state; the files hold detail. `session.md` and `NNN.md` are generated and never read back by code.

`Session` changes:
- `agent`: now the *current* provider, and can change.
- `threads`: `{ claude?: string, codex?: string, cursor?: string }`. Replaces `agentSessionId`; `migrate()` moves the old value under the session's `agent`.
- `pendingNote?: string`: a note for the next run, such as "files were rolled back".
- `tasks[]`:

```ts
{ n: number; agent: AgentId; prompt: string; messageId: string; continues?: number;
  status: "running" | "done" | "interrupted" | "undone";
  reason?: string;               // why it was interrupted
  base: string;                  // snapshot before the first step
  startedAt: Date; endedAt?: Date }
```

One task is one user message that starts a run.

## 6. Checkpoints

**Adapter change.** `RunContext` gains `onStep(step): Promise<void>`, called when a tool call finishes, and `onTodos(items)`:

```ts
type Step = { name: string; kind: ToolCall["kind"]; file?: string; command?: string;
              ok: boolean; exitCode?: number; output?: string }
```

- Claude: `PostToolUse` and `PostToolUseFailure` hooks. The hook awaits `onStep`, so the snapshot is taken before the next step.
- Codex: `item.completed` for `command_execution`, `file_change`, `mcp_tool_call` and `web_search`.
- Todos: Claude's `TodoWrite`/`TaskCreate`/`TaskUpdate` and Codex's `todo_list`, whichever the provider emits. Progress is blank if it emits none.

**For each step** the backend, through one queue per session:
1. Takes a snapshot if the kind is `edit`, `command`, `mcp` or `other`. Reads are logged without one.
2. Appends a line to `NNN.jsonl`: number, time, step, snapshot id, and files changed with lines added and removed. Output is cut to 4,000 characters.
3. Rewrites `NNN.md`.

```
# Task 1: Add login page
Status: interrupted (usage limit reached)   Provider: claude   Thread: 8f2c…
Started 10:42, ended 10:46   Progress: 2 of 4 todos

Todos: [x] Login form  [x] Route  [ ] Validation  [ ] Logout
1. 10:43 Write src/Login.tsx      +84 -0
2. 10:44 Edit src/App.tsx         +3 -1
3. 10:46 Bash `bun test`          exit 1, no file changes
Last message: "Two tests fail because..."
```

**Status.** A `result` gives `done`. A `stopped` or `error` gives `interrupted`, with the reason. At startup, any task still `running` becomes `interrupted` ("AgenticRouter restarted"), and a reply to that effect is added to the chat.

**If a checkpoint fails** (disk full, git error), the run continues, the step is logged without a snapshot, and the user sees one warning for that task. If the base snapshot fails, the task doesn't start, because undo would be impossible.

### Snapshots

Plain `git` with a separate `GIT_DIR`, `GIT_WORK_TREE` set to the project and an index file per session: `add -A`, `write-tree`, `commit-tree`, `update-ref`. The project's own branches, index and history are never touched. This was tried in a scratch folder, including shell edits, deletions and undoing an undo; on this repo (97 files) the first snapshot took about 0.05 s.

- The project's `.gitignore` applies, plus built-in excludes: `node_modules`, `.env*`, `.git`, `dist`, `build`, `.next`, `.venv`, `.AgenticRouter`.
- Attributes are overridden in the snapshot repo (`* -text -filter`) so bytes are restored exactly.
- Git must be installed. If it isn't, starting a task fails with a clear message.

**Known limits:** ignored files (such as `.env`) and nested git repositories aren't snapshotted, so can't be undone. Codex doesn't wait for us, so a fast next step can land in the previous step's snapshot; the task as a whole is still correct. If two sessions run in one project at once, a step can include the other session's changes.

## 7. Undo

Follows Claude's rules: a restore point per prompt, files are restored, the conversation stays. We also allow restoring to any step.

1. The user picks **Undo** on a task, or types `/undo` for the latest task that isn't undone. Expanding a task lists its steps, each with "Undo from here".
2. A preview lists the files that will change, and the user confirms. A file that no longer matches this session's last snapshot of it is marked "changed since".
3. The backend takes a snapshot first, then restores only the paths changed by this session's steps from that point on, including later tasks. Files it never touched are left alone.
4. Tasks undone from their start become `undone`. Undoing from a later step leaves that task `interrupted`.
5. `pendingNote` tells the next provider which files were rolled back, since its own thread still remembers the edits.

`/redo` restores the snapshot from item 3 and the previous task statuses. It is available until the next task starts. **(call)**

Undo and redo are refused while any session in that project is running.

## 8. Switching and continuing

- The session header gets a provider picker, disabled while a task runs. Unavailable providers show the reason, as today.
- **(call)** Switching is allowed whenever nothing is running, not only after an interruption.
- If the new provider doesn't support the current edit mode, the UI picks one it does and says so. Going from Claude's "ask first" to Codex means Codex won't ask before edits, so this needs a confirmation.
- An interrupted task shows **Continue**, the same as `/continue`. It starts a new task with `continues` set.

What the provider receives:

| Situation | Thread | Context added |
|---|---|---|
| Same provider, nothing happened elsewhere | Resume | Memory reminder, `pendingNote` |
| First run for this provider in the session | New | Memory index, handoff |
| Provider was used earlier, others ran since | Resume | Memory index, handoff for the tasks since |

**Handoff** is built by code with no extra model call, and capped at 6,000 characters:
- the task being continued: its prompt, status, reason and todos
- files changed, with lines added and removed
- failed commands, and the last 5 commands (names and exit codes, no output)
- the last 800 characters of the provider's final message
- earlier tasks, one line each, at most 10
- the path to the full checkpoints, "open only if you need more detail"

If it is over the cap, earlier tasks are dropped first, then commands. The session folder is added to the provider's read-only paths.

`RunContext` gains `context?: string`. Claude receives it through the `UserPromptSubmit` hook's `additionalContext`, so `/skill` prompts keep working. Codex receives it in front of the prompt. The chat shows only what the user typed.

## 9. Memory

Agents maintain it, because only they know the decisions and preferences.

- The backend creates the files in section 4 with headings on the workspace's first task.
- It also copies `~/.claude/projects/<path with non-alphanumerics as ->/memory/*.md` into `imported/`, if that exists. The first agent is asked to sort it into the right files. Claude's own folder is never changed.
- New threads get `MEMORY.md` in context, capped at 3,000 characters. Every run gets a short reminder: the folder path, "read a file when it's relevant", and "before finishing, update what changed".
- Rules given to the agent: one fact per bullet, ending with date and provider; update or remove old bullets rather than adding duplicates; no code, secrets or step logs; `features.md` records what exists, `plan.md` what doesn't yet.
- The memory folder is the only place outside the project an agent may write. Edits there don't ask for approval. `createPolicy` gains `writableRoots`, Claude's sandbox gets `allowWrite`, and both SDKs get `additionalDirectories`.
- In plan mode providers are read-only, so memory isn't updated.
- Memory is information only. It never changes permissions, edit modes or the sandbox.

## 10. Unified commands

Typed in the chat box, with a menu on `/`. Handled by AgenticRouter, so they're identical for every provider.

| Command | What it does | Runs a model? |
|---|---|---|
| `/stop` | Stop the running task | No |
| `/continue` | Continue the latest interrupted task | Yes |
| `/undo`, `/redo` | Section 7 | No |
| `/switch <provider>` | Change provider | No |
| `/status` | Provider, task, progress, files changed | No |
| `/memory` | Show the project memory | No |
| `/compact` | Start a fresh thread on the same provider with memory and a handoff | No |
| `/plan <task>` | Write a plan and stop. Changes no files | Yes |
| `/code-review [focus]` | Review uncommitted changes using our shared prompt. Changes no files | Yes |

**(call)** This starting list is the owner's two examples plus what this feature needs. Adding a command is one entry in a shared table in `packages/commons`.

- Our names win over a provider's command of the same name. Any other `/name` passes through as today.
- **(call)** `/plan` and `/code-review` both run read-only, which is enforced and not just requested: Claude's plan mode (no edits or commands) and Codex's read-only sandbox.
- **(call)** `/plan` always ends at the plan, on every provider. The full plan is saved as `NNN.plan.md` in the session folder, and Claude's approval card isn't shown for it. The user then builds it with their next message, on any provider; the handoff gives the plan's path. Choosing "Plan only" in the edit-mode menu keeps today's behaviour.
- **(call)** Claude can't run `git diff` in plan mode, so for `/code-review` the backend collects the uncommitted diff, including new files, and adds it to the prompt. Above 100,000 characters it sends only the file list, and the agent reads the files. If the project isn't a git repo, it uses this session's changes from our snapshots.
- `/stop` must work while a task runs, so the input accepts it then.
- Results of commands that don't run a model appear as a notice, and aren't saved to the chat.

## 11. Code shape

| File | Change |
|---|---|
| `apps/backend/store.ts` (new) | Paths, step log, checkpoint files, memory setup, handoff text |
| `apps/backend/history.ts` (new) | Snapshot, diff, preview, restore |
| `adapters/types.ts`, `claude.ts`, `codex.ts`, `policy.ts` | `onStep`, `onTodos`, `context`, writable folder |
| `User.ts` | Task lifecycle; `switch-agent`, `continue-task`, `undo`, `redo` and command messages |
| `packages/db`, `packages/commons` | Fields, migration, message types, command table |
| `App.tsx` | Provider picker, Continue and Undo, step list, command menu |

No new dependencies. Incoming messages are validated once, by the existing Zod schemas.

## 12. Security and privacy

- Continuing with another provider sends it the handoff and project memory. The first switch in a session says so.
- Step logs can contain secrets printed by commands. Output is never sent automatically: it isn't in the handoff.
- Confirmed by the owner: the next provider may open the full logs when it needs detail, and anything it opens goes to that company. Blocking this would add little: agents can already read the project, and Codex's sandbox mainly limits writes, not reads. The notice on the first switch mentions the logs.
- File paths for undo come from our snapshots, never from the browser.

## 13. Checks

Two small `bun test` files, nothing more:
- `history.test.ts`: edit, add and delete, undo, redo, and a user's edit to another file surviving.
- `store.test.ts`: the handoff stays under its cap and contains the task, changed files and failed commands.

Then one manual run: start with Claude, stop midway, continue with Codex, undo, redo.

## 14. Done when

1. Stopping Claude midway and continuing with Codex finishes the task without the owner re-explaining it.
2. Killing the backend mid-task leaves an interrupted task with all completed steps, and Continue works.
3. Undo restores the files for a Claude task and a Codex task, including files changed by shell commands.
4. Every command in section 10 behaves the same on Claude and Codex.
5. Memory written by one provider is used by the other.

## 15. How it gets built

Opus 5.5 plans, Sonnet writes, Opus 5.5 reviews. Suggested order, each usable by itself:
1. Checkpoints (storage, snapshots, adapters)
2. Undo and redo
3. Memory, switching and continuing
4. Unified commands

Left to the builder: function names, UI styling, and exact wording of prompts and notices.
