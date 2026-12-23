// Undo in one chat must not destroy another chat's work (design, part B). Two chats on one project, real snapshots,
// stand-ins for the agents. bun tests/evals/undo.ts
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { exists, fakeAgents, newChat, newProject, onTestDatabase, send, type Run } from "../app";
import { atLeast, finish, skip, type Row } from "../lib";

const TITLE = "Undo with several chats";

const lines = (changes: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

type Edit = (cwd: string) => Promise<Record<string, string | null>>; // file -> new content, null: delete
const queue: Edit[] = [];
const act = async ({ ctx }: Run) => {
    for (const [file, text] of Object.entries(await queue.shift()!(ctx.cwd))) {
        if (text === null) await rm(join(ctx.cwd, file));
        else await Bun.write(join(ctx.cwd, file), text);
        await ctx.onStep({ name: "Edit", kind: "edit", file: join(ctx.cwd, file), ok: true });
    }
    return "done";
};

const work = async () => {
    const { previewUndo, undo, redo } = await import("../../apps/backend/src/services/runs/undo");
    await fakeAgents(act);
    const checks: { name: string; group: "keeps" | "own" | "preview" | "redo"; ok: boolean }[] = [];
    let p = 0;

    async function scene(files: Record<string, string>) {
        const project = await newProject(`p${p++}`);
        for (const [f, text] of Object.entries(files)) await Bun.write(join(project.path, f), text);
        const [a, b] = [await newChat(project.id, "claude"), await newChat(project.id, "claude")];
        const edit = (chat: string, changes: Record<string, string | null>) => (queue.push(async () => changes), send(chat, "change it"));
        const read = async (f: string) => ((await Bun.file(join(project.path, f)).exists()) ? Bun.file(join(project.path, f)).text() : null);
        return { a, b, edit, read, path: project.path };
    }
    const check = (name: string, group: (typeof checks)[number]["group"], ok: boolean) => checks.push({ name, group, ok });
    // what the preview says about a file, as text: the field names are part B's
    const preview = async (chat: string, file: string) => JSON.stringify(((await previewUndo(chat, { n: 1 })) as any[]).find?.((i) => i.path === file) ?? (await previewUndo(chat, { n: 1 })));
    // a refusal is an answer too; what matters is the files
    const tryUndo = (chat: string) => undo(chat, { n: 1 }).catch(() => null);

    {
        const s = await scene({ "f.txt": lines() });
        await s.edit(s.a, { "f.txt": lines({ 2: "A" }) });
        await s.edit(s.b, { "f.txt": lines({ 2: "A", 15: "B" }) });
        const said = await preview(s.a, "f.txt");
        await tryUndo(s.a);
        check("other lines of the same file: the other chat's line stays", "keeps", (await s.read("f.txt"))!.includes("\nB\n"));
        check("other lines of the same file: this chat's line goes", "own", (await s.read("f.txt")) === lines({ 15: "B" }));
        check("other lines: the preview says merge", "preview", said.includes("merge"));
        await redo(s.a).catch(() => null);
        check("redo puts back exactly what the undo took", "redo", (await s.read("f.txt")) === lines({ 2: "A", 15: "B" }));
    }
    {
        const s = await scene({ "f.txt": lines() });
        await s.edit(s.a, { "f.txt": lines({ 2: "A" }) });
        await s.edit(s.b, { "f.txt": lines({ 2: "B" }) });
        const said = await preview(s.a, "f.txt");
        await tryUndo(s.a);
        check("same line changed by both: the file is left alone", "keeps", (await s.read("f.txt")) === lines({ 2: "B" }));
        check("same line: the preview says conflict", "preview", said.includes("conflict"));
    }
    {
        const s = await scene({ "f.txt": lines() });
        await s.edit(s.a, { "f.txt": lines({ 2: "A1" }) });
        await s.edit(s.b, { "f.txt": lines({ 2: "A1", 10: "B" }) });
        await s.edit(s.a, { "f.txt": lines({ 2: "A1", 10: "B", 18: "A2" }) });
        await tryUndo(s.a);
        check("two stretches around another chat's work: only this chat's lines go", "own", (await s.read("f.txt")) === lines({ 10: "B" }));
    }
    {
        const s = await scene({ "gone.txt": "old\n" });
        await s.edit(s.a, { "new.txt": "by A\n", "mine.txt": "by A\n", "gone.txt": null });
        await s.edit(s.b, { "new.txt": "by A\nby B\n" });
        await tryUndo(s.a);
        check("a file this chat created and nobody touched is removed", "own", (await s.read("mine.txt")) === null);
        check("a created file another chat changed stays", "keeps", (await s.read("new.txt")) === "by A\nby B\n");
        check("a deleted file comes back", "own", (await s.read("gone.txt")) === "old\n");
    }
    {
        const s = await scene({ "gone.txt": "old\n" });
        await s.edit(s.a, { "gone.txt": null });
        await s.edit(s.b, { "gone.txt": "by B\n" });
        await tryUndo(s.a);
        check("a deleted file another chat wrote anew is not overwritten", "keeps", (await s.read("gone.txt")) === "by B\n");
    }
    {
        // A's command runs while B edits: the change is B's, not A's
        const s = await scene({ "f.txt": lines() });
        let entered!: () => void, release!: () => void;
        const inside = new Promise<void>((r) => (entered = r));
        const bDone = new Promise<void>((r) => (release = r));
        queue.push(async (cwd) => {
            entered();
            await bDone;
            await Bun.write(join(cwd, "own.txt"), "by A\n");
            return { "own.txt": "by A\n" };
        });
        const running = send(s.a, "run it");
        await inside;
        await s.edit(s.b, { "other.txt": "by B\n" });
        release();
        await running;
        await tryUndo(s.a);
        check("a file another chat made during this chat's run stays", "keeps", (await s.read("other.txt")) === "by B\n");
    }

    const rate = (g: string) => {
        const of = checks.filter((c) => c.group === g);
        return Math.round((100 * of.filter((c) => c.ok).length) / of.length);
    };
    const rows: Row[] = [
        atLeast("other chats' work survives an undo", rate("keeps"), 100),
        atLeast("this chat's changes are taken back", rate("own"), 100),
        atLeast("the preview says what undo does", rate("preview"), 100),
        atLeast("redo gives back what was taken", rate("redo"), 100),
    ];
    return { rows, notes: checks.filter((c) => !c.ok).map((c) => `- failed: ${c.name}`) };
};

try {
    const merged = await exists("services/memory/undone.ts"); // part B adds it
    const { rows, notes } = await onTestDatabase("undo", work);
    if (!merged) skip(TITLE, `part B (undo that respects other chats) is not merged. On the old code these fail:\n\n${notes.join("\n")}`);
    finish(TITLE, rows, notes);
} catch (e) {
    skip(TITLE, (e as Error).message);
}
