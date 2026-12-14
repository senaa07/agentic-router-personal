# backend

A local Bun server. The browser talks to it over a WebSocket on port 8080 (loopback only).
It drives Claude, Codex and Cursor, and keeps its data in MongoDB and in `.AgenticRouter` (repo root).

## Layout

```
index.ts          starts the app: listen first, then database, recovery, upgrades
src/server/       sockets: start, one tab (connection.ts), all tabs (tabs.ts), opening state (init.ts)
src/api/          router.ts + one file per topic: check the message, call a service
src/middleware/   origin check, validation (validate.ts), holding a busy project (hold.ts)
src/services/     the work: runs, history, memory, marketplace (plugins/), cursor, settings
src/adapters/     one file per agent (claude, codex, cursor)
src/lib/          small shared things: paths, mask, errors, running state, database-ready
tests/            bun tests, including structure.test.ts
```

## The direction rule

server -> api -> middleware -> services -> adapters -> lib

A file imports only from its own layer or from layers further right, and there are no import cycles.
`import type` and packages don't count. One exception: adapters may import `services/settings` and
`services/marketplace/plugins/codexCopy`. `tests/structure.test.ts` checks all of this.
Services and api never import from `server/`. They get `send` and `broadcast` as a parameter (`Client` in `src/lib/client.ts`).

## Where do I add ...

- A message type: its schema in `packages/commons/incoming.ts`, its answer in `packages/commons/outgoing.ts`,
  a handler in the topic file in `src/api/`, and a `case` in `src/api/router.ts` (marketplace messages: in `src/api/marketplace.ts`).
  The work itself goes in a service.
- An agent (provider of runs): an adapter in `src/adapters/`, listed in `src/adapters/index.ts`,
  and its id in `AGENT_IDS` in `packages/commons/incoming.ts` and in the session's `agent` list in `packages/db/index.ts`.
- A setting: the field in `UpdateSettingsSchema` (`packages/commons/incoming.ts`), what the browser gets in `ClientSettings` (`packages/commons/outgoing.ts`),
  the stored field in `packages/db/index.ts`,
  and the read and write in `src/services/settings/settings.ts` (`src/api/settings.ts` only passes it on).
  An API key provider is an entry in `PROVIDERS` there and in `PROVIDER_IDS` in commons.

## Start and test

Run these in `apps/backend`. The app needs `DB_URL` (a MongoDB address) in its environment.
The tests need an empty MongoDB on port 27098: `docker run --rm -d -p 127.0.0.1:27098:27017 mongo:7`.

```bash
bun install
bun run dev          # bun --watch index.ts
bun test
bunx tsc --noEmit
```
