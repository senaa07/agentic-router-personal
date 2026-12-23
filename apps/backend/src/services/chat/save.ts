// An answer is never lost: saved, tried twice more, and otherwise kept in a file that the next start saves.
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Glob } from "bun";
import { SessionModel } from "db/client";
import type { ChatMessage, Message } from "commons/types";
import { errorKind } from "../../lib/errors";
import { timed } from "../../lib/metrics";
import { ROOT } from "../../lib/paths";
import { writeAtomic } from "../memory/store";
import { rebuildConversation } from "../memory/conversation";
import { addMessage } from "./store";

const RETRY_MS = 500;

// message: as saved. file: where it waits instead. Neither: the chat was deleted meanwhile
export async function saveAnswer(sessionId: string, sessionDir: string, message: Message, n: number): Promise<{ message?: ChatMessage; file?: string }> {
    for (let attempt = 1; ; attempt++) {
        try {
            return { message: await timed("message save", () => addMessage(sessionId, message, n)) };
        } catch (e) {
            console.error(`Couldn't save the answer (try ${attempt}): ${errorKind(e)}`);
            // A check that fails too says nothing about the chat: keep the answer
            if (!(await SessionModel.exists({ _id: sessionId }).then(Boolean, () => true))) return {};
            if (attempt === 3) break;
            await Bun.sleep(RETRY_MS);
        }
    }
    const file = join(sessionDir, "unsaved", `${message.id}.json`);
    await writeAtomic(file, JSON.stringify({ sessionId, n, message }));
    return { file };
}

// At start. A file that can't be saved yet stays for the next one
export async function recoverUnsaved(): Promise<number> {
    let count = 0;
    if (!(await stat(ROOT).catch(() => null))) return 0; // nothing has run yet
    for await (const found of new Glob("session/*/unsaved/*.json").scan({ cwd: ROOT, absolute: true, dot: true })) {
        try {
            const { sessionId, n, message } = JSON.parse(await readFile(found, "utf8"));
            await addMessage(sessionId, message, n);
            await rm(found);
            count++;
            await rebuildConversation(sessionId, dirname(dirname(found)), n);
        } catch (e) {
            console.error(`Couldn't save the answer kept in ${found}: ${errorKind(e)}`);
        }
    }
    return count;
}
