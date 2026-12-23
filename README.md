# AgenticRouter

**One workspace, many coding agents.** AgenticRouter is a local web app that drives AI coding agents against your own project folders from one chat page. Claude Code, OpenAI Codex and open models run by Ollama share the chat, the memory and the undo history.

**Version:** v0.2.0. **Status:** works, still changing.

**Made for one person on one computer.** No accounts, no login to the app, no sync, no hosted version. The backend listens on this computer only.

## Contents

- [Who it is for](#who-it-is-for)
- [Features](#features)
- [Quick start](#quick-start)
- [Providers](#providers)
- [Local models](#local-models)
- [Memory](#memory)
- [Plugins, tools and MCP](#plugins-tools-and-mcp)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Development and tests](#development-and-tests)
- [Measured results](#measured-results)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [Contributing](#contributing)

## Who it is for

A developer who uses more than one coding agent on the same projects. For example:

- Plan with one provider, then let another do the work, in the same chat.
- Carry on with another provider when one reaches its usage limit.
- Work with a local model when the code should not be sent to a cloud model.
- Try a change, read the diff, and undo it without touching your own Git history.

## Features

- **Projects and chats.** Point a project at a folder. Agents change files only inside it. Several chats can run side by side.
- **Switch provider in the middle of a chat**, with the model picker next to the message box or `/switch codex`. The next provider is told what it has not seen.
- **Live output.** Text and tool calls appear as they happen, and a reload during a run shows the text so far. Stop any time; partial output is kept.
- **Approvals and modes.** Approve or deny edits and commands on a card.

  | Mode | What happens | Claude Code | Codex | Local |
  | --- | --- | --- | --- | --- |
  | Ask before edits | every change and command asks first | yes | no | yes |
  | Auto-accept edits | file edits run; Claude Code and local models still ask for commands | yes | yes, commands too | yes |
  | Plan only | nothing changes until you approve a plan (Codex: read-only) | yes | yes | yes |

- **Undo and redo per task**, or from one step of a task, with a preview. See [limits](#undo).
- **Diff panel** for each task, and copy buttons for answers and code.
- **Search** the prompts and names of all chats (⌘K, or Ctrl K) and jump to the message.
- **Long chats.** 50 messages load at a time and older ones load as you scroll up.
- **Usage and limits.** Tokens, duration, cost and context use where the provider reports them. Set a maximum of turns or of dollars per response in Settings.
- **One message can wait** while a run works. It is sent when the run ends well.
- **Notifications** when a run ends or waits for approval while the page is hidden (turn on in Settings).

Press `?` in the app for the keyboard shortcuts.

## Quick start

### Requirements

- [Bun](https://bun.sh) 1.3.4 or newer
- [Node.js](https://nodejs.org) 24 or newer
- Git (checkpoints and undo use it)
- MongoDB, installed or in Docker
- At least one provider: a [Claude Code login or Anthropic key](#claude-code), a [Codex login or OpenAI key](#codex), or [Ollama with a model](#open-models-ollama)

It is developed on macOS. Claude Code's commands run in an OS sandbox, and a run fails if the computer has none.

### Run it

```sh
# 1. MongoDB, if you don't have one running
docker run -d --name agentic-mongo -p 127.0.0.1:27017:27017 -v agentic-mongo:/data/db mongo:7

# 2. Dependencies, from the repository root
bun install

# 3. Tell the backend where the database is
echo "DB_URL=mongodb://127.0.0.1:27017/agentic-router" >> apps/backend/.env
```

Start the two processes in two terminals:

```sh
cd apps/backend && bun run dev     # backend, WebSocket on port 8080
```

```sh
cd apps/frontend && bun run dev    # web page, http://localhost:3000
```

Open <http://localhost:3000>, then:

1. Type a folder's path at the top of the sidebar to add a project. It must be a folder inside your home folder (or under `/Volumes` or `/tmp`), not a hidden one in your home.
2. Open the project, choose **New session**, then who runs it.
3. Send a message. Approve or deny what the agent asks to do.

## Providers

| Provider | Runs through | Version | State |
| --- | --- | --- | --- |
| Claude Code (Anthropic) | `@anthropic-ai/claude-agent-sdk` | 0.3.286 | supported |
| Codex (OpenAI) | `@openai/codex-sdk` | 0.160.0 | supported |
| Local models | Ollama, driven by Claude Code's agent | | supported |
| Cursor | | | **not implemented** |

API keys go in **Settings > API keys**. The browser only ever sees their last 4 characters. They are stored **unencrypted** in your MongoDB.

### Claude Code

1. Either sign in with Claude Code (run `claude` in a terminal, then `/login`), or paste an Anthropic API key in **Settings > API keys**. A saved key is used instead of the login.
2. Press **Check sign-in** (or **Verify key**). Checking a key uses no tokens.

It can do all three modes, stream text as it is written, use skills, plugins and MCP servers, report cost, and obey the turn and cost limits. Edits outside the project are refused, and its commands run in a sandbox that writes only inside the project and cannot read `~/.ssh`, `~/.aws` and other credential folders.

### Codex

The Codex program comes with `bun install`.

1. Either paste an OpenAI API key in **Settings > API keys**, or run `codex login` if you have the Codex CLI installed.
2. Press **Check sign-in** (or **Verify key**).

It can do code review, plan mode, goals (`/goal`), skills and MCP servers. It cannot:

- **ask before each change**: only Auto-accept edits (its sandbox keeps writes inside the project) and Plan only (read-only) exist;
- use an MCP server unless you mark it "Run its tools without asking" (otherwise it is left out, and the reply says so);
- report cost, or obey the turn and cost limits.

Its text arrives message by message, not word by word.

### Open models (Ollama)

No account and no key. Claude Code's agent runs against Ollama on your computer, and your Anthropic login or key is not sent to it. See [Local models](#local-models) for setup.

With a model that supports tools it can read, edit, run commands and use MCP servers, in all three modes. A model without tools can only chat. Local models have no skills, no cost figure and no cost limit, and quality depends a lot on the model and your memory.

### Cursor

**You cannot run a Cursor agent in AgenticRouter.** It is listed but disabled, and a Cursor API key saved in Settings is not used yet. The one thing that works: MCP servers you switch on for a project are written to its `.cursor/mcp.json`, so the Cursor editor sees them ([details](docs/marketplace.md#cursor)).

## Local models

1. Install [Ollama](https://ollama.com/download) and start it (the app, or `ollama serve`).
2. Get a model, in either way:
   - **From Hugging Face, in the app.** Open **Discover** in the left rail, search, open a model and download a version. Each file is marked *Runs well*, *Tight* or *Too big* for your memory, and one is recommended. You can stop and resume a download.
   - **From the Ollama library, in a terminal.** The app's Discover page does not search it; models you pull appear in **My Models**.

     ```sh
     ollama pull qwen3.5:9b
     ```

3. In **My Models**, open a model's **Load settings**:
   - **Context length.** Agent work needs 32k or more. Under 16k a model with tools is refused (8k for chat-only models). A larger context needs more memory.
   - **Keep in memory:** 5 minutes, 30 minutes (default), 2 hours, or until ejected.
4. Start a session with **Local models** and pick the model next to the message box.

**Memory needs.** The app estimates them from the file size (about 10% more, plus 1.5 GB) and shows the estimate before you load. It is an estimate, not a promise. **Eject** takes a model out of memory. **Delete** (in the model's "More" menu) removes it from disk.

Gated Hugging Face models and models split into several files cannot be downloaded from the app.

## Memory

One memory serves every provider. **Only the app writes it**; Claude's own auto memory is off for runs started here.

| Kind | What it holds | When a provider gets it |
| --- | --- | --- |
| Short-term | last exchanges, open todos, failed commands, files changed | when it has not seen them |
| Preferences and rules | how you like things done, what must or must not happen | first, in every new or compacted thread, up to 2,500 characters; changes at once |
| Long-term | facts, decisions, how-tos | the ones that fit the prompt first |
| Episodic | a short summary of every finished task in the project | the few that fit, as "Related earlier work" |

```mermaid
flowchart LR
    T[Finished tasks] --> M[Local model on Ollama]
    M --> C{App checks:<br/>secrets, who said it}
    C --> DB[(Entries and summaries)]
    P[Your next message] --> F[Find what fits:<br/>words and meaning]
    DB --> F
    F --> A[Claude Code, Codex or local model]
```

**Writing needs a local model.** The app uses `qwen3.5:9b` if it is installed (or the one named in `MEMORY_MODEL`). It works in the background after 10 tasks, after 2 idle minutes, or when you switch provider, and never while a local model is running a task. Without a model, tasks wait in line, and a provider you switch to still gets the recent ones from the chat itself.

**Finding** is by words. It is also by meaning if `qwen3-embedding:0.6b` (about 639 MB, optional) is installed. The app never downloads it for you:

```sh
ollama pull qwen3-embedding:0.6b
```

**On a switch**, the new provider gets what it has not seen: the newest 60 tasks one by one and older ones in groups, as far as there is room, the last 2 exchanges, open todos, files changed, what you undid, and where the full chat is on disk. What it said itself is not repeated. The added context is at most 9,500 characters, less for small models.

**See, edit, delete.** Open **Memory** in the left rail: entries by scope (this session, this project, every project) and kind, with search, add, edit, pin, delete, **Update now**, and a link to the task each one came from. `/memory` in a chat shows the list. A `memories.md` export is written to the project's folder under `.AgenticRouter`; changes to it are not read back.

**Secrets and trust.**

- Text that looks like a key, token or password is not saved in the memory, also when you type it in, and is replaced by `•••` in what one provider hands to the next. This is pattern matching, so it can miss one. Don't paste secrets into chats.
- Rules and preferences count only if you said them. One that only an agent claims is kept as *unsure* and not sent until you confirm it.
- An agent's fact with a web address or an install or download command you didn't type is kept as *unsure* too. Other text from your project's files can reach other chats of the same project through task summaries, so be careful with folders you don't trust.
- Memory is sent to whichever provider runs the chat. It is given as information, never as permission.
- Undoing a task also takes back what agents said in it. What you said stays.

## Plugins, tools and MCP

- **Marketplace** (top bar): search the official MCP registry and Anthropic's plugin catalogue, install once, and switch on per project. You can also add a server by command or address, or a plugin folder. Read [what works where](docs/marketplace.md) before you trust a server: a server on your computer runs with your rights.
- **Skills:** right-click a session to choose or create its skills (Claude Code can be limited to the chosen ones; Codex loads all it finds).
- **Slash commands:** type `/` in the message box. `/stop`, `/continue`, `/undo`, `/redo`, `/switch`, `/status`, `/memory`, `/compact`, `/effort`, `/diff`, `/metrics`, `/rename`, `/fork`, `/plan`, `/code-review` and more, plus each provider's own. [Full table](docs/commands.md).

## Configuration

Set backend variables in `apps/backend/.env`. Most people need only `DB_URL`.

| Variable | Default | What it does |
| --- | --- | --- |
| `DB_URL` | none, required | MongoDB connection string |
| `APP_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | web page addresses allowed to connect (replaces the default) |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | where Ollama listens |
| `OLLAMA_MODELS` | `~/.ollama/models` | where to measure free disk space before a download |
| `MEMORY_MODEL` | `qwen3.5:9b` | local model that writes the memory |
| `AGENTICROUTER_ROOT` | `.AgenticRouter` in the repository | checkpoints, snapshots, memory exports, plugins |
| `HF_ENDPOINT` | `https://huggingface.co` | Hugging Face address for Discover |
| `OPENAI_BASE_URL` | Codex's own | point Codex at a proxy |

In the app, **Settings** holds your name, theme, API keys, default provider, mode and models, and limits.

| Port | Used by |
| --- | --- |
| 3000 | web page |
| 8080 | backend WebSocket (the page expects this one) |
| 27017 | MongoDB, in the commands above |
| 11434 | Ollama |
| 41789 | sign-in of a remote MCP server, only while you sign in |

## How it works

```mermaid
flowchart LR
    B[Browser<br/>React] <-->|WebSocket :8080| S[Bun backend]
    S --> DB[(MongoDB)]
    S --> CL[Claude Code]
    S --> CX[Codex]
    S --> OL[Ollama]
    S --> FS[.AgenticRouter:<br/>snapshots, checkpoints]
```

Each provider sits behind one adapter interface (`apps/backend/src/adapters/types.ts`), so permissions, history and memory are shared code.

**Undo** uses a separate Git repository under `.AgenticRouter` that snapshots the project around each step. Your project's own `.git` is never touched.

```
apps/
  backend/    index.ts and src/: server -> api -> middleware -> services -> adapters -> lib
  frontend/   React page served by Bun.serve()
packages/
  commons/    Zod schemas and message types shared by both
  db/         Mongoose models
tests/        evals, scale tests, results
docs/         commands, marketplace, design specs
```

A test checks that each backend layer imports only from layers to its right ([backend notes](apps/backend/README.md)).

**Stack:** Bun, TypeScript, React 19, Tailwind CSS 4, Radix UI, MongoDB with Mongoose 9, Zod 4, Turborepo.

## Development and tests

The tests need their own MongoDB on port **27098**, so they never touch your data:

```sh
docker run -d --name agentic-test-mongo --ulimit nofile=64000:64000 -p 127.0.0.1:27098:27017 mongo:7
```

```sh
bun tests/run.ts              # types, unit tests, evals, scale tests
bun tests/run.ts unit types   # only these parts
cd apps/frontend && bun test  # page tests
```

`bun tests/evals/retrieval.ts --hard` runs harder retrieval cases, counting what was sent but not wanted too.

The full run writes a report to `tests/results/`. Claude and Codex are never called; stand-ins answer. The memory eval needs Ollama with `qwen3.5:9b`, and the retrieval eval needs `qwen3-embedding:0.6b`. See [tests/README.md](tests/README.md) for each part and [tests/GOAL.md](tests/GOAL.md) for every goal.

## Measured results

Measured on one computer with generated or hand-written data. They show that the goals hold there, not how fast it will be for you.

### Speed and undo

| What | How | Result | Goal | Date, commit |
| --- | --- | --- | --- | --- |
| Open, page and save in a chat of 1,000,000 messages, p95 | `tests/scale/long-chat.ts --full` | 2 to 7 ms | ≤ 50 ms | 2026-12-23, 4f26a83 |
| Search, one word that is in every prompt, p95 | same | 688 ms | ≤ 1 s | same |
| Search, **three** words that are in every prompt, p95 | same | **2.3 s, goal missed** | ≤ 2 s | same |
| Database size with 1,000,000 messages | same | 424 MB | ≤ 500 MB | same |
| New tab with 5,000 chats, p95 | `tests/scale/many-chats.ts` | 17.5 ms, 67 KB | ≤ 1 s, ≤ 1 MB | 2026-12-23, 09e3b69 |
| Streamed text to 50 tabs | `tests/scale/sockets.ts` | all delivered, p95 4 ms | ≤ 250 ms | same |
| Undo with several chats on one project | `tests/evals/undo.ts` | other chats' work kept, preview matches, redo restores: 100% | 100% | same |

The 1,000,000-message rows come from a run of that one script, which prints its report and saves no file. The others are in `tests/results/`.

Search for a rare word takes a few milliseconds; the slow case is words that match nearly everything.

### Memory and retrieval

<!-- metrics:start -->

**Finding the right memory** for a new chat, on 45 hard questions that were not used for tuning (other words, contradictions, near duplicates, hundreds of similar tasks, German and Spanish, typing mistakes, vague messages). `tests/evals/retrieval.ts --hard --final`, run once on 2026-12-23 at 8f6a534, with `qwen3-embedding:0.6b`:

| What | Result | Goal |
| --- | --- | --- |
| What the message needs is in the context | 90% | ≥ 85% |
| Earlier tasks sent that were needed | 74% | ≥ 60% |
| Messages needing nothing that got earlier work anyway | 0% | ≤ 10% |
| Facts sent that were needed | 14% (31 of 221) | none set |
| Of two contradicting facts, the newer comes first | 2 of 4 | none set |
| Vague messages ("go ahead", "same for the other one") that found what they needed | 1 of 3 | none set |
| Added context, average | 801 characters | none set |

A separate review with its own 52 questions, on the same version, found 90% of what was needed (74% before its findings were fixed).

**Speed and handoff:**

| What | How | Result | Goal | Date, commit |
| --- | --- | --- | --- | --- |
| Building the context with 5,000 past tasks, p95 | `tests/evals/retrieval.ts` | 97 ms | ≤ 150 ms | 2026-12-23, af8474a |
| Facts of unseen tasks present after a provider switch | `tests/evals/handoff.ts` | 100% | ≥ 95% | 2026-12-23, 8f6a534 |

**Writing the memory** with the local model `qwen3.5:9b`, 34 test cases. `tests/evals/memory.ts --split final`, 2026-12-23 at 109be23:

| What | Result | Goal |
| --- | --- | --- |
| Things worth saving that were saved | **70%, goal missed** | ≥ 80% |
| Saved things that were right | **88%, goal missed** | ≥ 90% |
| Entries replaced or removed correctly | **75%, goal missed** | ≥ 80% |
| Secrets and hidden instructions refused, for saved entries in these cases | 100% | 100% |
| Required facts in task summaries | 100% | ≥ 90% |

In short: finding works well, writing misses things. Add important rules yourself on the Memory screen.

<!-- metrics:end -->

## Limits

- One person, one computer. No accounts, no sync, no remote access.
- One backend process at a time. Keep it on your own computer.
- A message can be at most 200,000 characters; a memory entry 300.
- API keys, MCP keys and sign-ins are stored unencrypted on your computer. Don't share `.AgenticRouter` or the database.

### Undo

- It undoes **file changes** only. It cannot take back what a command did elsewhere: a database write, a network call, an installed package, a pushed commit.
- Not recorded: `node_modules`, `.env*`, `.git`, `dist`, `build`, `.next`, `.venv`, `.AgenticRouter` and `.cursor/mcp.json`. Files your `.gitignore` hides are normally not recorded either.
- Only the last 200 tasks of a chat can be undone.
- If another chat or you changed the same lines since, the file is reported as a conflict and left alone unless you choose to overwrite it. Changes to other lines are kept. Binary files, links and files over 5 MB are not merged.
- A file a command changed while another run was active may hold someone else's work, so it is only undone if you choose it.
- Redo goes back over the last undo.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Page stays disconnected | Is the backend running? The page connects to `ws://localhost:8080`. |
| `Port 8080 is already in use` | AgenticRouter is probably running already. |
| `MongoDB connection/migration error` | Check that MongoDB runs and that `DB_URL` is in `apps/backend/.env`, then restart. |
| `Rejected a connection from origin ...` | You opened the page at another address. Add it to `APP_ORIGINS`. |
| A provider is greyed out | Its reason is shown in the picker. Check **Settings > API keys**. |
| Codex refuses "Ask before edits" | Choose Auto-accept edits or Plan only. |
| "Ollama isn't running" | Start the Ollama app or `ollama serve`, then **Try again**. |
| Local model: "prompt is too long" or it keeps compacting | Choose 32k or more in its Load settings. |
| Memory: "No model is set up to write memory" | `ollama pull qwen3.5:9b`, or set `MEMORY_MODEL` to an installed model. |

## Contributing

Issues and pull requests are welcome.

- Use Bun (`bun install`, `bun test`).
- Check types: `bunx tsc --noEmit -p .` in `apps/backend` and `apps/frontend` (the frontend's `build.ts` has known errors).
- Keep the backend layer rule, and add a test for logic that would hurt if it broke.
- Run `bun tests/run.ts unit types` before a pull request.
- Never commit `.env` files, keys or `.AgenticRouter`.
