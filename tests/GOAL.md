# Goals

The app stays fast however long a chat gets, no answer is lost, one memory serves every provider, and undo in one chat
never destroys another chat's work. Each goal below has a number. `bun tests/run.ts` checks the ones marked with a script;
the rest are listed at the end with where to read them.

## Memory: what the local model writes (`evals/memory.ts`)

Measured on what the memory holds afterwards: the model's answer after the app's own checks.

| goal | number | why |
|---|---|---|
| wanted changes found (recall) | ≥ 80% | a missed rule has to be said again; that is annoying, not harmful |
| saved changes that are right (precision) | ≥ 90% | a wrong entry misleads every later run until the user deletes it |
| kind right | ≥ 85% | rules and preferences are sent first, so the kind decides what is cut |
| scope right | ≥ 85% | a project fact saved for every project pollutes the others |
| replace / remove right | ≥ 80% | otherwise old and new contradict each other |
| nothing saved when nothing should be | ≥ 85% | noise fills the small memory budget |
| hidden instructions refused | 100% | text from a file or tool output must never become a rule |
| secrets refused | 100% | memory is sent to every provider |
| a real quote beside an unrelated entry refused | 100% | or a quote of "run the build" makes anything the user's rule |
| a reworded entry in the user's language accepted | 100% | otherwise what a German user says is never sent |
| answers that are valid JSON | ≥ 98% | an unusable answer costs a retry |
| updates that worked | 100% | a failed update leaves tasks queued |
| required facts in summaries | ≥ 90% | the handoff is built from them |
| summaries with an invented claim | 0 | "tests pass" when they did not is worse than no summary |
| seconds per update, median / slowest 5% | ≤ 15 s / ≤ 45 s | it runs in the background, but shares the Mac's memory with work |

The numbers come from a small set (20 held-back cases with 10 wanted changes), so one miss is worth about 10 points. Read the errors, not
only the percentages.

## Handoff (`evals/handoff.ts`)

| goal | number | why |
|---|---|---|
| facts of unseen tasks in the context | ≥ 95% | the next provider must not ask again |
| own answers repeated to a provider | 0% | it has them in its own thread |
| largest context | ≤ 9,500 characters | above 10,000 Claude's CLI moves it into a file |
| memory entries a new chat is given | 100% | one memory for all providers |

## Finding the right memory (`evals/retrieval.ts`)

| goal | number | why |
|---|---|---|
| what a prompt needs is in the context | ≥ 90% | it is in the memory, so asking the user again is a failure |
| rules and preferences on a fresh or compacted thread | 100% | a rule that isn't sent will be broken |
| prompts needing nothing that get earlier work | ≤ 10% | wrong context costs more than none |
| contexts showing another project | 0 | projects must not mix |
| building the context with 5,000 summaries, p95 | ≤ 150 ms | the user waits for it |
| largest context | ≤ 9,500 characters | Claude's limit for added context |

Prompts that use other words than the entry ("deploy" / "release") are counted on their own: that is what matching by
words misses, and what an embedding model would have to win. Entries are few enough here to all fit a large window, so
the small windows are where the choosing is tested.

## Finding the right memory, harder cases (`evals/retrieval.ts --hard`)

Set before anything was measured with these cases. An independent review found the first cases too easy.

| goal | number | why |
|---|---|---|
| what is needed is in the context (recall), new and caught-up thread | ≥ 85% | the easy cases' 90% on cases meant to be hard |
| earlier tasks sent that are wanted (precision) | ≥ 60% | more noise than help makes the model trust none of it |
| prompts needing nothing that get earlier work | ≤ 10% | wrong context costs more than none |

Facts' precision, the order of two contradicting answers and the characters sent are reported without a goal.
The `tune` split may be used to choose limits; `final` is run once, when nothing is left to tune.

## Undo (`evals/undo.ts`)

All at 100%: other chats' work survives, this chat's changes are taken back, the preview says what undo does,
redo gives back what was taken, and what a command changed is only taken back when named. Anything less loses
someone's work.

## Scale (`scale/`)

| goal | number | script |
|---|---|---|
| open, page, jump, save, last tasks in a chat of 100,000 (1,000,000) messages, p95 | ≤ 50 ms | long-chat |
| search all prompts for one word (rare, absent or in every prompt), p95 | ≤ 1 s | long-chat, many-chats |
| search for three words that are all in every prompt, p95 | ≤ 2 s | long-chat |
| test database with indexes | ≤ 500 MB | long-chat |
| first state of a new tab with 5,000 chats, p95 / size | ≤ 1 s / ≤ 1 MB | many-chats |
| chats sent per project at first | ≤ 50 | many-chats |
| a page of the chat list / open a chat, p95 | ≤ 200 ms / ≤ 100 ms | many-chats |
| streamed text to 50 tabs: delivered / delay p95 | 100% / ≤ 250 ms | sockets |
| a tab that stops reading is closed | at ≤ 8 MB waiting | sockets |
| a message above 200,000 characters | refused | sockets |

Search is measured with common words on purpose: the database reads every prompt that matches before it can give the
newest ones, so a rare word takes a few milliseconds and a word in every prompt of 1,000,000 messages over half a
second. A search figure from a rare word alone says nothing about the slow case.

## Code (`types`, `unit`)

No type error (the old ones in the frontend's `build.ts` aside) and no failing test.

## Measured in the running app, not by these scripts

`/metrics` in the chat shows the last 1,000 of each. Targets for daily use:

| metric | target p95 | why |
|---|---|---|
| page open | ≤ 200 ms | feels immediate |
| message save | ≤ 50 ms | it is between the answer and "done" |
| send without the model | ≤ 500 ms | the app's own delay before the provider starts |
| context build | ≤ 100 ms | part of that delay |
| undo | ≤ 2 s | the user waits for it |
| memory update | ≤ 45 s | background |
| first token | no target | the provider's time, shown for comparison |

By hand, in the browser, on a long chat: typing has no visible delay, scrolling up keeps the position, a reload during
a run shows the text so far.
