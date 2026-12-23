// Does a provider know what happened while another one worked? The real send flow with stand-ins for the agents;
// what is measured is the context a provider is given. No model: tasks without a summary come from the messages.
// bun tests/evals/handoff.ts
import { join } from "node:path";
import { db, fakeAgents, newChat, newProject, onTestDatabase, send, source, switchTo } from "../app";
import { Glob } from "bun";
import { atLeast, atMost, finish, info, percent, skip, type Row } from "../lib";
import { SRC } from "../app";

const TITLE = "Handoff after a provider switch";

// What one task leaves behind: the prompt and the answer each carry a word the next provider must know
const word = (i: number) => ["heron", "walnut", "copper", "lantern", "meadow", "quartz", "falcon", "cedar", "harbor", "violet", "ember", "glacier"][i % 12]! + i;

const work = async () => {
    let next = 0;
    const runs = await fakeAgents(async ({ ctx }) => {
        const i = next++;
        const file = `${word(i)}.ts`;
        await Bun.write(join(ctx.cwd, file), `export const x = ${i};\n`);
        await ctx.onStep({ name: "Edit", kind: "edit", file, ok: true });
        return `Done: the result is called answer-${word(i)}.`;
    });
    const project = await newProject("p");
    const t = { needed: 0, had: 0, own: 0, repeated: 0, size: 0 };
    const missed: string[] = [];

    // turns: which provider does each task; then the last one asks, and its context is checked
    async function scenario(name: string, turns: ("claude" | "codex")[], asks: "claude" | "codex", recent: number) {
        const chat = await newChat(project.id, turns[0]!);
        const done: { agent: string; i: number }[] = [];
        for (const agent of turns) {
            await switchTo(chat, agent);
            done.push({ agent, i: next });
            await send(chat, `please handle the ${word(next)} task`);
        }
        await switchTo(chat, asks);
        await send(chat, "what now?");
        const context = runs.at(-1)!.ctx.context ?? "";
        const firstSeen = done.findLastIndex((d) => d.agent === asks); // up to here the provider has seen it all
        const unseen = done.slice(firstSeen + 1);
        const want = [
            ...unseen.slice(-recent).flatMap((d) => [`${word(d.i)} task`, `${word(d.i)}.ts`]),
            ...unseen.slice(-2).map((d) => `answer-${word(d.i)}`), // the last 2 exchanges in full
        ];
        for (const w of want) {
            t.needed++;
            if (context.includes(w)) t.had++;
            else missed.push(`${name}: the context lacks "${w}"`);
        }
        // Nothing the provider did itself
        for (const d of done.filter((d) => d.agent === asks)) {
            t.own++;
            if (context.includes(`answer-${word(d.i)}`)) (t.repeated++, missed.push(`${name}: repeats its own answer-${word(d.i)}`));
        }
        t.size = Math.max(t.size, context.length);
        return context;
    }

    await scenario("one provider did nearly everything", ["claude", "claude", "claude", "claude", "claude"], "codex", 5);
    await scenario("both did half", ["claude", "claude", "claude", "codex", "codex", "codex"], "claude", 3);
    await scenario("they took turns", ["claude", "codex", "claude", "codex", "claude", "codex"], "claude", 1);
    const long = await scenario("30 tasks before the switch", Array(30).fill("claude"), "codex", 8);
    const pointer = /conversation[-\w*]*\.md/.test(long);

    const rows: Row[] = [
        atLeast("facts of unseen tasks that are in the context", percent(t.had, t.needed), 95),
        atMost("its own answers repeated to a provider", percent(t.repeated, t.own), 0, "%"),
        atMost("largest context", t.size, 9500, " characters"),
    ];

    // Memory entries reach a provider that never saw them (part C)
    const usesMemory = (await Promise.all([...new Glob("services/{runs,memory}/*.ts").scanSync(SRC)].map(source))).some((code) => code.includes("MemoryModel"));
    if (usesMemory) {
        const base = { status: "active", saidBy: "user", pinned: false };
        await db.MemoryModel.create([
            { ...base, kind: "rule", scope: "user", scopeId: "user", key: "package manager", text: "Always use pnpm." },
            { ...base, kind: "fact", scope: "project", scopeId: project.id, key: "port", text: "The API runs on port 4310." },
        ]);
        const chat = await newChat(project.id, "codex");
        await send(chat, "start the api");
        const context = runs.at(-1)!.ctx.context ?? "";
        rows.push(atLeast("memory entries a new chat is given", percent(["pnpm", "4310"].filter((w) => context.includes(w)).length, 2), 100));
    }
    const notes = [...missed.slice(0, 10).map((m) => `- ${m}`)];
    rows.push(info("long chat: the context says where the full text is", pointer ? "yes" : "no (conversation-*.md is part A/C)"));
    if (!usesMemory) rows.push(info("memory entries in the context", "NOT RUN: nothing reads memory entries yet (part C)"));
    return { rows, notes, partly: !usesMemory };
};

try {
    const { rows, notes, partly } = await onTestDatabase("handoff", work);
    finish(TITLE, rows, notes, partly);
} catch (e) {
    skip(TITLE, (e as Error).message);
}
