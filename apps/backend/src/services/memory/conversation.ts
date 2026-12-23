// The chat of a session as Markdown, for agents that need detail: one file per 500 tasks, appended to as tasks end.
// Never read back; a part is rebuilt from the database only if it is missing.
import { appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { allMessages, messagesOfTasks, tasksOf } from "../chat/store";
import type { ChatMessage, Task } from "commons/types";
import { redact } from "../../lib/secrets";
import { stamp } from "./rules";
import { writeAtomic } from "./store";
import { errorKind } from "../../lib/errors";

export const PART_TASKS = 500;
export const conversationFile = (sessionDir: string, part: number) => join(sessionDir, `conversation-${String(part).padStart(4, "0")}.md`);

function text(messages: ChatMessage[], tasks: Task[]): string {
    const byN = new Map(tasks.map((t) => [t.n, t]));
    const lines: string[] = [];
    for (const m of messages) {
        const task = m.n ? byN.get(m.n) : undefined;
        if (m.role === "user") lines.push(task ? `## Task ${task.n} (${task.agent}, ${stamp(task.startedAt)})` : "## Before tasks were recorded", "");
        lines.push(`**${m.role === "user" ? "User" : `Assistant${task ? ` (${task.agent})` : ""}`}:** ${redact(m.payload.message)}`, "");
    }
    return lines.join("\n") + "\n";
}

async function rebuild(sessionId: string, file: string, part: number) {
    const first = (part - 1) * PART_TASKS + 1;
    const last = part * PART_TASKS;
    const tasks = await tasksOf(sessionId, { ns: Array.from({ length: PART_TASKS }, (_, i) => first + i) });
    let messages: ChatMessage[] = [];
    if (part === 1) {
        // From the start, so messages from before tasks were recorded are in it
        for await (const m of allMessages(sessionId)) {
            if (m.n && m.n > last) break;
            messages.push(m);
        }
    } else messages = await messagesOfTasks(sessionId, tasks.map((t) => t.n));
    await writeAtomic(file, "# Conversation\n\n" + text(messages, tasks));
}

// The parts before the one being written, for a chat that had none yet. Not waited for: a long chat has many
async function rebuildEarlier(sessionId: string, sessionDir: string, current: number) {
    for (let part = 1; part < current; part++) {
        const file = conversationFile(sessionDir, part);
        if (!(await Bun.file(file).exists())) await rebuild(sessionId, file, part);
    }
}

// After task n ended
export async function writeConversation(sessionId: string, sessionDir: string, n: number): Promise<void> {
    const current = Math.ceil(n / PART_TASKS);
    const file = conversationFile(sessionDir, current);
    if (!(await Bun.file(file).exists())) await rebuild(sessionId, file, current); // it has task n already
    else await appendFile(file, text(await messagesOfTasks(sessionId, [n]), await tasksOf(sessionId, { ns: [n] })));
    void rebuildEarlier(sessionId, sessionDir, current).catch((e) => console.error(`Couldn't rebuild earlier parts of the chat file: ${errorKind(e)}`));
}

// For what was added after its task ended (a recovered answer, the older version's chat): the part is made again, not appended to
export async function rebuildConversation(sessionId: string, sessionDir: string, n: number): Promise<void> {
    await rm(conversationFile(sessionDir, Math.ceil(n / PART_TASKS)), { force: true });
    await writeConversation(sessionId, sessionDir, n);
}
