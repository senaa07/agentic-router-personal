# Backend structure: plan

**Goal:** `apps/backend` sorted by concern. Only code moves: messages, database, files on disk and screen stay the same.
**Approved by the owner:** this layout, backend only.

## Layout

```
apps/backend/
  index.ts                 starts the app, nothing else (stays here: `bun --watch index.ts`)
  src/
    server/                sockets: start the server, connected tabs, opening state
    middleware/            origin check, validation, holding a busy project
    api/                   router.ts + one file per topic: workspaces, sessions, chat, approvals, undo, skills, settings, marketplace
    services/
      runs/                run an agent, tasks, approvals waiting for an answer, context, /plan and /code-review prompts
      history/             snapshots, diffs
      memory/              step log, checkpoints, handoff, project memory
      marketplace/         catalogue, resolving, testing, sign-in, plugins/
      cursor/              .cursor/mcp.json
      settings/            providers and keys
    adapters/              as now
    lib/                   paths, mask, errors, running state, database-ready
  tests/
```

## Rules (all tasks)

- **Direction:** server -> api -> middleware -> services -> adapters -> lib. A layer imports only from itself or layers further right. `import type` is free. No import cycles.
  One exception, listed in the test: adapters may import `services/settings` and `services/marketplace/plugins/codexCopy` (Codex builds its plugin copy when it runs).
- **No behaviour change.** Function bodies move as they are, with their comments: same texts, same order of checks, same places of `await` (several claims must happen before the first await), same broadcasts. No renaming for taste, no clean-ups, no new abstractions. A bug you find goes in the report, not in the diff.
- Services and api never import from `server/`. They get `send` and `broadcast` through a small context object or a function parameter.
- `.AgenticRouter` stays in the repo root. Its path is set once, in `src/lib/paths.ts`.
- Use `git mv`, so history follows the files. No index files that only re-export (adapters/index.ts exists already and stays).
- Files stay below about 400 lines where that is natural. `oauth.ts`, `cursorConfig.ts` and the adapters move whole.
- Relative imports, no path aliases. No new dependencies.

## Task 1: Move the files

- `adapters/` -> `src/adapters/`; `origin.ts` -> `src/middleware/origin.ts`; `User.ts`, `UserManager.ts` -> `src/server/`
- `tasks.ts` -> `src/services/runs/`; `history.ts` -> `src/services/history/`; `store.ts` -> `src/services/memory/`; `settings.ts` -> `src/services/settings/`
- `catalog.ts`, `registryConfig.ts`, `integrations.ts`, `oauth.ts`, `serverRun.ts`, `plugins.ts` -> `src/services/marketplace/`; `cursorConfig.ts` -> `src/services/cursor/`
- `mask.ts` -> `src/lib/`; `ROOT` from `store.ts` -> `src/lib/paths.ts`; split `shared.ts` into `src/lib/running.ts` (runningSessions, busyWorkspaces), `src/lib/errors.ts` (errorKind), `src/lib/database.ts` (ready/failed), `src/middleware/validate.ts` (invalid)
- `*.test.ts` -> `tests/`
- Check: `ROOT` is still `<repo>/.AgenticRouter`; `bun test` 89 pass; types clean; every file the code finds through `import.meta` or a relative path still resolves.

## Task 2: Split the connection and the messages

- `index.ts` keeps the start order (listen first, then database, recovery, upgrades) and calls `src/server/start.ts` for the sockets.
- `src/server/`: `connection.ts` (one tab: send, held messages, release, close), `tabs.ts` (all tabs, broadcast; replaces UserManager and `connected`), `init.ts` (opening state), `start.ts`.
- `src/api/router.ts`: message type -> handler, unknown type -> same error; also the rule which answers go to the other tabs (`SHARED`, `session-created`).
- `src/api/*.ts`: validation plus the call to a service. `src/middleware/hold.ts`: holdWorkspace, holdSession.
- `src/services/runs/`: `sendMessage.ts` (the add-message flow), `runAgent.ts`, `approvals.ts` (pending cards and the 30 s grace period; the server tells it how many tabs are open), `context.ts` (contextFor, markDelivered), `commands.ts` (prompts, reviewDiff, savePlan), `status.ts` (/status, /memory).
- `User.ts` and `UserManager.ts` are gone afterwards.

## Task 3: Split the marketplace, add the structure test and the README

- `integrations.ts`: handlers -> `src/api/marketplace.ts`; names, defaults, resolveRun -> `resolve.ts`; what the browser sees -> `list.ts`; test functions -> `testing.ts` (next to `serverRun.ts`); upgrades -> `upgrade.ts`; Cursor turns and statuses -> `src/services/cursor/sync.ts`.
- `plugins.ts` -> `src/services/marketplace/plugins/`: `paths.ts`, `fetch.ts` (git, copyTree, acquire), `read.ts` (manifest, components, servers, placeholders), `clean.ts` (headers, defuse, assertClean), `codexCopy.ts`, `install.ts` (install, remove, clearPluginTemp). The cycle between plugins and integrations goes away.
- `tests/structure.test.ts`: one small test that reads the imports under `src/` and fails on a wrong direction or a cycle.
- `apps/backend/README.md`: the layout, the direction rule, "where do I add ..." (a message type, a provider, a setting), how to start and test. At most 50 lines.

## Check after every task

`bun test`, `bunx tsc --noEmit`, and the reviewer compares old and new: every moved function body against the original, and the same list of messages sent to the old and the new backend must give the same answers.
