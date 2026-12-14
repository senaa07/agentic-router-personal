import { basename } from "node:path";

// Claude's own housekeeping tools: no work either
const HOUSEKEEPING = ["TodoWrite", "TaskCreate", "TaskUpdate", "ToolSearch"];

// The reply is the agent's last text. Calls that only touch its notes (project memory, session rules) aren't work the
// user asked for, so text from before such a call stays in the reply: an answer is never replaced by "rules updated".
export function replyText(notesDirs: (string | undefined)[]) {
    const names = notesDirs.filter((d): d is string => !!d).map((d) => basename(d)); // names end in an id, so symlinked paths match too
    let texts: string[] = [];
    let worked = false;
    return {
        text(t: string) {
            if (!t.trim()) return;
            if (worked) texts = [];
            worked = false;
            texts.push(t);
        },
        // target: the file or the command
        tool(target = "", name = "") {
            if (!HOUSEKEEPING.includes(name) && !names.some((n) => target.includes(n))) worked = true;
        },
        value: () => texts.join("\n\n"),
    };
}
