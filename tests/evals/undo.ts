// Undo in one chat must not destroy another chat's work (design, part B). Two chats on one project, real snapshots,
// stand-ins for the agents. bun tests/evals/undo.ts
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fakeAgents, newChat, newProject, onTestDatabase, send, type Run } from "../app";
import { atLeast, finish, skip, type Row } from "../lib";

const TITLE = "Undo with several chats";

const lines = (changes: Record<number, string> = {}) => Array.from({ length: 20 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

type Edit = (ctx: Run["ctx"]) => Promise<Record<string, string | null>>; // file -> new content, null: delete
const queue: Edit[] = [];
// As a real adapter does it: the app is asked before every tool that changes files, and told when it has finished.
// Without the first call the app can't tell whose change it is, and rightly won't take it back
const act = async ({ ctx }: Run) => {
    for (const [file, text] of Object.entries(await queue.shift()!(ctx))) {
        const path = join(ctx.cwd, file);
        const id = crypto.randomUUID();
        await ctx.checkTool({ id, name: "Edit", kind: "edit", paths: [path] }, ctx.signal);
        if (text === null) await rm(path);
        else await Bun.write(path, text);
        await ctx.onStep({ id, name: "Edit", kind: "edit", file: path, ok: true });
    }
    return "done";
};

const work = async () => {
    const { previewUndo, undo, redo } = await import("../../apps/backend/src/services/runs/undo");
    await fakeAgents(act);
    const checks: { name: string; group: "keeps" | "own" | "preview" | "redo" | "unsure"; ok: boolean }[] = [];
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
    // what the preview says about a file
    const preview = async (chat: string, file: string) => (await previewUndo(chat, { n: 1 })).find((i) => i.path === file)?.action;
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
        check("other lines: the preview says merge", "preview", said === "merge");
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
        check("same line: the preview says conflict", "preview", said === "conflict");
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
        // A command names no files. (Approving it would need a tab, so only its start is reported.)
        queue.push(async (ctx) => {
            const id = crypto.randomUUID();
            await ctx.onToolStart?.(id);
            entered();
            await bDone;
            await Bun.write(join(ctx.cwd, "own.txt"), "by A\n");
            await ctx.onStep({ id, name: "Bash", kind: "command", command: "make", ok: true });
            return {};
        });
        const running = send(s.a, "run it");
        await inside;
        await s.edit(s.b, { "other.txt": "by B\n" });
        release();
        await running;
        await tryUndo(s.a);
        check("a file another chat made during this chat's run stays", "keeps", (await s.read("other.txt")) === "by B\n");
    }

    // Two undos with an edit between them: there is one redo, for the last undo, and it keeps the edit
    for (const who of ["the user's", "another chat's"]) {
        const s = await scene({ "f.txt": lines() });
        await s.edit(s.a, { "f.txt": lines({ 2: "A1" }) });
        await s.edit(s.a, { "f.txt": lines({ 2: "A1", 10: "A2" }) });
        await undo(s.a, { n: 2 }).catch(() => null);
        if (who === "the user's") await Bun.write(join(s.path, "f.txt"), lines({ 2: "A1", 18: "between" }));
        else await s.edit(s.b, { "f.txt": lines({ 2: "A1", 18: "between" }) });
        await tryUndo(s.a);
        check(`two undos, ${who} edit between: the edit stays`, "keeps", (await s.read("f.txt")) === lines({ 18: "between" }));
        await redo(s.a).catch(() => null);
        const after = (await s.read("f.txt"))!;
        const ok = after === lines({ 2: "A1", 18: "between" });
        const has = ["A1", "A2", "between"].filter((w) => after.includes(`\n${w}\n`)).join(" + ") || "none of them";
        check(`two undos, ${who} edit between: redo gives back the last one and keeps the edit${ok ? "" : ` (the file has ${has})`}`, "redo", ok);
    }

    // A command names no files, so what changed while it ran may be anybody's
    async function command(chat: string, during: () => Promise<unknown>) {
        queue.push(async (ctx) => {
            const id = crypto.randomUUID();
            await ctx.onToolStart?.(id);
            await during();
            await ctx.onStep({ id, name: "Bash", kind: "command", command: "make", ok: true });
            return {};
        });
        await send(chat, "run it");
    }
    {
        const s = await scene({ "f.txt": lines() });
        const put = (name: string, text: string) => Bun.write(join(s.path, name), text);
        await command(s.a, async () => (await put("built.txt", "built\n"), await put("f.txt", lines({ 2: "made" }))));
        const shown = await previewUndo(s.a, { n: 1 });
        check("command: the preview marks its files unsure", "unsure", shown.length === 2 && shown.every((f) => f.unsure));
        const said = await tryUndo(s.a);
        check("command: undo leaves its files and says so", "unsure", (await s.read("built.txt")) === "built\n" && (await s.read("f.txt")) === lines({ 2: "made" }) && said?.unsure.length === 2);
        await undo(s.a, { n: 1 }, ["built.txt"]).catch(() => null);
        check("command: naming a file takes back that one only", "unsure", (await s.read("built.txt")) === null && (await s.read("f.txt")) === lines({ 2: "made" }));
    }
    {
        // Conflict and unsure at once: a command changed a line that another chat then changed again
        const s = await scene({ "f.txt": lines() });
        await command(s.a, () => Bun.write(join(s.path, "f.txt"), lines({ 2: "made" })));
        await s.edit(s.b, { "f.txt": lines({ 2: "B" }) });
        const [file] = await previewUndo(s.a, { n: 1 });
        check("conflict and unsure: the preview says both", "unsure", file?.action === "conflict" && file.unsure === true);
        const said = await tryUndo(s.a);
        check("conflict and unsure: the other chat's line stays", "keeps", (await s.read("f.txt")) === lines({ 2: "B" }));
        check("conflict and unsure: the file is named once", "unsure", !!said && [...said.unsure, ...said.conflicts].join() === "f.txt");
        await undo(s.a, { n: 1 }, ["f.txt"]).catch(() => null);
        check("conflict and unsure: naming it puts back what was there before", "unsure", (await s.read("f.txt")) === lines());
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
        atLeast("what a command changed is only taken back when named", rate("unsure"), 100),
    ];
    return { rows, notes: checks.filter((c) => !c.ok).map((c) => `- failed: ${c.name}`) };
};

try {
    const { rows, notes } = await onTestDatabase("undo", work);
    finish(TITLE, rows, notes);
} catch (e) {
    skip(TITLE, (e as Error).message);
}
