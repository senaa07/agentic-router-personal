// The memory files of before, taken into the database once per project and once per chat. The files stay as they are.
import { join } from "node:path";
import { MEMORY_TEXT_MAX, type MemoryKind } from "commons/types";
import { MemoryModel } from "db/client";
import { looksSecret } from "./entries";
import { parseRules, rulesFile, unstamp } from "./rules";
import { readRegular, writeAtomic, type Dirs } from "./store";

const FILES: [string, MemoryKind][] = [["rules.md", "rule"], ["preferences.md", "preference"], ["project.md", "fact"], ["decisions.md", "decision"], ["features.md", "fact"]];
const SESSION: Record<string, MemoryKind> = { Rules: "rule", Preferences: "preference", Explanations: "fact" };
type Old = { kind: MemoryKind; text: string; saidBy: "user" | "agent"; status: "active" | "unsure" };

const read = (path: string) => readRegular(path, 200_000);
const DATE = /\d{4}-\d\d-\d\d/;

async function save(scope: "project" | "session", scopeId: string, found: Old[]) {
    for (const e of found) {
        const text = e.text.length > MEMORY_TEXT_MAX ? e.text.slice(0, MEMORY_TEXT_MAX - 1) + "…" : e.text;
        if (looksSecret(e.text)) continue;
        // Upsert by text: an import that stopped half way, or two at once, leave one of each
        await MemoryModel.updateOne({ scope, scopeId, text }, { $setOnInsert: { kind: e.kind, saidBy: e.saidBy, status: e.status } }, { upsert: true });
    }
}

// The marker is written last: a stop before it repeats the import, which changes nothing
async function once(marker: string, work: () => Promise<void>) {
    if (await Bun.file(marker).exists()) return;
    await work();
    await writeAtomic(marker, new Date().toISOString() + "\n");
}

const running = new Map<string, Promise<void>>();

export function importOld(dirs: Dirs, ids: { workspaceId: string; sessionId?: string }): Promise<void> {
    const key = dirs.memory + (ids.sessionId ?? "");
    const work = running.get(key) ?? run(dirs, ids).finally(() => running.delete(key));
    running.set(key, work);
    return work;
}

async function run(dirs: Dirs, ids: { workspaceId: string; sessionId?: string }) {
    await once(join(dirs.memory, ".imported"), async () => {
        const found: Old[] = [];
        for (const [file, kind] of FILES) {
            for (const line of ((await read(join(dirs.memory, file))) ?? "").split("\n")) {
                const bullet = /^\s*[-*+•]\s+(\S.*)$/.exec(line)?.[1];
                if (!bullet) continue;
                const { text, stamp } = unstamp(bullet);
                // A rule or preference the app stamped came from the user's session rules
                const user = !!stamp && (kind === "rule" || kind === "preference");
                if (text) found.push({ kind, text, saidBy: user ? "user" : "agent", status: stamp || DATE.test(text) ? "active" : "unsure" });
            }
        }
        await save("project", ids.workspaceId, found);
    });
    if (!ids.sessionId) return;
    const text = await read(rulesFile(dirs.session));
    if (text === null) return;
    await once(join(dirs.session, ".memory-imported"), () =>
        save("session", ids.sessionId!, Object.entries(parseRules(text)).flatMap(([section, list]) =>
            list.map((e): Old => {
                const user = section !== "Explanations";
                return { kind: SESSION[section]!, text: e.text, saidBy: user ? "user" : "agent", status: user || e.stamp ? "active" : "unsure" };
            }))),
    );
}
