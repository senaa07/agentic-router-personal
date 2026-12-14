import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRules, promoteRules, rulesText, template } from "../src/services/memory/rules";
import { buildContext } from "../src/services/memory/store";

let dir: string;
beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "rules-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

const meta = { n: 7, agent: "codex" as const, at: "2026-12-13 22:40" };
const stamped = "2026-12-13 22:31, claude, task 5";
const before = `# Session rules\nChecked up to task 6 (claude, x)\n\n## Rules\n- Never push to main. _(${stamped})_\n- Old rule. _(${stamped})_\n\n## Preferences\n\n## Explanations\n`;
const file = (rules: string, checked = "Checked up to task 7") => `# Session rules\n${checked}\n\n## Rules\n${rules}\n\n## Preferences\n\n## Explanations\n`;

test("counts added, changed and removed, and stamps only what is new", () => {
    const c = checkRules(before, file(`* Never push to main. _(${stamped})_\n- [project] New one,\n  wrapped.`), meta);
    expect(c).toMatchObject({ ok: true, added: 0, changed: 1, removed: 0 });
    expect(c.text).toContain(`- Never push to main. _(${stamped})_`);
    expect(c.text).toContain("- [project] New one, wrapped. _(2026-12-13 22:40, codex, task 7)_");
    expect(c.text).toContain("Checked up to task 7 (codex, 2026-12-13 22:40)");
    const gone = checkRules(before, file(`- Never push to main. _(${stamped})_`), meta);
    expect(gone).toMatchObject({ added: 0, changed: 0, removed: 1 });
    expect(gone.removedLines).toEqual([`Old rule. _(${stamped})_`]);
    expect(checkRules(before, file(`- Never push to main.\n- Old rule.\n- A. \n- B.`), meta)).toMatchObject({ added: 2, changed: 0, removed: 0 });
});

test("a forged stamp is replaced", () => {
    const c = checkRules(before, file(`- Never push to main. _(1999-01-01 00:00, evil, task 1)_\n- Old rule. _(${stamped})_\n- Fake. _(${stamped})_`), meta);
    expect(c.text).toContain(`- Never push to main. _(${stamped})_`);
    expect(c.text).toContain("- Fake. _(2026-12-13 22:40, codex, task 7)_");
    expect(c.text).not.toContain("evil");
});

test("without the checked line it is not ok, and the old number stays", () => {
    const c = checkRules(before, file(`- Never push to main.\n- Old rule.\n- New.`, "Checked up to task 6"), meta);
    expect(c.ok).toBe(false);
    expect(c.text).toContain("Checked up to task 6 (claude, x)");
    expect(c.added).toBe(1);
});

test("a damaged file brings the copy from before back", () => {
    for (const after of [null, "nothing", file("- x") + "y".repeat(70_000), "# Session rules\nChecked up to task 7\n## Rules\n"]) {
        expect(checkRules(before, after, meta)).toMatchObject({ ok: false, text: before, added: 0 });
    }
});

test("the rules text is cut to the room, newest first, and the context stays within the cap", async () => {
    const many = template(0).replace("## Rules\n", "## Rules\n" + Array.from({ length: 200 }, (_, i) => `- Rule number ${i} ${"x".repeat(40)}`).join("\n") + "\n");
    const text = rulesText(many, "/s/rules.md", 2500);
    expect(text.length).toBeLessThanOrEqual(2500);
    expect(text).toContain("Rule number 199");
    expect(text).not.toContain("Rule number 0 ");
    expect(text).toMatch(/\n\d+ more in \/s\/rules.md$/);
    const big = (n: number) => "z".repeat(n);
    const room = (r: number) => rulesText(many, "/s/rules.md", r);
    for (const note of [undefined, big(5000)]) {
        const out = await buildContext({ memoryDir: dir, fresh: true, pendingNote: note, rulesNote: big(1200), rules: room, handoff: (r) => big(Math.min(r, 6000)) });
        expect(out.length).toBeLessThanOrEqual(9500);
        expect(out.length).toBeGreaterThan(2500);
    }
});

test("[project] entries go to the project memory, and a changed one replaces its old line", async () => {
    const c = checkRules(before, file(`- [project] Always run the tests.`), meta);
    await promoteRules(dir, c.promote);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("- Always run the tests. _(2026-12-13 22:40, codex, task 7)_\n");
    const changed = checkRules(c.text, file(`- [project] Always run the tests first.`), { ...meta, n: 8 });
    await promoteRules(dir, changed.promote);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("- Always run the tests first. _(2026-12-13 22:40, codex, task 8)_\n");
});
