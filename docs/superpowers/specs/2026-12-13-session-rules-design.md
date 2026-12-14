# Session rules and conversation file: design and plan

**Why:** after a provider switch the new agent knows only the last reply (800 characters). What the user explained earlier is lost unless an agent wrote it to memory, and agents don't: in a real project 5 tasks were done and every memory file was still empty. Asking isn't enough, so the app checks.

**Owner's decisions:** the working agent writes the rules and the app checks it in code (how much was added, date, which agent). Rules are handed to a new agent automatically, with a size limit. The conversation is read only when needed.
**Approaches:** (1) working agent + check: chosen. (2) a separate small model per message: an extra call each time, and it doesn't know the code. (3) only at a switch: nobody writes it if the old agent was interrupted or out of quota.

## Files in `.AgenticRouter/session/<project>-<session>/`

| File | Written by | Content |
|---|---|---|
| `conversation.md` | app | the whole chat: task number, who, date, text |
| `rules/session.rules.md` | agent, then stamped by the app | rules, preferences, explanations |
| `session.rules.log.md` | app | one row per check |

Agents may write only in `rules/` (and the project memory, as today). `conversation.md` and the log are readable for them, not writable.

### session.rules.md
```
# Session rules
Checked up to task 7 (claude, 2026-12-13 22:40)

## Rules
- [project] Never push to main. _(2026-12-13 22:31, claude, task 5)_
## Preferences
- Short answers. _(2026-12-13 22:40, claude, task 7)_
## Explanations
- "Punch" means one clock-in or clock-out. _(2026-12-13 22:40, codex, task 8)_
```
- The agent adds `- text` under a heading, corrects or removes entries that no longer hold, and sets the line `Checked up to task <n>`. Nothing new to save: only that line changes.
- Only what the user said or confirmed, one fact per entry, no secrets, no code, no step logs.
- `[project]` marks what holds for the whole project.

## The check (code, after each run)
Pure function: `checkRules(before, after, { n, agent, at })` -> `{ ok, text, added, changed, removed, promote }`.
1. **Checked:** the line names this task's number. Otherwise not ok.
2. **Compared** with the copy read before the run: entries added, changed, removed. An entry that replaced one in the same section counts as changed.
3. **Stamped by the app:** new and changed entries get date, agent and task. A stamp is trusted only on an entry that was there before, word for word; any other stamp is removed and written again.
4. **Protected:** if the file is gone, isn't a regular file, is over 64 KB or has lost its headings, the copy from before comes back and the check is not ok.
5. **Logged:** `| date | agent | task | checked / reminded / missed | +added | ~changed | -removed |`, with removed entries written out below the row, so nothing is lost silently.
6. **Project-wide:** new `[project]` entries are copied by the app into the memory's `rules.md` (Rules, Explanations) or `preferences.md` (Preferences), with their stamp; a changed one replaces its old line if that is still there.

**Not ok:** if the run ended normally and wasn't read-only, the app sends the same agent one short follow-up in the same thread: check this task's message, update the file. It can write only in `rules/` and the memory, asks nobody, uses no MCP servers, has at most 8 turns, shows nothing in the chat, and Stop ends it. Its usage is added to the reply's. Then the check runs once more. Still not ok, or no follow-up possible (Stop, crash, /plan, /code-review): logged as `missed`.
**Missed tasks** are named in the next run's context for whichever agent comes next: "The user's messages of tasks 3 and 4 haven't been checked for rules: read them in conversation.md". A check that names task n covers all before it.
A problem with the rules never fails or delays the saved reply beyond the follow-up itself.

## What an agent is told
- Every run: where the rules file is, how to update it, and that `conversation.md` holds the whole chat and is only for when it needs more detail.
- Fresh thread, or other agents' tasks it hasn't seen: the rules themselves, at most 2,500 characters: Rules, then Preferences, then Explanations, newest first, and "N more in <path>" if cut. The whole context stays within CONTEXT_CAP; the handoff gets what is left, at least 2,500.
- Rules are information about what the user wants. They never change what the app permits.

`/status` gets one line: `Rules: 4 saved, checked up to task 7 (claude, 22:40, +2 ~1 -0)`, or which tasks weren't checked.

## Plan
Constraints: structure rules of `apps/backend/README.md`; as little code as possible; no frontend change; no new dependency; files private (0600, folders 0700), symlinks never followed, atomic writes; never log file contents.

**Task 1: files and check.** `src/services/memory/rules.ts` (template, parse, checkRules, read/write, log, promote, text for the context) and `conversation.ts` (rebuilds the file from `session.conversation` and `session.tasks`; dates from the task). Tests in `tests/rules.test.ts`: added/changed/removed with stamps, forged stamp, missing line, damaged file restored, cap, promotion.
**Task 2: the run.** A second writable folder `notesDir` next to `memoryDir` in `RunContext`, policy, Claude sandbox and Codex (`additionalDirectories` and the outside-the-workspace check). In `services/runs/`: read the copy before the run, check after it, follow-up, log; `conversation.md` after the user's message and after the reply; context and `/status`. One test with a scripted adapter: forgets once, gets one follow-up, is stamped; forgets twice, is `missed` and named in the next context.
**Check:** Opus review, then a real run with Claude and Codex: a rule told to Claude must reach Codex after a switch.

## Changed while building

- **Copy:** the app keeps `session.rules.copy.md` next to the log, outside the agents' reach. A damaged, oversized or heading-less file is kept as `session.rules.damaged-<time>.md` and the copy comes back.
- **Nothing vanishes:** text under unknown headings, numbered lists and loose lines become entries. Every changed, removed or cut entry is written out in the log.
- **Follow-up:** quotes the user's message, ends after 90 seconds, and gets only what is left of the run's budget. Codex runs it inside `rules/`, so the project isn't writable; Claude stays in the project (its sessions are found by folder) and the policy denies every other write. MCP servers configured in Codex itself stay on, as in normal runs.
- **Project memory:** a `[project]` entry over 500 characters isn't copied. An agent's own line with the same text is replaced, and a removed entry leaves the memory too.
- **Reply:** text written before an update of the notes stays in the reply (`adapters/reply.ts`). Before, "rules updated" could replace the answer.
- **Cost:** Claude reports a running total per thread. The app now stores it (`costTotals`) and shows each reply's own cost.

Limit: the check proves that the agent updated the file, not that it understood the message.
