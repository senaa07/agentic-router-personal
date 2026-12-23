# Marketplace

Find and install MCP servers and plugins in one place. You install something once and switch it on for each project. It works in Claude and Codex, and MCP servers also work in the Cursor editor.

## Find, install, switch on

1. Open **Marketplace** and choose a project at the top.
2. Search under **MCP servers** (the official MCP registry) or **Plugins** (Anthropic's plugin catalogue).
3. Open an entry, fill in what it asks for (keys, addresses) and install. It is switched on in the chosen project.
4. Under **Installed** you switch it on or off for the chosen project, test it, sign in, or uninstall it. "Add by hand" is there too: a command, an address, or a plugin folder.

A new project starts with everything off. Uninstalling removes it from every project, and waits until no task is running in them.

**Test** starts the server once, connects and stops it again. If it fails, you see the end of its own output with keys hidden. If the app isn't sure that it hid everything, you only see a short reason.

## "Run its tools without asking"

This switch belongs to the installed item and counts in every project where it is on.

| | Switch on | Switch off |
| --- | --- | --- |
| Claude | uses the tools directly | asks you before each tool |
| Codex | uses the tools directly | can't ask, so it leaves the server out and says so |

Only switch it on for servers you trust. A server you start on this computer is a program with your rights, whatever this switch says.

## Plugins: what works where

| Part | Claude | Codex | Cursor |
| --- | --- | --- | --- |
| Skills, commands | yes | yes | no |
| MCP servers | yes | yes, with the switch above on | yes |
| Subagents | yes | no | no |
| Hooks, language servers | yes | no | no |

Hooks and language servers run code on your computer without asking, whatever the switch says. The install page shows if a plugin has them. Parts that would give a plugin extra rights (such as tool permissions inside a skill) are taken out, and the plugin's card under Installed lists what was removed.

## Cursor

Servers that are on in a project are written to `.cursor/mcp.json` in its folder. The app only changes its own entries. If you edit one of them, it is yours from then on. Changes to this file don't show in a task's list of changed files, and undo doesn't revert them.

- There are no keys in the file. Where Cursor needs one, the file names an environment variable, and the app shows which one to set.
- **Don't commit `.cursor/mcp.json`.** It points to files on your computer that others don't have.
- On Windows, servers that are started on this computer aren't written to Cursor.

## Sign-in

Some remote servers want a sign-in instead of a key. Press **Test**, then **Sign in**, and finish in the browser. The answer comes back on port 41789 of this computer, so that port must be free. Cursor signs in by itself.

## What you need

Many servers are started by another program: `npx` (comes with Node.js), `uvx` (comes with uv) or `docker`. If it is missing, the app says so before it installs a server; for a plugin's servers, Test shows it.

For marketplace servers started with `npx`, npm reads your `~/.npmrc`, but not npm's global `npmrc` and not the project's. If you use your own registry, put it in `~/.npmrc`.

## Where things are stored

- `.AgenticRouter` in the app's folder: plugins and their data, and for Cursor the start scripts and env files.
- `~/.codex/plugins/cache/agenticrouter`: the copies of plugins that Codex reads. It goes when the last plugin is uninstalled.
- The app's database: the list of what is installed, with keys and sign-ins.

**Keys are stored unencrypted on this computer**, in the database and in Cursor's start scripts and env files (only your user can read those files). Don't share or commit `.AgenticRouter`.

While Codex runs, the environment values (often keys) of servers started on this computer are visible in this computer's process list.

## Coming from an older version

At the first start:

- Integrations move from sessions to projects. What was on in any session of a project is now on for the whole project.
- Plugins you added by folder are copied into the app. Later changes in your folder don't reach the copy: uninstall the plugin and add it again.
- If a plugin's folder is gone, the app says so on its card and works without it.
- Every project that has MCP servers switched on gets a `.cursor/mcp.json`.

If you go back to the old version, nothing is lost from the list, but everything is switched off, and plugins are without their MCP servers.
