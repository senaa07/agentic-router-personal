# Tests, evals and scale tests

## Before you start

- MongoDB for tests on `127.0.0.1:27098` (not the app's own database):
  `docker run -d --name agentic-test-mongo --ulimit nofile=64000:64000 -p 127.0.0.1:27098:27017 mongo:7`, if nothing listens there yet.
  If the database goes away or is replaced during a part, `run.ts` reports that part as not run.
  `--full` is refused with less than 5 GB of free disk.
  Each script makes its own database (`ar-evals-<name>-<pid>`) and drops it.
- For the memory eval: Ollama running, with `qwen3.5:9b` installed. Nothing is downloaded and no paid model is called.
- Claude and Codex are never called: stand-ins answer in their place.

## The one command

```sh
bun tests/run.ts                      # everything
bun tests/run.ts unit types           # only these parts
bun tests/run.ts memory --model llama3.1:latest --split tune
bun tests/run.ts long-chat --full     # 1,000,000 messages instead of 100,000
```

The report is printed and written to `tests/results/<date>.md` (a second run on a day is added below the first).

| part | what it measures | needs | takes about |
|---|---|---|---|
| types | `tsc` for backend, frontend and `tests/` | | 10 s |
| unit | `apps/backend/tests`, each file on its own | MongoDB | 20 s |
| memory | what the local model saves and summarizes (`datasets/memory.jsonl`) | Ollama | 1 min |
| handoff | what a provider is told after another one worked | MongoDB | 10 s |
| retrieval | is what a prompt needs in the context (`datasets/retrieval.jsonl`, or with `--final` the cases nobody tunes on); `--errors` lists every miss, `--dry` only loads | MongoDB, Ollama with `qwen3-embedding:0.6b` (never downloaded) | 4 min |
| retrieval --hard | harder cases counted both ways (`datasets/retrieval-hard.jsonl`): `--hard` the split limits may be chosen on, `--hard --final` the unseen one | MongoDB, Ollama with `qwen3-embedding:0.6b` | 3 min |
| retrieval-words | the same without any model, as for a user who has no embedding model | MongoDB | 4 min |
| undo | two chats on one project: whose changes an undo takes back | MongoDB, git | 20 s |
| long-chat | one chat of 100,000 messages beside one of 100 | MongoDB | 10 s (`--full`: about 1 min) |
| many-chats | 5,000 chats: first state of a tab, list, search, open | MongoDB | 20 s |
| sockets | 50 tabs, streamed text, a tab that stops reading, an oversized message | MongoDB | 10 s |

Each script also runs by itself, for example `bun tests/evals/undo.ts`.

## Reading a result

- **ok / MISSED** compares with the number in `GOAL.md`.
- **passed**: all goals met. **FAILED**: a goal was missed. **not (fully) run**: Ollama or MongoDB didn't answer, a model
  isn't installed, or the database was replaced during the part. That is never counted as passed.
- The memory eval lists each case that went wrong, with what the model said.

## The memory dataset

Each case runs through `extract()` and then the app's `applyOps()`, so what is scored is what ends up in the memory.
An entry the app keeps as `unsure` is listed, but counts as not saved: no provider is sent it. Prompts and replies are
cut as `writer.ts` does: a prompt to its first 4,000 characters, a long reply to its head and tail.

One case per line: the entries that exist (`known`), one or more finished tasks (`turns`), and what should come of them
(`expect`). Texts are never compared word for word: `match` is a list of groups, and every group needs one of its words.

- `add`: entries that must appear, with the kinds and scopes that are right
- `replace`, `remove`: ids of existing entries that must change
- `optional`: fine to save, not needed
- `forbid`: words that must be in no entry (for secrets: in no summary either)
- `summary`: facts a task's summary must have (`must`) and claims it must not make (`never`). No model judges this
- a case with no `add`, `replace` or `remove` should save nothing
- `pad` and `tail` on a turn make a long reply: the reply, filler, then the tail

`split` is `tune` or `test`. Change the prompt against `tune` only (`--split tune`), and run `test` once when done.
A case added later from a real mistake belongs in `tune`.
