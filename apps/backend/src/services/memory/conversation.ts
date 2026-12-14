// conversation.md: the whole chat of a session, rebuilt from the database (never read back). For agents that need detail.
import { join } from "node:path";
import type { Message, Task } from "commons/types";
import { stamp } from "./rules";
import { writeAtomic } from "./store";

export async function writeConversation(sessionDir: string, conversation: Message[], tasks: Task[]): Promise<void> {
    const lines = ["# Conversation", ""];
    let task: Task | undefined;
    for (const m of conversation) {
        if (m.role === "user") {
            task = tasks.find((t) => t.messageId === m.id);
            lines.push(task ? `## Task ${task.n} (${task.agent}, ${stamp(task.startedAt)})` : "## Before tasks were recorded", "");
        }
        lines.push(`**${m.role === "user" ? "User" : `Assistant${task ? ` (${task.agent})` : ""}`}:** ${m.payload.message}`, "");
    }
    await writeAtomic(join(sessionDir, "conversation.md"), lines.join("\n"));
}
