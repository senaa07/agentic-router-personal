// Commands typed in the chat box. Handled by AgenticRouter, so they're the same for every provider.
export type CommandName = "stop" | "continue" | "undo" | "redo" | "switch" | "status" | "memory" | "compact" | "plan" | "code-review";

export const COMMANDS: readonly { name: CommandName; args?: string; description: string }[] = [
    { name: "stop", description: "Stop the running task" },
    { name: "continue", description: "Continue the latest interrupted task" },
    { name: "undo", description: "Undo the latest task" },
    { name: "redo", description: "Redo the last undo" },
    { name: "switch", args: "<provider>", description: "Change provider" },
    { name: "status", description: "Provider, task, progress, files changed" },
    { name: "memory", description: "Show the project memory" },
    { name: "compact", description: "Start a fresh thread on the same provider with memory and a handoff" },
    { name: "plan", args: "<task>", description: "Write a plan and stop. Changes no files" },
    { name: "code-review", args: "[focus]", description: "Review uncommitted changes. Changes no files" },
];

// null: not ours (or only a prefix of a longer word), so it is sent as typed
export function parseCommand(text: string): { name: CommandName; arg: string } | null {
    const m = /^\/([A-Za-z-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const name = COMMANDS.find((c) => c.name === m?.[1]?.toLowerCase())?.name; // /Compact is /compact: it never goes out as a message
    return name ? { name, arg: (m![2] ?? "").trim() } : null;
}

// ---- Provider commands: resolved on the server, per message, for the session's provider ----

// The app's own: they work across providers and are never sent to an agent (/compact has a message of its own)
export const APP_COMMANDS = ["stop", "continue", "undo", "redo", "switch", "status", "memory", "compact"];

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
    hooks: "Hooks are not changed from here.",
    "auto-mode-setup": "This changes the provider's setup, so it isn't run here.",
    import: "This changes the provider's setup, so it isn't run here.",
    "reload-plugins": "Use Integrations.",
    heapdump: "This isn't run from here.",
    "workflow-launch-exec": "This isn't run from here.",
};
export const refusedHint = (name: string): string | undefined => (name.startsWith("__") ? "Names starting with __ are internal." : Object.hasOwn(REFUSED_HINTS, name.toLowerCase()) ? REFUSED_HINTS[name.toLowerCase()] : undefined);

// What the agent is told when the provider has neither the command nor a mode for it
export const FALLBACKS: Record<string, (args: string) => string> = {
    plan: (a) => `Make a plan for this task. Change no files and run no commands. Write the complete plan: the steps, the files involved and the risks. Then stop.\n\nTask: ${a}`,
    "code-review": (a) =>
        `Review the uncommitted changes in this project: look at them yourself (git status, git diff). Change no files. Report real problems only: bugs, security, data loss, broken behavior. For each: file and line, what goes wrong, and a fix, most serious first. If you find nothing, say so.${a ? `\n\nFocus on: ${a}` : ""}`,
    "security-review": (a) => `Review the uncommitted changes in this project for security problems (look at them yourself with git). Change no files. For each: file and line, the risk, and a fix.${a ? `\n\nFocus on: ${a}` : ""}`,
    init: (a) => `Look at this project and write a short CLAUDE.md or AGENTS.md for it: what it is, how to build and test it, and its conventions.${a ? `\n\n${a}` : ""}`,
};

// A typed "/name args" of any name; null: not a slash command
export function parseSlash(text: string): { name: string; arg: string } | null {
    const m = /^\/([A-Za-z0-9_:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    return m ? { name: m[1]!, arg: (m[2] ?? "").trim() } : null;
}

export type CommandRoute = "command" | "mode" | "prompt" | "refused";
export type ProviderCommands = {
    id: string;
    live: { name: string; aliases?: string[]; builtin?: boolean }[]; // what the provider lists right now, with the names that also reach each
    map: Record<string, "command" | "mode">; // the adapter's own map: command -> how it runs it
    others?: { name: string; description: string }[]; // what another provider lists
};
// send: the text for the agent (route "prompt" and "mode": what it is told; "command": the command as typed)
export type Resolved = { name: string; args: string; route: CommandRoute; send: string; hint?: string; builtin?: boolean }; // hint: why it was refused, a whole message; builtin: the provider's own command

const has = (o: object, k: string) => Object.hasOwn(o, k);

// null: known nowhere, so the text goes as typed. Names are compared in lower case; an exact name comes before an alias.
export function resolveCommand(p: ProviderCommands, typed: string, args: string): Resolved | null {
    const lower = typed.toLowerCase();
    const refuse = (name: string, why: string): Resolved => ({ name, args, route: "refused", send: "", hint: why.startsWith("Describe") ? why : `/${name} isn't run here. ${why}` });
    // The app's own commands are the app's, whatever a provider calls its commands or their aliases
    if (APP_COMMANDS.includes(lower)) return refuse(lower, `Use the app's own /${lower} from the message box.`);
    const entry = p.live.find((c) => c.name.toLowerCase() === lower) ?? p.live.find((c) => c.aliases?.some((a) => a.toLowerCase() === lower));
    const name = entry?.name ?? lower;
    const key = name.toLowerCase();
    if (APP_COMMANDS.includes(key)) return refuse(lower, `Use the app's own /${key} from the message box.`);
    const hint = refusedHint(lower) ?? refusedHint(key);
    if (hint) return refuse(name, hint);
    const how = has(p.map, key) ? p.map[key] : entry ? "command" : undefined;
    const builtin = entry?.builtin;
    if (how === "command") return { name, args, route: "command", send: `/${name}${args ? " " + args : ""}`, ...(builtin && { builtin }) };
    // A mode's text is the user's own task; one that starts with "/" would be taken for a command
    if (how === "mode") return args.startsWith("/") ? refuse(name, `Describe the task in words after /${name}; it can't start with "/".`) : { name, args, route: "mode", send: args };
    if (has(FALLBACKS, key)) return { name, args, route: "prompt", send: FALLBACKS[key]!(args) };
    const other = p.others?.find((o) => o.name.toLowerCase() === lower);
    return other ? { name, args, route: "prompt", send: `${other.description}${args ? `\n\n${args}` : ""}` } : null;
}

// The signals that prove the route ran. An adapter reports one of them; `confirmed` is true only with it.
export function expectedProofs(provider: string, name: string, route: CommandRoute): string[] {
    if (route === "prompt") return []; // nothing to prove: it is only a prompt
    if (route === "mode") return [provider === "codex" ? "plan item" : "permissionMode plan"];
    if (provider === "codex") return [name === "code-review" ? "exitedReviewMode" : name === "compact" ? "contextCompaction" : "accepted"];
    // Claude's local built-ins (/context) answer without a model call and fire no hook
    return name === "compact" ? ["compact_boundary"] : ["UserPromptExpansion", LOCAL_PROOF];
}
export const LOCAL_PROOF = "answered by Claude Code itself";
// undefined for a prompt: there is no built-in command to confirm
export const isConfirmed = (provider: string, name: string, route: CommandRoute, proof?: string): boolean | undefined => (route === "prompt" ? undefined : !!proof && expectedProofs(provider, name, route).includes(proof));

// Reviews and plans change no files; --fix and --comment ask for changes, so a review with them runs in the session's mode
export const readOnlyCommand = (name: string, args: string) => name === "plan" || (name === "code-review" && !/(^|\s)--(fix|comment)(\s|$)/.test(args));
