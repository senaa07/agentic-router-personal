# MCP and plugin marketplace: design

Date: 2026-12-13. Branch: `feature/mcp-marketplace`. "(call)" marks a choice made for the owner.

## 1. Goal

One Marketplace screen to find and install MCP servers and plugins. Install once; it works in Claude and Codex, and MCP servers also in the Cursor editor. Each project has its own on/off switch.

Not goals: running Cursor chats in AgenticRouter, ratings, publishing, automatic updates, encrypting stored keys (existing gap).

## 2. Approaches

- **A. Use each agent's own plugin manager.** Rejected: `codex plugin add` enables a plugin in every Codex session on the computer, and keys, trust and sign-in would be set up twice.
- **B. The app installs, and passes what is enabled to each run. Chosen.** Nothing is enabled outside the app, and each project has its own switch.
- **C. Write config files into each project.** Used only for Cursor, which reads nothing else. Puts files in the user's repo.

Checked with Codex 0.160: a Claude-format plugin copied to `$CODEX_HOME/plugins/cache/agenticrouter/<name>/<version>/` stays off, and `plugins.<name>@agenticrouter.enabled=true` turns it on for one run. A symlink there doesn't work.

## 3. Catalogues

- **MCP servers:** `https://registry.modelcontextprotocol.io/v0.1/servers` (`search`, `cursor`, `limit`, `version=latest`). Only `active` entries. The backend fetches; the browser never does.
- **Plugins:** `anthropics/claude-plugins-official`, `.claude-plugin/marketplace.json`, cached in memory for an hour.
- The existing manual forms stay (command, URL, local plugin folder).
- Catalogue text is untrusted: plain text only, and links only if `https:`.
- A catalogue that can't be reached shows its error and a Retry. Installed items keep working.

## 4. Installing an MCP server

The browser sends the registry name, version, which package or remote, and the values typed. The backend fetches that entry again and builds the config. The browser shows the exact command or URL, with secrets masked, before Install.

| Type | Command |
|---|---|
| npm | `npx -y <id>@<version>` + package arguments |
| pypi | `uvx <id>==<version>` + package arguments |
| oci | `docker run -i --rm <runtime arguments> -e KEY... <image>` + package arguments |
| remote | `streamable-http` -> `http`, `sse` -> `sse`, with headers |

- Runtime arguments go before the package for npm and pypi too. nuget, mcpb, cargo and packages that don't use stdio are shown as "not supported yet".
- Inputs have `isRequired`, `isSecret`, `default`, `choices` and `{variables}`. A missing required value is an error naming it.
- Docker `-e KEY={secret}` becomes `-e KEY` plus an env entry, so the key isn't in the command line. Any other secret in an argument marks the config `secretArgs`, and the arguments are never sent to the browser.
- A missing `npx`, `uvx` or `docker` is reported before installing.
- Names follow the existing rule (letters, numbers, dashes, max 40) and are unique across servers, plugins and plugins' servers.

## 5. Installing a plugin

1. Fetch into `.AgenticRouter/plugins/<name>/<version>/` (git, `https://` only, pinned to the catalogue's `sha`, or the resolved commit if it has none; no submodules, no prompts, hooks off). Supported sources: relative path, `url`, `git-subdir`, `github`, and a local folder (copied). Others are "not supported yet". A `path` outside the repo and symlinks leading outside the plugin are refused.
2. If there is no `plugin.json`, write one from the catalogue entry.
3. Take the MCP servers out (`.mcp.json` and `mcpServers`), replace `${CLAUDE_PLUGIN_ROOT}`, and store them on the integration. They then behave like any other server, named `<plugin>-<server>`.
4. `${NAME}` left in a server's config is a value to ask for. The server isn't used until it's filled in; `${NAME:-default}` uses the default.
5. Make the Codex copy: the same skills, commands turned into skills, no hooks, no subagents. Recreated before a run if missing.

| Part | Claude | Codex |
|---|---|---|
| Skills, MCP servers | Yes | Yes |
| Commands | Yes | Yes, as skills |
| Hooks, subagents | Yes | No |

The screen shows what a plugin contains and what Codex won't get. Plugins can run code on the computer (hooks, servers), so Install shows the source repository and commit first.

## 6. Per project

- `Workspace.integrations: ObjectId[]` replaces `Session.integrations`. Migration: each workspace gets every integration its sessions had, then the session field is removed. Safe to run again.
- Installing from a project's screen turns the item on there only. Other projects stay off.
- Skills keep their per-session choice. A change applies from the next message; it is refused while a task runs in that project.
- Uninstall removes it from all projects, the files, the Codex copy and Cursor's file. It is refused while a task runs in a project that uses it.

## 7. Trust

Existing rule, unchanged: tools of an untrusted server ask first in Claude, and Codex, which can't ask, doesn't get the server. One switch per item, "Run its tools without asking (needed for Codex)", off by default, changeable later. Each row says which agents will use it and why not. A plugin's switch covers all its servers.

## 8. Remote sign-in (OAuth)

One sign-in serves Claude and Codex. `@modelcontextprotocol/sdk` `auth()` does discovery, client registration, PKCE and refresh.

- "Sign in" appears when a server answers 401 to a connection test. The app opens the sign-in page through a link the user clicks, `https:` or loopback only.
- The callback is `http://127.0.0.1:41789/callback`, listening only during a sign-in, for at most 5 minutes. `state` must match.
- Tokens are stored with the integration and never sent to the browser. Before each run they are refreshed and passed as an `Authorization` header.
- If that fails, the run goes on without the server and the chat says so.
- Servers that don't allow client registration say so and suggest a token header.

## 9. Cursor editor

Turning an MCP server on writes it to `<project>/.cursor/mcp.json`; turning it off or uninstalling removes it. Plugins' MCP servers are included; skills and commands aren't.

- **stdio: a launcher.** The entry holds only `command`, the path of a script `<name>.sh` (mode 700) that starts the server with its arguments, and `envFile` (`<name>.env`, mode 600) if it has env values. So no argument and no value is ever in the file, `secretArgs` or not. Not on Windows; a value a dotenv file can't hold safely is reported and the server isn't written.
- **One folder per real project path:** `.AgenticRouter/cursor/<first 16 hex digits of the path's SHA-256>/` holds the launchers, the env files and `state.json` (hashes of the entries the app wrote, and the project paths). Projects on the same folder share one Cursor file, so they are written together: an entry stays while any of them has the server on.
- **Remote: `${env:NAME}` unless it is known to be harmless.** Header values are always `${env:AGENTICROUTER_<SERVER>_<WHAT>_<HASH>}`, and the screen names the variable to set. The address is written as it is only if it came from the registry with nothing typed into it, or is plainly safe (https or local, no user, query or fragment, only path parts like `mcp`, `sse`, `api`, `v1`); otherwise it is a variable too. OAuth servers: only the address, since Cursor signs in itself. A value with `${` in it isn't written, and is reported.
- **Whose entry is it:** with a record for this project, it is the app's only if it is exactly what the app wrote; an entry the user changed is theirs from then on. Without a record, it is the app's if it is the app's launcher form with no other field (and has `envFile` where one is expected), or if another project's record holds it and that project is gone from its path (it was moved). Any other entry of the same name is the user's: left alone and reported.
- The file is changed by splicing, so every other byte stays. A file that isn't valid JSON, or a symlink, is never touched; the problem is reported.
- `.cursor/mcp.json` is left out of undo snapshots: undo and redo neither delete nor restore it.
- A Cursor problem never blocks Claude or Codex.

## 10. Files

| File | Change |
|---|---|
| `apps/backend/catalog.ts` (new) | Both catalogues, registry entry -> config |
| `apps/backend/plugins.ts` (new) | Fetch, process, Codex copy, remove |
| `apps/backend/oauth.ts` (new) | Sign-in, refresh |
| `apps/backend/cursorConfig.ts` (new) | `.cursor/mcp.json` |
| `apps/backend/integrations.ts` (new) | Handlers moved from `User.ts`, plus `resolveIntegrations(workspace)` for runs |
| `apps/frontend/src/Marketplace.tsx` (new) | The screen; replaces `IntegrationsDialog` |

`resolveIntegrations` flattens plugins into one plugin entry plus its servers, so the adapters change little.

## 11. Tests

Few, in one file: registry entry -> command (npm, pypi, docker secret, missing value), plugin processing (servers taken out, path escape refused, command -> skill), Cursor merge (keeps the user's entries, no keys, invalid JSON untouched). Then a real run with Claude and Codex.
