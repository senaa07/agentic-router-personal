import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddMessageSchema, continuable, isConfirmed, parseSlash, readOnlyCommand, resolveCommand, type Task } from "commons/types";
import { createPolicy } from "../src/adapters/policy";
import { gitRunsPrograms, isGitRead } from "../src/adapters/gitRead";
import { claudeAdapter, commandInfo } from "../src/adapters/claude";

const claude = { id: "claude", map: claudeAdapter.commands, live: [{ name: "deploy" }, { name: "simplify" }, { name: "context", aliases: ["ctx"] }] };
const codex = { id: "codex", map: {}, live: [{ name: "skill-a" }] };

test("resolveCommand: command, mode, prompt, refused, unknown", () => {
    expect(resolveCommand(claude, "code-review", "auth")).toMatchObject({ route: "command", send: "/code-review auth" });
    expect(resolveCommand(claude, "compact", "")).toMatchObject({ route: "command", send: "/compact" });
    expect(resolveCommand(claude, "plan", "add median")).toMatchObject({ route: "mode", send: "add median" }); // the task as typed
    expect(resolveCommand(claude, "deploy", "now")).toMatchObject({ route: "command", send: "/deploy now" }); // the live list
    expect(resolveCommand(claude, "security-review", "")).toMatchObject({ route: "prompt" }); // not listed: the central text
    expect(resolveCommand({ ...claude, live: [{ name: "security-review" }] }, "security-review", "")).toMatchObject({ route: "command" }); // listed: the provider's own
    expect(resolveCommand(codex, "code-review", "")).toMatchObject({ route: "prompt" });
    expect(resolveCommand(codex, "code-review", "")!.send).toContain("git");
    expect(resolveCommand(codex, "plan", "x")!.send).toContain("Task: x");
    expect(resolveCommand(codex, "skill-a", "x")).toMatchObject({ route: "command" });
    for (const n of ["clear", "model", "mcp", "__internal", "workflow-launch-exec"]) expect(resolveCommand(claude, n, "")).toMatchObject({ route: "refused" });
    expect(resolveCommand(claude, "nope", "x")).toBeNull();
    // names in lower case, aliases, prototype names, and text that can't be taken for a command
    expect(resolveCommand(claude, "Code-Review", "")).toMatchObject({ route: "command", name: "code-review" });
    expect(resolveCommand(claude, "CTX", "")).toMatchObject({ route: "command", name: "context", send: "/context" });
    expect(resolveCommand(claude, "simplify", "")).toMatchObject({ route: "command" });
    for (const n of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(resolveCommand(claude, n, "")).toSatisfy((r: any) => r === null || r.route === "refused");
    for (const n of ["settings", "new", "allowed-tools", "Settings"]) expect(resolveCommand(claude, n, "")).toMatchObject({ route: "refused" });
    expect(resolveCommand({ ...claude, live: [{ name: "config", aliases: ["prefs"] }] }, "prefs", "")).toMatchObject({ route: "refused" }); // an alias of a refused command
    expect(resolveCommand(claude, "plan", "/etc/hosts is odd")!.send.startsWith("/")).toBe(false);
    // known on another provider: its description and the user's text
    expect(resolveCommand({ ...codex, others: [{ name: "deploy", description: "Ship it" }] }, "deploy", "now")).toMatchObject({ route: "prompt", send: "Ship it\n\nnow" });
});

test("parseSlash and which commands never edit", () => {
    expect(parseSlash("/deploy a\nb")).toEqual({ name: "deploy", arg: "a\nb" });
    expect(parseSlash("hello /x")).toBeNull();
    expect(readOnlyCommand("plan", "")).toBe(true);
    expect(readOnlyCommand("code-review", "auth")).toBe(true);
    expect(readOnlyCommand("code-review", "--fix")).toBe(false);
    expect(readOnlyCommand("code-review", "a --comment")).toBe(false);
    expect(readOnlyCommand("deploy", "")).toBe(false);
});

test("confirmed only with the provider's own signal", () => {
    expect(isConfirmed("claude", "code-review", "command", "UserPromptExpansion")).toBe(true);
    expect(isConfirmed("claude", "code-review", "command")).toBe(false);
    expect(isConfirmed("claude", "code-review", "command", "compact_boundary")).toBe(false);
    expect(isConfirmed("claude", "compact", "command", "compact_boundary")).toBe(true);
    expect(isConfirmed("claude", "plan", "mode", "permissionMode plan")).toBe(true);
    expect(isConfirmed("codex", "plan", "mode", "permissionMode plan")).toBe(false);
    expect(isConfirmed("codex", "code-review", "command", "exitedReviewMode")).toBe(true);
    expect(isConfirmed("claude", "init", "prompt")).toBeUndefined(); // a prompt has nothing to confirm
    expect(isConfirmed("codex", "plan", "prompt", "prompt")).toBeUndefined();
});

test("tasks and messages from before still work", () => {
    expect(AddMessageSchema.safeParse({ sessionId: "a".repeat(24), message: "/plan x", command: "plan" }).success).toBe(true);
    expect(AddMessageSchema.safeParse({ sessionId: "a".repeat(24), message: "/x", command: "code-review" }).success).toBe(true);
    // an old interrupted plan has no record; it is continuable and resolves again
    const old = { n: 1, agent: "claude", prompt: "/plan x", messageId: "m", command: "plan", status: "interrupted", todos: [], startedAt: "" } as Task;
    expect(continuable([old])?.n).toBe(1);
    expect(resolveCommand(claude, old.command!, "x")).toMatchObject({ route: "mode" });
});

// a real folder: isGitRead looks at real paths
let ROOT = "";
beforeAll(async () => {
    ROOT = await realpath(await mkdtemp(join(tmpdir(), "gitread-")));
    await mkdir(join(ROOT, "sub"));
    await symlink("/etc", join(ROOT, "link"));
});
afterAll(() => rm(ROOT, { recursive: true, force: true }));

test("isGitRead allows plain git reads", async () => {
    for (const c of ["git diff", "git diff HEAD~1 -- src/a.ts", "git status --short", "git log --oneline -n5 main..HEAD", "git show abc123", "git merge-base main HEAD", "git rev-parse HEAD", "git ls-files",
        `cd ${ROOT} && git diff 2>/dev/null`, "cd . && git status", "git diff 2>/dev/null; git status 2>/dev/null",
        "(git diff @{upstream}...HEAD 2>/dev/null; git diff HEAD)", "git diff HEAD || true", "(git diff --stat --cached; git log --format=%H%an -n3)", "git diff -U3 --unified=5 sub"])
        expect([c, await isGitRead(c, ROOT)]).toEqual([c, true]);
});

test("isGitRead refuses everything else", async () => {
    for (const c of ["git diff $(id)", "git diff `id`", "git diff | sh", "git diff\nrm -rf x", "git diff || id", "git diff & id", "git diff > x", "git diff <(id)", "git diff $HOME",
        "git diff --output=x", "git diff --output x", "git diff --out=x", "git diff --ex", "git log --ext-diff", "git show --textconv HEAD", "git diff --no-index a b", "git diff -c", "git diff -cp", "git -c core.pager=sh diff", "git --git-dir=/x diff", "git diff -O/x",
        "git log --show-signature", "git log --format=%GG", "git log --pretty=format:%(trailers)", "git show --ext-d", "git diff --stat=1",
        "git push", "git checkout x", "git config x y", "git diff 'a b'", 'git diff "x"', "git diff ../../etc/passwd", "git diff /etc/passwd", "git diff ~/x", "git diff link/passwd", "git diff -- link", "git  diff", "git diff;", "git\tdiff", "git diff ; ", "ls", "rm -rf x", "",
        "cd /etc && git diff", "cd .. && git diff", "cd sub && git diff", "cd link && git diff", "cd -", "cd", "cd a b", "git diff 2>/dev/null HEAD", "git diff 2>&1", "git diff;;git status",
        "((git diff))", "(git diff", "git diff)", "git diff @{upstream", "git diff @{u}{x}", "git constructor", "git __proto__", "git diff || true || true"])
        expect([c, await isGitRead(c, ROOT)]).toEqual([c, false]);
});

test("git settings that start programs make a review ask", async () => {
    const repo = await mkdtemp(join(tmpdir(), "gitcfg-"));
    const git = (...a: string[]) => Bun.$`git -C ${repo} ${a}`.quiet();
    await git("init", "-q");
    expect(await gitRunsPrograms(repo)).toBe(false);
    for (const [k, v] of [["core.fsmonitor", "x"], ["diff.external", "x"], ["diff.a.textconv", "x"], ["filter.l.clean", "x"], ["alias.d", "diff"], ["pager.diff", "x"], ["gpg.program", "x"], ["include.path", "x"], ["core.hooksPath", "x"]]) {
        await git("config", k!, v!);
        expect([k, await gitRunsPrograms(repo)]).toEqual([k, true]);
        await git("config", "--unset-all", k!);
    }
    expect(await gitRunsPrograms(repo)).toBe(false);
    await Bun.write(join(repo, ".gitmodules"), "");
    expect(await gitRunsPrograms(repo)).toBe(true);
    await rm(repo, { recursive: true, force: true });
});

test("plan mode reads and writes the plan folder's .md files, nothing else in it", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "planhome-")));
    const plans = join(home, "plans");
    await mkdir(join(plans, "deep"), { recursive: true });
    await symlink("/etc/hosts", join(plans, "link.md"));
    const check = createPolicy({ root: ROOT, readOnlyRoots: [], writableRoots: [], mode: "plan", trustedServers: new Set(), planDir: plans, ask: async () => false });
    const edit = (path: string) => check({ name: "Write", kind: "edit", paths: [path] }, new AbortController().signal);
    expect((await edit(join(plans, "calm-fox.md"))).decision).toBe("allow");
    for (const p of [join(plans, "link.md"), join(plans, "deep", "x.md"), join(plans, "x.txt"), join(home, "other.md"), join(plans, "..", "settings.md")]) expect([p, (await edit(p)).decision]).toEqual([p, "deny"]);
    await rm(home, { recursive: true, force: true });
});

test("Claude's own commands keep their mark, hint and aliases; skills stay plain", () => {
    expect(commandInfo({ name: "context", description: "d", argumentHint: "", aliases: [], builtin: true })).toEqual({ name: "context", description: "d", builtin: true });
    expect(commandInfo({ name: "usage", description: "d", argumentHint: "<x>", aliases: ["cost"], builtin: true })).toEqual({ name: "usage", description: "d", builtin: true, argumentHint: "<x>", aliases: ["cost"] });
    expect(commandInfo({ name: "my-skill", description: "d", argumentHint: "" })).toEqual({ name: "my-skill", description: "d" }); // a skill: the picker shows it
});
