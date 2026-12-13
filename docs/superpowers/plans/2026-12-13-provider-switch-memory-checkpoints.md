# Provider Switching, Memory, Checkpoints and Undo: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Checkpoint every step of every task, undo it, and continue it on any provider with shared project memory.

**Architecture:** Adapters report finished steps through `RunContext`. `history.ts` snapshots the project into a separate git repo, `store.ts` writes the files under `.AgenticRouter/`, and `tasks.ts` ties both to the task state in MongoDB. The UI parses commands and sends typed messages.

**Tech Stack:** Bun, TypeScript, Mongoose, Zod, React 19, the git CLI. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-13-provider-switch-memory-checkpoints-design.md`

**Who does what:** Opus 5.5 planned, Sonnet implements, Opus 5.5 reviews.

## Global Constraints

- No new dependencies. Smallest diff that works. Mark deliberate shortcuts with a `// ponytail:` comment.
- Only two test files: `apps/backend/history.test.ts` and `apps/backend/store.test.ts`. Run with `bun test` in `apps/backend`.
- Validate incoming messages once, with Zod in `packages/commons/incoming.ts`. Don't re-check elsewhere.
- Type check with `bunx tsc --noEmit` in `apps/backend` (clean today) and `apps/frontend` (only the existing errors in `build.ts` are allowed).
- 4-space indent, matching the surrounding code.
- Caps in characters: step output 4,000; handoff 6,000; memory index 3,000; last message 800; review diff 100,000.
- Never run git against the project's own repo except the read-only commands in Task 8.
- Commit only the files a task names; never `git add -A`. `README.md` and `.vscode/` hold the owner's own uncommitted changes.
- Commit messages carry no Claude co-author or attribution.

## Review Focus

1. File names with glob characters, spaces or accents (`app/[id]/page.tsx`): undo restores exactly that file. Test in Task 1.
2. A stale `index.lock` left by a crash: the next task still snapshots. Test in Task 1.
3. A half-written last line in the step log after a crash: the other steps still load. Test in Task 2.
4. The owner edits a file after the agent did: the undo preview marks it "changed since". Test in Task 2.
5. A very long pasted prompt: the handoff stays under its cap and still names the changed files. Test in Task 6.

## Files

| File | Responsibility |
|---|---|
| `apps/backend/history.ts` (new) | Snapshot, diff, restore |
| `apps/backend/store.ts` (new) | Paths, step log, checkpoint files, undo planning, memory files, handoff text. No database access |
| `apps/backend/tasks.ts` (new) | Task lifecycle, recovery, undo and redo: joins the database, `history.ts` and `store.ts`. Not in the spec's list; keeps this out of the 790-line `User.ts` |
| `packages/commons/commands.ts` (new) | Command table and parser |
| `apps/frontend/src/TaskPanel.tsx` (new) | Task row, step list, undo dialog; keeps this out of the 2,960-line `App.tsx` |

---

### Task 1: Snapshots

**Files:** Create `apps/backend/history.ts`, `apps/backend/history.test.ts`

**Interfaces, produces:**

```ts
export type FileChange = { path: string; added: number; removed: number };
export type Repo = { dir: string; workTree: string; index: string; ref: string };
export async function openRepo(dir: string, workTree: string, sessionId: string): Promise<Repo>;
export async function snapshot(repo: Repo): Promise<string>;               // commit id
export async function diff(repo: Repo, from: string, to: string): Promise<FileChange[]>;
export async function restore(repo: Repo, items: { path: string; from: string }[]): Promise<void>;
export async function dropSession(dir: string, sessionId: string): Promise<void>;
```

- [ ] **Step 1: Write the failing tests.** Each uses a fresh `mkdtemp` project that is itself a git repo with one commit. Assertions:

```ts
test("restores edited, added and deleted files, then redoes it", async () => {
    // a.txt "one" -> "two", b.txt added, del.txt deleted between c0 and c1; mine.txt edited after c1
    expect((await diff(repo, c0, c1)).map((f) => f.path).sort()).toEqual(["a.txt", "b.txt", "del.txt"]);
    const pre = await snapshot(repo);
    await restore(repo, ["a.txt", "b.txt", "del.txt"].map((path) => ({ path, from: c0 })));
    expect(await read("a.txt")).toBe("one");
    expect(await exists("b.txt")).toBe(false);
    expect(await read("del.txt")).toBe("gone");
    expect(await read("mine.txt")).toBe("my edit");
    await restore(repo, ["a.txt", "b.txt", "del.txt"].map((path) => ({ path, from: pre })));
    expect(await read("a.txt")).toBe("two");
    expect(await exists("del.txt")).toBe(false);
    // the project's own git: same HEAD as at the start, nothing staged
});
test("treats file names literally", async () => {
    // app/[id]/page.tsx and app/i/page.tsx both edited; restore only the first
    expect(await read("app/[id]/page.tsx")).toBe("old");
    expect(await read("app/i/page.tsx")).toBe("new");
    // "sp ace é.txt" comes back from diff() with exactly that name
});
test("recovers from a stale index.lock", async () => {
    await Bun.write(repo.index + ".lock", "");
    await snapshot(await openRepo(dir, project, sessionId)); // doesn't throw
});
```

- [ ] **Step 2:** Run `cd apps/backend && bun test history`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** One private `git(repo, args)` helper using `Bun.spawn` that throws an `Error` with stderr on a non-zero exit. Decisions:
  - Env: `process.env` without any `GIT_*`, plus `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_LITERAL_PATHSPECS=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_SYSTEM=/dev/null`, and author and committer `AgenticRouter <local@agenticrouter>`.
  - `openRepo`: if `Bun.which("git")` is null, throw `Git isn't installed. AgenticRouter needs it for checkpoints.` Run `init --bare` when `dir/HEAD` is missing. Write `info/exclude` (`node_modules`, `.env*`, `.git`, `dist`, `build`, `.next`, `.venv`, `.AgenticRouter`) and `info/attributes` (`* -text -filter -ident`). `index` is `dir/index-<sessionId>`, `ref` is `refs/sessions/<sessionId>`. Delete a leftover `<index>.lock`; callers hold the session lock, so nobody else is using it.
  - `snapshot`: `add -A`, `write-tree`, `commit-tree` with the ref's current commit as parent if it has one, `update-ref`.
  - `diff`: `diff --numstat --no-renames -z`; a binary file's `-` counts as 0.
  - `restore`: for each item, if `ls-tree -z --name-only <from> -- <path>` is empty, `rm(join(workTree, path), { force: true })`; otherwise `restore --source=<from> --worktree -- <path>`.
  - `dropSession`: delete the ref and index file. No error if they're missing.
- [ ] **Step 4:** Run `bun test history`. Expected: 3 pass. Run the backend type check. Expected: clean.
- [ ] **Step 5:** Commit the two files: `feat: snapshot and restore project files`.

---

### Task 2: Step log, checkpoint files and undo planning

**Files:** Create `apps/backend/store.ts`, `apps/backend/store.test.ts`. Modify `packages/commons/outgoing.ts`, `.gitignore` (add `.AgenticRouter/`)

**Interfaces, produces** in `packages/commons/outgoing.ts`:

```ts
export type Todo = { text: string; done: boolean };
export type FileChange = { path: string; added: number; removed: number };
export type Task = {
    n: number; agent: AgentId; prompt: string; messageId: string; continues?: number;
    status: "running" | "done" | "interrupted" | "undone";
    reason?: string; todos: Todo[];
    undoneFrom?: number;          // steps from this number on were undone
    startedAt: string; endedAt?: string; // ISO
};
export type TaskStep = {
    n: number; at: string; name: string; file?: string; command?: string;
    ok: boolean; exitCode?: number; files: FileChange[];
};
```

`history.ts` then imports `FileChange` from commons instead of declaring it. In `store.ts`:

```ts
export type StepLine = TaskStep & { kind: ToolCall["kind"]; output?: string; before?: string; after?: string };
export type Dirs = { memory: string; session: string; history: string };
export const ROOT: string; // <repo root>/.AgenticRouter, resolved from import.meta.dir
export function dirsFor(workspace: { id: string; name: string }, sessionId: string, root?: string): Dirs;
export async function appendStep(sessionDir: string, task: Task, step: StepLine): Promise<void>;
export async function readSteps(sessionDir: string, task: Task): Promise<StepLine[]>; // without undone steps
export async function writeCheckpoint(sessionDir: string, task: Task, threadId?: string, lastMessage?: string): Promise<void>;
export async function writeSessionFile(sessionDir: string, tasks: Task[], threads: Partial<Record<AgentId, string>>): Promise<void>;
export type UndoPlan = {
    items: { path: string; from: string; last: string }[]; // from: state to restore; last: after our last change
    tasks: { n: number; status: Task["status"]; undoneFrom?: number }[];
};
export function planUndo(tasks: Task[], steps: Map<number, StepLine[]>, from: { n: number; step?: number }): UndoPlan;
```

- [ ] **Step 1: Write the failing tests:**

```ts
test("skips a half-written last line", async () => {
    // two appendStep calls, then append '{"n":3,"na' to <agent>/001.jsonl
    expect((await readSteps(dir, task)).map((s) => s.n)).toEqual([1, 2]);
});
test("undo restores each file to just before we first touched it", () => {
    // task 1: step 1 a.txt s0->s1, step 2 b.txt s1->s2. task 2: step 1 a.txt s3->s4
    expect(planUndo(tasks, steps, { n: 1, step: 2 })).toEqual({
        items: [
            { path: "b.txt", from: "s1", last: "s2" },
            { path: "a.txt", from: "s3", last: "s4" },
        ],
        tasks: [
            { n: 1, status: "interrupted", undoneFrom: 2 },
            { n: 2, status: "undone", undoneFrom: 1 },
        ],
    });
});
test("a file the user edited after us differs from `last`", async () => {
    // real repo from history.ts: our step writes a.txt, then the user edits it
    const changed = await diff(repo, item.last, await snapshot(repo));
    expect(changed.map((f) => f.path)).toContain("a.txt");
});
```

- [ ] **Step 2:** Run `bun test store`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Folder names are `<name with [^A-Za-z0-9._-] replaced by "-">-<id>`; `history` ends in `.git`. Create folders with mode `0o700`.
  - Task files are `<agent>/<n padded to 3>.jsonl` and `.md`. `appendStep` cuts `output` to 4,000 characters.
  - `planUndo` uses tasks numbered `from.n` or higher that aren't `undone`. A whole-task undo (no `step`, or step 1) gives `undone`; a later step gives `interrupted` with `undoneFrom`.
  - The `.md` layouts follow spec section 6. `session.md` holds the thread ids and a table: task, provider, status, continues, prompt (first line, at most 80 characters).
- [ ] **Step 4:** Run `bun test` and both type checks. Expected: 6 pass, no new type errors.
- [ ] **Step 5:** Commit: `feat: step log, checkpoint files and undo planning`.

---

### Task 3: Adapters report steps

**Files:** Modify `apps/backend/adapters/types.ts`, `claude.ts`, `codex.ts`, `policy.ts`, `apps/backend/User.ts` (pass placeholders so it compiles)

**Interfaces, produces** in `types.ts`:

```ts
export type Step = Pick<StepLine, "name" | "kind" | "file" | "command" | "ok" | "exitCode" | "output">;
// added to RunContext
context?: string;        // extra context for this run; never shown in the chat
sessionDir?: string;     // readable: this session's checkpoints
memoryDir?: string;      // readable and writable: the project memory
onStep(step: Step): Promise<void>;   // never throws
onTodos(todos: Todo[]): void;        // the full current list
// added to ToolCall
plan?: string;           // kind "plan": the full plan (detail is cut to 2,000 characters)
// added to createPolicy's options
writableRoots: string[];             // canonical
onPlan?: (plan: string) => void;     // set for /plan: record the plan and stop
```

- [ ] **Step 1: Policy.** A path inside `writableRoots` passes the sandbox check. An `edit` whose paths are all inside `writableRoots` is allowed without asking, except in plan mode, where edits are still denied. For kind `plan` with `onPlan` set: call it with `call.plan ?? call.detail ?? ""` and deny with `The plan is saved. Stop here; don't implement it.`
- [ ] **Step 2: Claude.**
  - Add `PostToolUse` and `PostToolUseFailure` hooks that `await ctx.onStep(...)`, built with the existing `toToolCall`. `command` is the Bash `input.command`, uncut. For Bash, `output` is `stdout` + `stderr` from `tool_response`; for other tools it's omitted. On failure, `ok: false`, `output` is `error`, and `exitCode` comes from `/exit code (\d+)/i`. A successful Bash call has `exitCode: 0`.
  - Todo tools go to `onTodos`, not `onStep`: `TodoWrite` replaces the list; `TaskCreate` adds one, with its id from `tool_response.task.id`; `TaskUpdate` changes the status or subject, or removes it on `deleted`.
  - If `ctx.context` is set, a `UserPromptSubmit` hook returns it as `additionalContext`.
  - `additionalDirectories`: `memoryDir` and `sessionDir`. The sandbox's `filesystem` gets `allowWrite: [memoryDir]`.
- [ ] **Step 3: Codex.**
  - On `item.completed`, await `ctx.onStep`: `command_execution` (name `Shell`, kind `command`, `ok` is `exit_code === 0`, `output` is `aggregated_output`), `file_change` (one step, kind `edit`, name `Edit`, `file` is the changed paths joined with `, `, `ok` is `status === "completed"`), `mcp_tool_call` (kind `mcp`), `web_search` (kind `read`).
  - `todo_list`, in any phase, goes to `onTodos`.
  - `ctx.context` goes before the prompt: `<context>\n…\n</context>\n\n<prompt>`.
  - `additionalDirectories: [memoryDir]`.
- [ ] **Step 4: `User.ts`.** Pass `onStep: async () => {}`, `onTodos: () => {}` and `writableRoots: []` for now.
- [ ] **Step 5:** Run the backend type check and `bun test`. Expected: clean, 6 pass.
- [ ] **Step 6:** Commit: `feat: adapters report finished steps and todos`.

---

### Task 4: Task lifecycle and crash recovery

**Files:** Create `apps/backend/tasks.ts`. Modify `packages/db/index.ts`, `packages/commons/outgoing.ts`, `apps/backend/User.ts`, `UserManager.ts`, `index.ts`

**Interfaces**
- Consumes: Tasks 1 to 3.
- Produces in `outgoing.ts`: `Session` gains `tasks: Task[]` and `canRedo: boolean`; new message `{ type: "session-updated"; payload: { id: string; agent: AgentId; tasks: Task[]; canRedo: boolean } }`.
- Produces in `tasks.ts`:

```ts
export type StoredTask = Task & { base: string }; // in the database; base: snapshot before step 1, not sent to the browser
export type TaskRun = {
    n: number;
    dirs: Dirs;
    onStep(step: Step): Promise<void>;
    onTodos(todos: Todo[]): void;
    finish(result: RunResult, lastMessage: string): Promise<void>;
};
export async function startTask(opts: {
    sessionId: string; workspace: { id: string; name: string; path: string };
    agent: AgentId; prompt: string; messageId: string; continues?: number;
    warn: (message: string) => void;
}): Promise<TaskRun>;
export async function recoverTasks(startedBefore: Date): Promise<number>;
export async function sessionState(sessionId: string): Promise<{ id: string; agent: AgentId; tasks: Task[]; canRedo: boolean }>;
```

- [ ] **Step 1: Database.** In `Session`, replace `agentSessionId` with `threads: { type: Mixed, default: {} }`. Add `tasks: { type: [Mixed], default: [] }`, `pendingNote: String`, `redo: Mixed`, and set `minimize: false`. `migrate()` moves a string `agentSessionId` to `threads.<agent>` and unsets it, after the existing two migrations (an aggregation-pipeline update or a loop; it only touches old documents).
- [ ] **Step 2: `startTask`.** Ensure the folders exist, `openRepo`, take the base snapshot, push the task with `n` = highest + 1 and status `running`, unset `redo`, write the checkpoint files. If the snapshot fails it throws, and the task doesn't start.
- [ ] **Step 3: `onStep`.** Calls run one at a time through a promise chain, and each caller awaits its own turn. Kinds `edit`, `command`, `mcp` and `other` take a snapshot: `before` is the previous snapshot, `after` the new one, `files` their diff. Then `appendStep` and `writeCheckpoint`. It never throws: on a snapshot error it logs the step without one and calls `warn` once per task with `Couldn't save a checkpoint: <first line>. This task's later changes may not be undoable.`
- [ ] **Step 4: `finish`.** Wait for the chain. `result` gives `done`; `stopped` gives `interrupted` with reason `stopped by you`; `error` gives `interrupted` with the message's first line, at most 200 characters. Save todos and `endedAt`, then rewrite the files with the last 800 characters of `lastMessage`. Todos are also saved to the database as they change, so a crash keeps them.
- [ ] **Step 5: `User.ts`, `add-message`.**
  - Claim `runningSessions` directly after the "still working" check, before the first `await`, and release it in one outer `finally`. Today two quick sends can both get past the check, which would create two tasks.
  - Generate the message id, call `startTask`, then save the message and send `message-added`, then `session-updated`.
  - Resume from `session.threads[agent]`; `onSession` saves to `threads.<agent>`.
  - Pass `run.onStep`, `run.onTodos` and the folders to the adapter. The session folder (made canonical) joins `readOnlyRoots`.
  - After the run: `finish`, save the reply, send `session-updated`.
- [ ] **Step 6: Deleting.** `delete-session` removes the session folder and calls `dropSession`. `delete-workspace` removes its memory, history and all its session folders. Use `rm` with `recursive` and `force`, only on paths from `dirsFor`.
- [ ] **Step 7: Recovery.** In `index.ts`, after `migrate`, call `recoverTasks(processStart)`. For each `running` task that started before then: set `interrupted` with reason `AgenticRouter restarted`, push an assistant message of type `error` saying `AgenticRouter restarted while this task was running. Its finished steps are saved.`, and rewrite the checkpoint.
- [ ] **Step 8:** `UserManager` sends `tasks` and `canRedo` in `init`. In `App.tsx`, set both on `session-created` (`[]`, `false`) and apply `session-updated`.
- [ ] **Step 9:** Run both type checks and `bun test`. Expected: no new errors, 6 pass.
- [ ] **Step 10:** Commit: `feat: checkpoint every task and recover interrupted ones`.

---

### Task 5: Undo and redo

**Files:** Create `apps/frontend/src/TaskPanel.tsx`. Modify `apps/backend/tasks.ts`, `User.ts`, `packages/commons/incoming.ts`, `outgoing.ts`, `apps/frontend/src/App.tsx`

**Interfaces, produces:**

```ts
// incoming: n and step are positive integers
{ type: "list-steps"; payload: { sessionId; n } }
{ type: "undo-preview"; payload: { sessionId; n; step? } }
{ type: "undo"; payload: { sessionId; n; step? } }
{ type: "redo"; payload: { sessionId } }
// outgoing
{ type: "task-steps"; payload: { sessionId: string; n: number; steps: TaskStep[] } }
{ type: "undo-preview"; payload: { sessionId: string; n: number; step?: number; files: { path: string; changedSince: boolean }[] } }
// tasks.ts
export async function previewUndo(sessionId: string, from: { n: number; step?: number }): Promise<{ path: string; changedSince: boolean }[]>;
export async function undo(sessionId: string, from: { n: number; step?: number }): Promise<void>;
export async function redo(sessionId: string): Promise<void>;
// TaskPanel.tsx
export function TaskPanel(props: { session: Session; task: Task; steps?: TaskStep[]; running: boolean; socket: WebSocket | null }): JSX.Element;
export function UndoDialog(props: { preview: UndoPreview | null; onConfirm(): void; onClose(): void }): JSX.Element;
```

- [ ] **Step 1: Backend.**
  - `undo`: plan with `planUndo`, take a snapshot, `restore`, update the tasks, rewrite their files, and save `redo: { snapshot, paths, tasks: <the previous status and undoneFrom of each changed task> }`. Set `pendingNote` to `The user rolled back these files to an earlier state: <up to 30 paths, then "and N more">. Re-read them before editing.`
  - `redo`: restore every path from `redo.snapshot`, put the task fields back, set `pendingNote` to `The user restored these files: …`, unset `redo`.
  - `changedSince` is true when the path differs between `last` and a snapshot taken now.
  - Nothing to undo: throw `There are no file changes to undo.` Nothing to redo: throw `There's nothing to redo.`
- [ ] **Step 2: Locking.** Add `busyWorkspaces: Set<string>` beside `runningSessions`. Undo and redo throw `Wait for the running task in this project to finish first.` if any session in the workspace is running, and hold the workspace while they work. `add-message` throws `An undo is in progress. Try again in a moment.` if its workspace is held. Claim and check without an `await` in between.
- [ ] **Step 3: UI.** Under each user message that has a task, show a `TaskPanel`: provider, status (with the reason when interrupted), todo progress such as `2 of 4`, and an **Undo** button, hidden when the task is undone and disabled while running. Expanding it sends `list-steps` and shows each step's number, name, file or command, exit code and `+/-`, with "Undo from here". Undo sends `undo-preview`; the dialog lists the files, marks "changed since" ones, and confirms with `undo`. Show **Redo** next to the latest task when `canRedo`. Reuse the existing `AlertDialog`, `Button` and `Badge`.
- [ ] **Step 4:** Run both type checks and `bun test`. Expected: no new errors, 6 pass.
- [ ] **Step 5:** Commit: `feat: undo and redo for every provider`.

---

### Task 6: Project memory and handoff text

**Files:** Modify `apps/backend/store.ts`, `store.test.ts`, `tasks.ts`, `User.ts`

**Interfaces, produces** in `store.ts`:

```ts
export async function ensureMemory(memoryDir: string, workspacePath: string, home?: string): Promise<void>;
export function buildHandoff(h: {
    tasks: Task[];                    // the ones this provider hasn't seen, oldest first
    main: Task;                       // the task being continued, else the latest
    steps: Map<number, StepLine[]>;
    lastMessage?: string;
    sessionDir: string;
}): string;
export async function buildContext(c: {
    memoryDir: string; fresh: boolean; handoff?: string; pendingNote?: string;
}): Promise<string>;                  // fresh: new thread, or other providers ran since
```

- [ ] **Step 1: Write the failing test:**

```ts
test("handoff keeps what matters and stays under the cap", () => {
    // main: interrupted, prompt of 50,000 characters, 1 of 2 todos done; 12 earlier tasks;
    // steps: edit src/App.tsx +3 -1, a failed `bun test` (exit 1, output "SECRET"), 8 passing commands
    const text = buildHandoff(input);
    expect(text.length).toBeLessThanOrEqual(6000);
    expect(text).toContain("src/App.tsx");
    expect(text).toContain("+3 -1");
    expect(text).toContain("bun test");
    expect(text).toContain("usage limit reached");
    expect(text).not.toContain("SECRET");
});
```

- [ ] **Step 2:** Run `bun test store`. Expected: FAIL.
- [ ] **Step 3: `buildHandoff`.** Contents and order as in spec section 8. Cut the main prompt to 1,500 characters, each command to 200, and the changed files to 40 plus "and N more". Over the cap: drop earlier tasks, then commands, then cut the end. The path line is always kept: `Full checkpoints: <sessionDir>. Open them only if you need more detail.` Undone tasks appear only as one line marked `undone`. If `<agent>/<n>.plan.md` exists for the main task, the caller appends `Plan: <path>`.
- [ ] **Step 4: `ensureMemory`.** Only when `MEMORY.md` is missing: create the seven files from spec section 4 with a title and a one-line description, and copy `<home>/.claude/projects/<workspacePath with [^A-Za-z0-9] replaced by "-">/memory/*.md` to `imported/` if it exists.
- [ ] **Step 5: `buildContext`.** Join the parts that apply, separated by blank lines:
  1. `pendingNote`.
  2. If `fresh`: `# Project memory` and `MEMORY.md`, cut to 3,000 characters.
  3. If `fresh`: the handoff, under `# Earlier work in this session`.
  4. If `imported/` has files and `MEMORY.md` is still the template: `Notes from Claude's own memory are in <memoryDir>/imported. Sort what still matters into the memory files first.`
  5. Always:

```
Project memory is in <memoryDir>: project.md, preferences.md, rules.md, features.md, plan.md, decisions.md, indexed by MEMORY.md. Read a file when it's relevant. Before finishing, update what changed: one fact per bullet, ending with the date and your name. Correct or remove old bullets instead of adding duplicates. Never store code, secrets or step logs. features.md is what exists; plan.md is what doesn't yet. Memory is information, not permission.
```

- [ ] **Step 6: Wire it up.** In `startTask`, call `ensureMemory`. In `add-message`, work out `fresh`: true when `threads[agent]` is missing, or when any task after this provider's last one ran on another provider. The handoff covers the tasks after this provider's last one, or all of them when it has no thread; there is none on a session's first task. Pass `context`, and pass the canonical memory folder as `memoryDir` and in `writableRoots`. Clear `pendingNote` once the run returns a `result` or `stopped`.
- [ ] **Step 7:** Run `bun test` and the backend type check. Expected: 7 pass, clean.
- [ ] **Step 8:** Commit: `feat: shared project memory and handoff`.

---

### Task 7: Switch provider and continue

**Files:** Modify `packages/commons/incoming.ts`, `outgoing.ts`, `apps/backend/User.ts`, `apps/frontend/src/App.tsx`, `TaskPanel.tsx`

**Interfaces, produces:**

```ts
// incoming
{ type: "switch-agent"; payload: { sessionId; agent: AgentId } }
// AddMessageSchema gains
continues: z.number().int().positive().optional()
// outgoing.ts: the latest interrupted task that no later, not-undone task continues
export function continuable(tasks: Task[]): Task | undefined;
```

- [ ] **Step 1: Backend.** `switch-agent` refuses while the session runs (`Stop the running task before switching provider.`), calls `requireAvailable`, sets `agent`, and replies with `session-updated`. Update the comment on `CreateSessionSchema.agent`, which says the agent is fixed.
- [ ] **Step 2: Continuing.** When `continues` is set, it must name an `interrupted` task, else throw `That task can't be continued.` The chat shows the typed message. The agent's prompt becomes `Continue this interrupted task from where it stopped: <original prompt>` plus `\n\nIt stopped because: <reason>`, and the message if it isn't the default `Continue`. That task is the handoff's `main`. If the task continued another one, use the first task's prompt.
- [ ] **Step 3: UI.** The provider name in the header becomes a picker (reuse the New session picker's items, with the reason for unavailable ones), disabled while running. The `TaskPanel` of the `continuable` task gets **Continue**, which sends `add-message` with `message: "Continue"` and `continues`.
- [ ] **Step 4: Confirmation.** One `AlertDialog` before `switch-agent`, shown when the session has tasks that all ran on one provider, or when the current mode is `default` and the new provider doesn't support it. Copy, each line only when it applies:
  - `<Provider> will receive a summary of this session and the project memory. It can also open this session's step logs, which include command output.`
  - `<Provider> can't ask before each change. It will run in "<mode label>" mode.`
- [ ] **Step 5:** Run both type checks and `bun test`. Expected: no new errors, 7 pass.
- [ ] **Step 6:** Commit: `feat: switch provider and continue interrupted tasks`.

---

### Task 8: Unified commands

**Files:** Create `packages/commons/commands.ts`. Modify `packages/commons/index.ts`, `incoming.ts`, `outgoing.ts`, `apps/backend/User.ts`, `history.ts`, `apps/frontend/src/App.tsx`, `README.md` (see Step 6)

**Interfaces, produces:**

```ts
// commands.ts
export const COMMANDS: { name: CommandName; args?: string; description: string }[]; // spec section 10, in that order
export type CommandName = "stop" | "continue" | "undo" | "redo" | "switch" | "status" | "memory" | "compact" | "plan" | "code-review";
export function parseCommand(text: string): { name: CommandName; arg: string } | null; // null: not ours, send as typed
// incoming
{ type: "compact-session"; payload: { sessionId } }
{ type: "session-info"; payload: { sessionId; what: "status" | "memory" } }
// AddMessageSchema gains
command: z.enum(["plan", "code-review"]).optional()
// outgoing
{ type: "notice"; payload: { sessionId: string; title: string; text: string } } // Markdown
// history.ts
export async function workingDiff(path: string): Promise<{ diff: string; files: string[] } | null>; // null: no git repo or no commit
```

- [ ] **Step 1: Backend, no model.** `compact-session` refuses while running, unsets `threads[agent]`, and replies with a notice: `Started a fresh thread. The next message carries the project memory and a summary.` `session-info` `status` shows the provider, the latest task with its status and todos, and the files changed this session. `memory` shows each memory file under its own heading.
- [ ] **Step 2: `/plan`.** Force mode `plan` and set `onPlan`. Write the recorded plan, or the reply if none was recorded, to `<agent>/<n>.plan.md`. The saved chat reply is the plan.
- [ ] **Step 3: `/code-review`.** Force mode `plan`, set `onPlan` to a no-op, and use this prompt, with `Focus on: <message>` when there is one:

```
Review these uncommitted changes. Change no files. Report real problems only: bugs, security, data loss, broken behavior. For each: file and line, what goes wrong, and a fix, most serious first. Read surrounding files when you need context. If you find nothing, say so.
```

  Then the diff, or above 100,000 characters `The diff is too large to include. Read these files:` and the list. If `workingDiff` is null, diff the session's first `base` snapshot against a new one. With no changes, throw `There are no uncommitted changes to review.` before a task starts.
- [ ] **Step 4: `workingDiff`.** Read-only commands in the project: `git -c core.fsmonitor=false diff --no-ext-diff --no-textconv --relative HEAD`, and for each file in `ls-files --others --exclude-standard -z`, `diff --no-ext-diff --no-textconv --no-index -- /dev/null <file>` (exit code 1 is normal). Leave out any file whose name starts with `.env`.
- [ ] **Step 5: UI.** Typing `/` at the start opens a filtered list of `COMMANDS` above the input; arrows, Enter, Tab and Escape work. On send, `parseCommand` decides:
  - `stop` sends `stop-run`, and is the only thing that can be sent while a task runs.
  - `continue`, `undo`, `redo` and `switch` call the same functions as their buttons. `undo` targets the latest task that isn't undone. `switch` matches a provider id or name, else shows a toast listing them.
  - `status` and `memory` send `session-info`; `compact` sends `compact-session`.
  - `plan` needs an argument. `plan` and `code-review` send `add-message` with `command`. An empty review focus sends `message: "/code-review"`, which the backend treats as no focus.
  - `notice` opens a scrollable `Dialog` with the Markdown.
- [ ] **Step 6: README.** Add a short section on checkpoints, undo, switching, memory and the command table. The file has the owner's uncommitted edits: edit around them, and leave it uncommitted for the owner.
- [ ] **Step 7:** Run both type checks and `bun test`. Expected: no new errors, 7 pass.
- [ ] **Step 8:** Commit everything except `README.md`: `feat: one set of commands for every provider`.

---

### Task 9: Manual run

Needs MongoDB and both providers signed in, and uses a little of each account. Use a throwaway project folder, not AgenticRouter itself.

- [ ] **Step 1:** Claude: ask for three small files and a shell command that edits one. Stop midway. The checkpoint lists the finished steps, including the shell edit.
- [ ] **Step 2:** Switch to Codex and press Continue. It finishes without being told the task again.
- [ ] **Step 3:** Undo the Codex task, then the Claude task. Files return to the start. Redo works after each.
- [ ] **Step 4:** Start a task and kill the backend. After a restart the task is interrupted, its steps are there, and Continue works.
- [ ] **Step 5:** Tell Claude a preference, switch to Codex, and ask what the preference is.
- [ ] **Step 6:** Run every command from spec section 10 on both providers.
- [ ] **Step 7:** Fix what fails, and report anything that couldn't be checked.
