import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRules, ensureRules, logCheck, promoteRules, rulesFile, rulesStatus, rulesText, template } from "../src/services/memory/rules";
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
    expect(c.log).toEqual([`was: Old rule. _(${stamped})_`]); // a change logs what it replaced
    expect(c.text).toContain(`- Never push to main. _(${stamped})_`);
    expect(c.text).toContain("- [project] New one, wrapped. _(2026-12-13 22:40, codex, task 7)_");
    expect(c.text).toContain("Checked up to task 7 (codex, 2026-12-13 22:40)");
    const gone = checkRules(before, file(`- Never push to main. _(${stamped})_`), meta);
    expect(gone).toMatchObject({ added: 0, changed: 0, removed: 1 });
    expect(gone.log).toEqual([`removed: Old rule. _(${stamped})_`]);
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

test("[project] entries pair only with each other, long ones are not promoted, a removed one leaves the memory", async () => {
    const start = `# Session rules\nChecked up to task 6\n\n## Rules\n- Plain.\n- [project] Old one. _(${stamped})_\n\n## Preferences\n\n## Explanations\n`;
    const c = checkRules(start, file(`- Plain changed.\n- [project] ${"x".repeat(501)}`), meta);
    expect(c.promote).toEqual([{ section: "Rules", line: undefined, old: `[project] Old one. _(${stamped})_` }]);
    expect(c.log.some((l) => l.startsWith("not promoted"))).toBe(true);
    await Bun.write(join(dir, "rules.md"), `- Old one. _(${stamped})_\n- Other.\n`);
    await promoteRules(dir, c.promote);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("- Other.\n");
});

test("[project] entries go to the project memory, and a changed one replaces its old line", async () => {
    const c = checkRules(before, file(`- [project] Always run the tests.`), meta);
    await promoteRules(dir, c.promote);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("- Always run the tests. _(2026-12-13 22:40, codex, task 7)_\n");
    const changed = checkRules(c.text, file(`- [project] Always run the tests first.`), { ...meta, n: 8 });
    await promoteRules(dir, changed.promote);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("- Always run the tests first. _(2026-12-13 22:40, codex, task 8)_\n");
});

test("any bullet, wrapped or plain text, and unknown headings are kept as entries", () => {
    const after = `# Session rules\nChecked up to task 7\n\nLoose line above.\n\n## Rules\n+ Plus\n\u2022 Dot\n1. One\n2) Two\n  indented goes on\nplain line\n\n## Notes\n- From notes\n\n## Preferences\n\n## Explanations\n`;
    const c = checkRules(template(0), after, meta);
    expect(c.text).toContain("- Plus _(");
    expect(c.text).toContain("- Dot _(");
    expect(c.text).toContain("- One _(");
    expect(c.text).toContain("- Two indented goes on _(");
    expect(c.text).toContain("- plain line _(");
    expect(c.text).toContain("- Loose line above. _(");
    expect(c.text).toContain("- From notes _(");
    expect(c.added).toBe(7);
    expect(checkRules(before, file(`- A. _(x)_ _(y)_`), meta).text).toContain("- A. _(2026-12-13 22:40, codex, task 7)_"); // every trailing stamp comes off
});

test("a damaged file is kept aside and the app's copy comes back; edits left by a crash are stamped again", async () => {
    const session = join(dir, "s");
    await ensureRules(session, 3);
    await Bun.write(rulesFile(session), file(`- Kept. _(1999-01-01 00:00, evil, task 1)_`));
    const text = await ensureRules(session, 3); // left by a crash: the forged stamp is replaced and the app's copy compared
    expect(text).toContain("- Kept. _(");
    expect(text).not.toContain("evil");
    expect(await Bun.file(join(session, "session.rules.log.md")).text()).toContain("recovered");
    await Bun.write(rulesFile(session), "garbage");
    expect(await ensureRules(session, 3)).toBe(text);
    const kept = (await readdir(session)).filter((f) => f.startsWith("session.rules.damaged-"));
    expect(kept).toHaveLength(1); // each damaged file has its own name
    expect(await Bun.file(join(session, kept[0]!)).text()).toBe("garbage");
    expect(await Bun.file(join(session, "session.rules.log.md")).text()).toContain("file unusable");
});

test("a long entry is cut after its stamp comes off and the full text is logged; bold checked lines count", () => {
    const long = "y".repeat(1990);
    const c = checkRules(before, file(`- ${long} _(${stamped})_\n- ${"z".repeat(2500)}`, "- **Checked up to task 7**"), meta);
    expect(c.ok).toBe(true);
    expect(c.text).not.toMatch(/_\(2026-12-13 22:3/); // no stamp cut in half
    expect(c.log.filter((l) => l.startsWith("cut to"))).toEqual([`cut to 2000 characters: ${"z".repeat(2500)}`]);
    expect(c.text).toContain(`${long} _(2026-12-13 22:40, codex, task 7)_`);
});

test("the memory keeps one line per text: a stamped line replaces the agent's own and its copies", async () => {
    await Bun.write(join(dir, "rules.md"), "# rules\n- Every name starts with store_\n- Other.\n- Every name starts with store_ _(old)_\n");
    await promoteRules(dir, [{ section: "Rules", line: "[project] Every name starts with store_ _(2026-12-13 22:40, codex, task 7)_" }]);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe("# rules\n- Every name starts with store_ _(2026-12-13 22:40, codex, task 7)_\n- Other.\n");
});

test("/status shows the last check, also from a long log", async () => {
    const meta2 = { n: 3, agent: "claude", at: "2026-12-13 22:40" };
    await Bun.write(join(dir, "x"), "");
    const c = checkRules(before, file("- A.", "Checked up to task 3"), meta2);
    for (let i = 0; i < 80; i++) await logCheck(dir, { ...meta2, n: i }, "checked", { ...c, log: ["removed: " + "q".repeat(100)] });
    await logCheck(dir, meta2, "checked", c);
    await Bun.write(rulesFile(dir), c.text);
    expect(await rulesStatus(dir, [{ n: 3, status: "done" }])).toContain("(claude, 22:40, +");
});

test("a line the agent signed in the project memory itself is replaced; another date in a rule keeps rules apart", async () => {
    const own = "- Names start with `store_`. 2026-12-13 Codex\n- Names start with `store_`. (2026-12-13, claude)\n- Release on 2026-12-13\n";
    await Bun.write(join(dir, "rules.md"), own);
    await promoteRules(dir, [
        { section: "Rules", line: `[project] Names start with \`store_\`. _(${stamped})_` },
        { section: "Rules", line: `[project] Release on 2026-12-14 _(${stamped})_` },
    ]);
    expect(await Bun.file(join(dir, "rules.md")).text()).toBe(`- Names start with \`store_\`. _(${stamped})_\n- Release on 2026-12-13\n- Release on 2026-12-14 _(${stamped})_\n`);
});

test("two stamped rules that differ only in a date and a name at the end stay two rules", async () => {
    await Bun.write(join(dir, "rules.md"), `- Freeze until 2026-12-13 (codex) _(${stamped})_\n`);
    await promoteRules(dir, [{ section: "Rules", line: `[project] Freeze until 2027-01-10 (codex) _(${stamped})_` }]);
    expect((await Bun.file(join(dir, "rules.md")).text()).split("\n")).toHaveLength(3);
});
