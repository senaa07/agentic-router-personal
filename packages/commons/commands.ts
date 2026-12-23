// Commands typed in the chat box. Handled by AgenticRouter, so they're the same for every provider.
export type CommandName = "stop" | "continue" | "undo" | "redo" | "switch" | "status" | "memory" | "compact" | "plan" | "code-review" | "effort" | "diff" | "metrics" | "rename" | "fork";

export const COMMANDS: readonly { name: CommandName; args?: string; description: string }[] = [
    { name: "stop", description: "Stop the running task" },
    { name: "continue", description: "Continue the latest interrupted task" },
    { name: "undo", description: "Undo the latest task" },
    { name: "redo", description: "Redo the last undo" },
    { name: "switch", args: "<provider>", description: "Change provider" },
    { name: "status", description: "Provider, task, progress, files changed" },
    { name: "memory", description: "Show the project memory" },
    { name: "compact", description: "Summarize the conversation to free up context" },
    { name: "plan", args: "<task>", description: "Write a plan and stop. Changes no files" },
    { name: "code-review", args: "[focus]", description: "Review uncommitted changes. Changes no files" },
    { name: "effort", args: "<low|medium|high|xhigh|max|auto>", description: "Set how hard the model thinks" },
    { name: "diff", description: "Show the uncommitted changes" },
    { name: "metrics", description: "Show how long the app's own work takes" },
    { name: "rename", args: "<name>", description: "Rename this session" },
    { name: "fork", description: "Copy this session into a new one" },
];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

// Other names for a command. An exact name the provider lists or maps comes first; the app's own are the same for every provider.
export const ALIASES: Record<string, string> = { review: "code-review", btw: "side", branch: "fork", cost: "usage", stats: "usage" };

// null: not ours (or only a prefix of a longer word), so it is sent as typed
export function parseCommand(text: string, theirs: (name: string) => boolean = () => false): { name: CommandName; arg: string } | null {
    const m = /^\/([A-Za-z-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const typed = m?.[1]?.toLowerCase();
    const name = COMMANDS.find((c) => c.name === (typed === "branch" && !theirs(typed) ? "fork" : typed))?.name; // /Compact is /compact: it never goes out as a message
    return name ? { name, arg: (m![2] ?? "").trim() } : null;
}

// ---- Provider commands: resolved on the server, per message, for the session's provider ----

// The app's own: they work across providers and are never sent to an agent (/compact has a message of its own)
export const APP_COMMANDS = ["stop", "continue", "undo", "redo", "switch", "status", "memory", "compact", "effort", "diff", "metrics", "rename", "fork"];

// Not run: the app has its own control, or they would change the provider's setup past the approval cards
const REFUSED_HINTS: Record<string, string> = {
    clear: "Start a new session instead.",
    new: "Start a new session instead.",
    reset: "Start a new session instead.",
    model: "Pick the model next to the message box.",
    config: "Use Settings.",
    settings: "Use Settings.",
    mcp: "Use Integrations.",
    resume: "Pick the session in the sidebar.",
    login: "Use Settings > Providers.",
    logout: "Use Settings > Providers.",
    permissions: "Use the edit mode next to the message box.",
    "allowed-tools": "Use the edit mode next to the message box.",
    "auto-mode-setup": "It changes the provider's setup.",
    import: "It changes the provider's setup.",
    "reload-plugins": "Use Integrations.",
    heapdump: "This isn't run from here.",
    "workflow-launch-exec": "This isn't run from here.",
};
// Per provider: documented commands that are not run here, each with a short hint. Also the listed ones that only fail ("isn't available here")
const hints = (hint: string, names: string) => names.split(" ").map((n): [string, string] => [n, hint]);
const TERMINAL = "It only works in the provider's own terminal.";
const SETUP = "It changes the provider's setup.";
const THEME = "Terminal looks aren't used here.";
const APP = "Pick it in the app's own controls.";
export const NOT_HERE: Record<string, Record<string, string>> = {
    claude: Object.fromEntries([
        ...hints(TERMINAL, "access add-dir agents artifacts autofix-pr background bug cd changelog chrome copy desktop exit export feedback help ide keybindings mobile passes powerup privacy-settings radio rate-limit-options release-notes remote-control remote-env restart rewind sandbox scroll-speed setup-bedrock setup-vertex statusline stickers subtask tags tasks teleport terminal-setup tui upgrade voice web-setup workflows"),
        ...hints(THEME, "theme"),
        ...hints(SETUP, "install-github-app install-slack-app design-login plugin"),
        ...hints("Claude Code doesn't offer it outside its terminal.", "advisor autocompact color output-style fast focus reload-skills extra-usage usage-credits design-consent design-revoke"),
        ...hints("Only Codex has it.", "ps apps memories"),
        ...hints("The project's skills are listed after / in the menu.", "skills"),
        ...hints("Hooks are not changed from here.", "hooks"),
        ...hints("The project memory is shown with /memory.", "memory"),
    ]),
    codex: Object.fromEntries([
        ...hints(TERMINAL, "ide keymap setup-default-sandbox agents subagents archive delete copy exit experimental approve feedback mention presets daybreak voice app raw quit debug-config statusline title pets tui export cd pwd worktree daemon warnings"),
        ...hints(THEME, "vim theme"),
        ...hints(APP, "fast"),
    ]),
};
// provider: leave out for a user's own skill, which only the app-wide list can refuse
export const refusedHint = (name: string, provider?: string): string | undefined => {
    const n = name.toLowerCase();
    if (name.startsWith("__")) return "Names starting with __ are internal.";
    if (Object.hasOwn(REFUSED_HINTS, n)) return REFUSED_HINTS[n];
    const table = provider && Object.hasOwn(NOT_HERE, provider) ? NOT_HERE[provider]! : undefined;
    return table && Object.hasOwn(table, n) ? table[n] : undefined;
};

// What the agent is told when the provider has neither the command nor a mode for it
export const FALLBACKS: Record<string, (args: string) => string> = {
    plan: (a) => `Make a plan for this task. Change no files and run no commands. Write the complete plan: the steps, the files involved and the risks. Then stop.\n\nTask: ${a}`,
    "code-review": (a) =>
        `Review the uncommitted changes in this project: look at them yourself (git status, git diff). Change no files. Report real problems only: bugs, security, data loss, broken behavior. For each: file and line, what goes wrong, and a fix, most serious first. If you find nothing, say so.${a ? `\n\nFocus on: ${a}` : ""}`,
    "security-review": (a) => `Review the uncommitted changes in this project for security problems (look at them yourself with git). Change no files. For each: file and line, the risk, and a fix.${a ? `\n\nFocus on: ${a}` : ""}`,
    recap: (a) => `Give a short recap of this conversation so far: what was asked, what was done, what is left.${a ? `\n\n${a}` : ""}`,
    init: (a) => `Look at this project and write a short CLAUDE.md or AGENTS.md for it: what it is, how to build and test it, and its conventions.${a ? `\n\n${a}` : ""}`,
};

// A typed "/name args" of any name; null: not a slash command
export function parseSlash(text: string): { name: string; arg: string } | null {
    const m = /^\/([A-Za-z0-9_:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    return m ? { name: m[1]!, arg: (m[2] ?? "").trim() } : null;
}

// Claude's documented commands and bundled skills that it runs itself; one it doesn't list right now is refused, not sent as text
export const CLAUDE_OWN = "batch claude-api context dataviz debug deep-research design design-sync doctor fewer-permission-prompts goal insights list-agents loop run run-skill-generator schedule security-review side simplify skill-doctor ship steward team-onboarding ultrareview update-config usage verify".split(" ");

export type CommandRoute = "command" | "mode" | "prompt" | "refused";
export type ProviderCommands = {
    id: string;
    live: { name: string; aliases?: string[]; builtin?: boolean; prompt?: boolean }[]; // what the provider lists right now, with the names that also reach each
    map: Record<string, "command" | "mode">; // the adapter's own map: command -> how it runs it
    others?: { name: string; description: string }[]; // what another provider lists
};
// send: the text for the agent (route "prompt" and "mode": what it is told; "command": the command as typed)
export type Resolved = { name: string; args: string; route: CommandRoute; send: string; hint?: string; builtin?: boolean }; // hint: why it was refused, a whole message; builtin: the provider's own command

const has = (o: object, k: string) => Object.hasOwn(o, k);

// null: known nowhere, so the text goes as typed. Names are compared in lower case; an exact name comes before an alias.
export function resolveCommand(p: ProviderCommands, typed: string, args: string): Resolved | null {
    // An exact name the provider has wins over an alias; the app's own names win over both
    const exact = typed.toLowerCase();
    const has1 = (n: string) => has(p.map, n) || p.live.some((c) => c.name.toLowerCase() === n);
    const lower = !has1(exact) && !APP_COMMANDS.includes(exact) && has(ALIASES, exact) ? ALIASES[exact]! : exact;
    const refuse = (name: string, why: string): Resolved => ({ name, args, route: "refused", send: "", hint: why.startsWith("Describe") ? why : `/${name} isn't run here. ${why}` });
    // The app's own commands are the app's, whatever a provider calls its commands or their aliases
    if (APP_COMMANDS.includes(lower)) return refuse(lower, `Use the app's own /${lower} from the message box.`);
    const named = p.live.filter((c) => c.name.toLowerCase() === lower);
    const entry = named.find((c) => !c.builtin) ?? named[0] ?? p.live.find((c) => c.aliases?.some((a) => a.toLowerCase() === lower));
    const name = entry?.name ?? lower;
    const key = name.toLowerCase();
    if (APP_COMMANDS.includes(key)) return refuse(lower, `Use the app's own /${key} from the message box.`);
    // The provider's own commands are refused by its table; a skill of the user's with the same name is not
    const by = entry && !entry.builtin ? undefined : p.id;
    const hint = refusedHint(lower, by) ?? refusedHint(key, by);
    if (hint) return refuse(name, hint);
    const how = has(p.map, key) ? p.map[key] : entry && !entry.prompt ? "command" : undefined;
    const builtin = entry?.builtin;
    // Like a mode, a side question is the user's own text
    if (how === "command" && key === "side" && args.startsWith("/")) return refuse(name, `Describe the question in words after /${name}; it can't start with "/".`);
    if (how === "command") return { name, args, route: "command", send: `/${name}${args ? " " + args : ""}`, ...(builtin && { builtin }) };
    // A mode's text is the user's own task; one that starts with "/" would be taken for a command
    if (how === "mode") return args.startsWith("/") ? refuse(name, `Describe the task in words after /${name}; it can't start with "/".`) : { name, args, route: "mode", send: args };
    if (has(FALLBACKS, key)) return { name, args, route: "prompt", send: FALLBACKS[key]!(args) };
    const other = p.others?.find((o) => o.name.toLowerCase() === lower);
    if (other) return { name, args, route: "prompt", send: `${other.description}${args ? `\n\n${args}` : ""}` };
    // Documented, but this provider doesn't list it right now (or its list didn't load): never sent as plain text
    return CLAUDE_OWN.includes(key) && p.id === "claude" ? refuse(name, "Claude Code doesn't offer it right now.") : null;
}

// The signals that prove the route ran. An adapter reports one of them; `confirmed` is true only with it.
export function expectedProofs(provider: string, name: string, route: CommandRoute): string[] {
    if (route === "prompt") return []; // nothing to prove: it is only a prompt
    if (name === "side") return ["forked thread"]; // the question ran in a copy: its id differs from the session's thread
    if (provider === "codex" && name === "goal") return ["thread/goal/updated", "answered"]; // answered: get, pause, clear
    if (provider === "codex" && VIEWS.includes(name)) return ["answered"];
    if (route === "mode") return [provider === "codex" ? "plan item" : "permissionMode plan"];
    if (provider === "codex") return [name === "code-review" ? "exitedReviewMode" : name === "compact" ? "contextCompaction" : "accepted"];
    // Claude's local built-ins (/context) answer without a model call and fire no hook
    return name === "compact" ? ["compact_boundary"] : ["UserPromptExpansion", LOCAL_PROOF];
}
// Codex commands that only read: no model turn, the answer is the reply
export const VIEWS = ["usage", "ps", "skills", "hooks", "plugins", "apps", "memories"];
export const LOCAL_PROOF = "answered by Claude Code itself";
// undefined for a prompt: there is no built-in command to confirm
export const isConfirmed = (provider: string, name: string, route: CommandRoute, proof?: string): boolean | undefined => (route === "prompt" ? undefined : !!proof && expectedProofs(provider, name, route).includes(proof));

// Reviews, plans and side questions change no files; --fix and --comment ask for changes, so a review with them runs in the session's mode
export const readOnlyCommand = (name: string, args: string) => name === "plan" || name === "side" || (name === "code-review" && !/(^|\s)--(fix|comment)(\s|$)/.test(args));
