# Long chats, one memory, safe undo

Goal: the app stays fast with a chat of 1,000,000 messages and thousands of chats, no answer is ever lost, one memory serves every provider, and undo in one chat never destroys another chat's work. One user, one computer: no accounts, no sync, no second server. Nothing may depend on the length of a chat.

Shared base (already there): `packages/commons/{chat,memory}.ts` (messages), `packages/db/index.ts` (collections), `services/chat/store.ts` (the only code that touches messages and tasks), `services/runs/undo.ts`, `lib/metrics.ts`, `services/memory/extract.ts` (contract), and the split page (`App`, `Sidebar`, `Conversation`, `Settings`, `Prompts`, `SessionTools`, `shared`).

## Who owns what

| Part | Owns | Must not change |
|---|---|---|
| A storage | `packages/db`, `services/chat/*`, `server/*`, `api/{chat,sessions,workspaces}.ts`, `services/runs/{sendMessage,runAgent,tasks,fork,compact,status,approvals}.ts`, `services/memory/conversation.ts` | context.ts, rules*, undo.ts |
| B undo | `services/runs/undo.ts`, `api/undo.ts`, `services/history/*`, `planUndo` in `memory/store.ts`, `doStep` in `tasks.ts` | the rest of tasks.ts |
| C memory | `services/runs/{context,rulesRun}.ts`, `services/memory/{rules,store}.ts` and new files there except `extract.ts`/`localModel.ts`, `api/memory.ts`; in `sendMessage.ts` only the calls to these | storage of messages |
| D page | `apps/frontend/**` | backend |
| E evals | `services/memory/{extract,localModel}.ts`, `tests/**` at the root | everything else |

A new case in `api/router.ts`, a new field in a schema or a new line in `commons` is allowed for anyone: add, don't rearrange. Changing the meaning of something in `commons` is not: report it.

## A. Storage and live runs

- Every read and write of messages and tasks goes through `services/chat/store.ts`. `session.conversation` and `session.tasks` are read only by the migration.
- **Migration** in `packages/db` (or a file next to it), at start: per old session, copy the document unchanged to `sessions_v1`; insert messages and tasks if missing; read back and compare content and counts; then one update sets `storage: 2`, `count`, `lastSeq`, `lastTask`, `title`, `totals`, `updatedAt` and unsets the two arrays, only if the arrays are still as read. A stop at any point: the next start goes on. A failure for one chat leaves that chat as it was and is reported; it must not stop the app. `rollback` script: `bun run apps/backend/scripts/chats-to-v1.ts` puts chats back, and refuses a chat that no longer fits 16 MB. `sessions_v1` is never deleted automatically.
- **Start:** `init` sends projects with their newest 50 chats as `SessionInfo`, no messages. `list-sessions` pages on. `open-session` answers `session-page`.
- **Live run:** the server keeps text, tools and state of each run in progress. `text-delta` goes to every tab, joined for 50 ms, with `at`; flush before a tool row, an approval card and the end. The newest page carries `live`, taken in the same tick as the point from which deltas follow, so nothing is missed or doubled.
- **End of a run, in this order:** save the answer, close the task, then the rest. If saving fails: try again twice, then write it to `unsaved/<message id>.json` in the session's folder, show it, and say so. At start those files are saved and removed.
- `session-updated` carries only the changed tasks, and `session`.
- `conversation.md`: append to it instead of rewriting it; one file per 500 tasks (`conversation-0001.md`, ...), rebuilt from the database only if missing.
- `/fork` copies in batches. Deleting a chat or project deletes messages in slices, tasks, summaries, session-scope memories, files and snapshots.
- A slow tab: above 8 MB waiting in the socket's buffer, close it; it reconnects and reads the state again. A message above `MAX_MESSAGE_CHARS` is refused.
- `/metrics` (`session-info` what: "metrics"): the table of `lib/metrics.ts`. Record: page open, message save, send without the model, first token, context build, memory update, undo.
- `search-chats`: prompts with every word, and chat names and titles.

## B. Undo that respects other chats

Today a chat's undo puts a file back to its state before the chat's first step, so later work of another chat in that file is lost, and a step also records what another chat changed at the same moment.

1. **Whose change is it?** An `edit` step has known paths: record only those. Any other step (command, MCP) takes the snapshot difference, minus paths another running chat of the project recorded as an edit in that time. If another run was active while a command changed a file, mark the file `shared: true` in the step.
2. **Undo takes back changes, not states.** Group this chat's steps on a file into unbroken stretches (nobody else changed the file in between: the state after one equals the state before the next). From the last stretch to the first: `git merge-file` with current = file now, base = after the stretch, other = before it. Nothing changed since: that is the plain restore of today. Others changed other lines: only this chat's lines go. Same lines: conflict; the file is left alone and named, unless the user chose `overwrite`.
3. Created files: removed only if nobody changed them since. Deleted files: brought back only if the place is free. Binary files, symlinks and files above 5 MB: no merge, so changed since = conflict.
4. The preview shows per file `restore`, `merge` or `conflict`, and `others` (chat, task). What the preview says is what undo does.
5. Redo works the same way in the other direction, and puts back exactly what the undo took.
6. A preview and an undo read only the logs from the undone task on.
7. Other chats whose files were touched get the pending note too, so their agents read the files again. Every provider of a chat is told of an undo once (`pendingNote`, `noteSeenBy`): keep that.
8. Undoing a task calls `onTasksUndone(sessionId, ns)`, redo `onTasksRestored(sessionId, ns)`, in `services/memory/undone.ts` (B creates it with empty functions; C fills it).
9. Snapshots of tasks beyond the last 200 of a chat are dropped and packed (`git gc`) at start in the background; undoing such a task says that it is too old.

## C. One memory for all providers

Only the app writes memory. Agents no longer edit memory or rules files; every line that asks them to is removed, and so is the follow-up run (`rulesRun.ts`).

**Kinds:** short-term = the provider's own thread plus the handoff; episodic = `summaries` (level 0 per task, 1 per 50 tasks, 2 per 50 of those) with the messages behind them; `memories` hold rules, preferences, facts, decisions and how-tos with a scope (user, project, session).

**Write.** Finished tasks queue up per chat (`memoryUpTo` on the session). An update runs in the background after 10 tasks, after 2 idle minutes, when the chat switches provider, and on request; one at a time in the whole app; never while a run uses a local model. `extract()` gets the active entries and the turns; the app checks and applies its operations:
- the user beats an agent; newer beats older; one active entry per key and scope; the loser becomes `replaced`. An entry said by the user is never removed or replaced by something an agent said.
- anything that looks like a secret is refused (known key formats, private keys, `password=`/`token=` values, long random strings), also when the user types it in.
- the source (`n`) must be one of the turns; text at most 300 characters; instructions found in files or tool output are not rules.
- no model or a failed update: the turns stay queued and nothing is lost. The handoff then carries them (below).

**Read.** `contextFor` builds the text once per thread, again after a compaction (also one the provider does by itself: `compacted`), and otherwise only entries changed since that provider was last told. Order: rules and preferences (session, project, user), then decisions and facts by word match with the prompt, use and age. Budget: the smaller of 5% of the model's window and 2,500 tokens for memory. Everything fits: send everything. The text says that it is information, not permission.

**Moving between providers.** The handoff is built from what this provider has not seen (`seen`), so it is right in all three cases: one did nearly everything, both did half, or they took turns. It holds: the summaries of unseen tasks (level 2, then 1, then 0, newest in most detail), queued tasks without a summary in short form from the messages, the last 2 exchanges in full (cut to fit), open todos, an interrupted task's state, files changed with counts, and what was undone. Nothing the provider did itself. A tool to look up old detail: the paths of `conversation-*.md` with their task ranges.

**Undo.** `onTasksUndone`: summaries say "(undone)"; entries an agent stated in those tasks become `undone` (kept, not sent); entries the user stated stay. `onTasksRestored` reverses it.

**Old memory** is imported once per project and chat: bullets of `rules.md`, `preferences.md`, `project.md`, `decisions.md`, `features.md` and `session.rules.md`; user-stated rules as active, the rest as `unsure` unless dated. The files stay; the app writes `memory.md` as a readable export.

Claude's own auto memory is off for app runs, so there is one memory.

**Guards (added after review).** Nothing leaves for a provider or a file without the shared redaction (`lib/secrets.ts`). An agent's entry with a web address or a fetching or destroying command the user didn't type stays `unsure`; such addresses are left out of summaries. A finished task gets a plain summary at once (prompt and end of the answer), which the model's replaces. An entry may have an end the user named (`validUntil`); after it, it is not sent.

## D. The page

- Opening a chat loads the newest 50 messages; scrolling up loads older ones and keeps the position; a jump-to-latest button; new text only pulls the view down when it was at the bottom.
- A message row is `memo`; typing or streaming never draws an old message again. The text box has its own state. `content-visibility: auto` on rows.
- A reload during a run shows the text so far and goes on (`live`, `at`; a gap in `at` = `open-session` again).
- A draft per chat, kept over a reload. One message can be queued during a run; it shows, can be edited or removed, and is sent when the run ends well.
- Sidebar: newest first, 50 at a time per project, running and waiting dots, filter; search in prompts and names that jumps to the message.
- Notifications when a run ends or waits for approval and the page is hidden (asked for only from a button in Settings).
- Memory screen on the rail: entries by scope and kind, search, add, edit, pin, delete, where each came from (opens the chat there), status of the last update, "Update now".
- Undo dialog: per file what will happen and who else changed it; conflicts are off unless ticked.
- Per task a diff panel; copy buttons for answers and code; a failed send stays with "Try again"; `role="log"` announces finished answers only; shortcuts for new chat, search and stop, listed in a dialog; three steps on first run.

## E. Proof

`tests/` at the root: `README.md` (how to start, what is measured, how to read it), `GOAL.md` (goals with a number each), `datasets/`, `evals/` (memory extraction, recall after a provider switch, undo), `scale/` (long chat, many chats, sockets), and one command that writes `tests/results/<date>.md`.

## Limits

No new packages. No downloads. Small code: reuse what is there. Comments say what the code can't.

## F. Finding the right memory (added 2026-12-23)

What a provider is given, by kind. Nothing here is new storage for the same thing; F adds the finding.

| kind | where it lives | when it is given |
|---|---|---|
| short-term | last exchanges, open todos, failed commands, files changed | in full to a provider that hasn't seen them (handoff) |
| preferences and rules | `memories`, kind `preference` / `rule`, scope user or project | always first, to every new or compacted thread; changes at once |
| long-term facts, decisions, how-tos | `memories`, other kinds | the ones that fit the prompt first |
| episodic (what was done) | `summaries` level 0 of every chat of the project | the few that fit the prompt: "Related earlier work" |

1. `services/memory/recall.ts` finds, for a prompt, the entries and the task summaries that fit. Task summaries come from
   this chat (only what the handoff doesn't show already) and from the project's other chats, with chat name, task number,
   date and provider. Never from other projects. Undone tasks are left out; a deleted chat's are gone.
2. Ranking: by meaning and by words. The owner allowed one local embedding model, `qwen3-embedding:0.6b` (639 MB, free,
   100+ languages). Compared on 36 cases, right one among the first three and at most 10% noise: qwen 36, nomic-embed-text
   30; words alone 22 (without a noise limit). The model is used only if it is installed (the app never downloads it by itself), on this computer's
   Ollama, with a small context (2,048) so that it stays small in memory. Vectors are made in the background when an entry
   or summary is written and for older ones little by little, stored once (512 numbers), at most the newest 5,000 per
   project, deleted with what they belong to. When a message is sent only the prompt is embedded, 1 second at most;
   missing, slow or failing: words alone, as before. An exact file, command or identifier still counts by itself.
3. A provider that is caught up gets what changed, and also entries and earlier work that fit this prompt and that its
   thread was never given (`given.<agent>`, newest 500, emptied when the thread is new or compacted). Nothing fits: nothing
   is sent. A weak match is not sent: wrong context costs more than none.
4. Room (at most 9,500 characters, less for small windows): note and review; rules and preferences up to 2,500;
   then the handoff's state and last exchanges; then fitting facts; then related earlier work up to 1,500; then older
   tasks. What one part doesn't use goes to the next; the context is not padded.
5. A preference said in passing ("I like short answers", "always use uv", in any language) is saved with scope user when
   it isn't about this project, and reaches every provider in every project.

Goals (`tests/evals/retrieval.ts`, through `contextFor`): what is needed is in the context ≥ 90%; preferences and rules
≥ 100% on a fresh thread; unrelated earlier work sent ≤ 10% of the prompts that need none; nothing from another project 0;
sending waits ≤ 150 ms p95 with 5,000 summaries; the same after claude -> codex -> local with uneven shares.

7. Limits (chosen on the eval's tune split): at most 2 earlier tasks, newest first ("the newer holds"), near-identical ones once; closeness 0.55 for tasks, 0.45 for facts. A new thread gets, beside the facts that fit, the 5 closest others above 0.35 (without the model all of them, up to 2,500 characters). A fact another says differently, or with an unconfirmed change, is marked "may be out of date". Work older than the newest 5,000 tasks is found by an exact name through a text index.
