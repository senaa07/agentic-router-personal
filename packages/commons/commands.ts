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
    const m = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const name = COMMANDS.find((c) => c.name === m?.[1])?.name;
    return name ? { name, arg: (m![2] ?? "").trim() } : null;
}
