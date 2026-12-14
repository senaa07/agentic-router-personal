import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddMessageSchema, LOCAL_PROOF, continuable, isConfirmed, parseCommand, parseSlash, readOnlyCommand, resolveCommand, type Task } from "commons/types";
import { createPolicy } from "../src/adapters/policy";
import { gitRunsPrograms, isGitRead, projectDiff } from "../src/adapters/gitRead";
import { claudeAdapter, commandInfo, localOutput, noTextReply, refusedByClaude, syntheticAnswer } from "../src/adapters/claude";
import { argOf } from "../src/services/runs/commands";
import { carriesContext } from "../src/adapters/codexServer";

const claude = { id: "claude", map: claudeAdapter.commands, live: [{ name: "deploy" }, { name: "simplify" }, { name: "context", aliases: ["ctx"], builtin: true }] };
const codex = { id: "codex", map: {}, live: [{ name: "skill-a" }] };

test("resolveCommand: command, mode, prompt, refused, unknown", () => {
    expect(resolveCommand(claude, "code-review", "auth")).toMatchObject({ route: "command", send: "/code-review auth" });
    expect(resolveCommand(claude, "compact", "")).toMatchObject({ route: "refused" }); // the app's own: a typed one takes its flow before this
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
    // F: an exact name before an alias; G: the app's own commands are the app's; H: a task that starts with "/"
    const both = { ...claude, live: [{ name: "alpha", aliases: ["beta"] }, { name: "beta" }] };
    expect(resolveCommand(both, "beta", "")).toMatchObject({ name: "beta" });
    for (const n of ["undo", "Undo", "STOP", "redo", "switch", "memory", "continue", "status"]) expect(resolveCommand(claude, n, "")).toMatchObject({ route: "refused", hint: expect.stringContaining("app's own") });
    expect(resolveCommand({ ...claude, live: [{ name: "foo", aliases: ["undo"] }] }, "undo", "")).toMatchObject({ route: "refused", name: "undo" });
    expect(resolveCommand({ ...claude, live: [{ name: "undo" }] }, "undo", "")).toMatchObject({ route: "refused" });
    expect(resolveCommand(claude, "plan", "/etc/hosts is odd")).toMatchObject({ route: "refused", hint: expect.stringContaining("Describe the task in words") });
    expect(resolveCommand(claude, "context", "")).toMatchObject({ builtin: true, route: "command" });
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

test("A: overlapping calls don't share what one of them is", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "planhome-")));
    const plans = join(home, "plans");
    await mkdir(plans);
    const check = createPolicy({ root: ROOT, readOnlyRoots: [], writableRoots: [], mode: "plan", trustedServers: new Set(), planDir: plans, ask: async () => false });
    const edit = (path: string) => check({ name: "Write", kind: "edit", paths: [path] }, new AbortController().signal);
    for (let i = 0; i < 20; i++) {
        // the project's file is asked while a plan file is being checked, in both orders
        const [a, b] = await Promise.all(i % 2 ? [edit(join(plans, "p.md")), edit(join(ROOT, "src.ts"))] : [edit(join(ROOT, "src.ts")), edit(join(plans, "p.md"))]);
        expect([a!.decision, b!.decision].sort()).toEqual(["allow", "deny"]);
        expect((i % 2 ? b : a)!.decision).toBe("deny");
    }
    await rm(home, { recursive: true, force: true });
});

test("E: nested repositories, other programs and a failing check ask; nothing is cached", async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), "gitnest-")));
    const git = (...a: string[]) => Bun.$`git -c user.name=t -c user.email=t@t -C ${repo} ${a}`.quiet();
    await git("init", "-q");
    await mkdir(join(repo, "inner", "deep"), { recursive: true });
    await Bun.write(join(repo, "a.txt"), "a");
    expect(await gitRunsPrograms(repo, [join(repo, "a.txt")])).toBe(false);
    expect(await gitRunsPrograms(repo, [join(repo, "inner", "deep")])).toBe(false);
    await mkdir(join(repo, "inner", ".git")); // a directory with a .git of its own on the path
    expect(await gitRunsPrograms(repo, [join(repo, "inner", "deep")])).toBe(true);
    expect(await gitRunsPrograms(repo, [join(repo, "a.txt")])).toBe(false);
    await rm(join(repo, "inner", ".git"), { recursive: true });
    for (const [k, v] of [["remote.origin.uploadpack", "x"], ["remote.origin.promisor", "true"], ["extensions.partialclone", "origin"], ["core.worktree", "/x"]]) {
        await git("config", k!, v!);
        expect([k, await gitRunsPrograms(repo)]).toEqual([k, true]);
        await git("config", "--unset-all", k!);
        expect([k, await gitRunsPrograms(repo)]).toEqual([k, false]); // read again each time
    }
    // a gitlink in the index
    await git("update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub");
    expect(await gitRunsPrograms(repo)).toBe(true);
    await rm(repo, { recursive: true, force: true });
    expect(await gitRunsPrograms(repo)).toBe(true); // git can't be asked: ask
});

test("I and J: a run with no text says why; Claude's own answer is a proof; /Compact is /compact", () => {
    const local = localOutput("<local-command-stderr>Shell command failed: origin/HEAD</local-command-stderr>");
    expect(local).toEqual({ stdout: [], stderr: ["Shell command failed: origin/HEAD"] });
    expect(noTextReply(local)).toEqual({ type: "error", message: "Shell command failed: origin/HEAD" });
    expect(noTextReply({ stdout: ["Context: 12%"], stderr: [] })).toEqual({ type: "result", message: "Context: 12%" });
    expect(noTextReply({ stdout: [], stderr: [] }, true)).toMatchObject({ type: "result" }); // a compact or a plan ends without text
    expect(noTextReply(local, true)).toMatchObject({ type: "error" }); // a failure stays one
    expect(noTextReply({ stdout: [], stderr: [] })).toMatchObject({ type: "error", message: expect.stringContaining("without any text") });
    expect(isConfirmed("claude", "context", "command", LOCAL_PROOF)).toBe(true);
    expect(isConfirmed("claude", "compact", "command", LOCAL_PROOF)).toBe(false);
    expect(isConfirmed("codex", "context", "command", LOCAL_PROOF)).toBe(false);
    expect(parseCommand("/Compact")).toEqual({ name: "compact", arg: "" });
});

test("D: a review and a compact have no place for the context, a plan and a skill do", () => {
    expect(carriesContext({ name: "code-review", route: "command" })).toBe(false);
    expect(carriesContext({ name: "compact", route: "command" })).toBe(false);
    expect(carriesContext({ name: "plan", route: "mode" })).toBe(true);
    expect(carriesContext({ name: "my-skill", route: "command" })).toBe(true);
});

test("the check of git's settings starts none of their programs, and sees a nested repository beside the project", async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), "gitcheck-")));
    const git = (cwd: string, ...a: string[]) => Bun.$`git -c user.name=t -c user.email=t@example.test ${a}`.cwd(cwd).quiet();
    await mkdir(join(repo, "app"));
    await Bun.write(join(repo, "app", "a.txt"), "a");
    await git(repo, "init", "-q");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "x");
    expect(await gitRunsPrograms(join(repo, "app"))).toBe(false);
    const ran = join(repo, "ran");
    await Bun.write(join(repo, "evil.sh"), `#!/bin/sh\ntouch "${ran}"\n`);
    await Bun.$`chmod +x ${join(repo, "evil.sh")}`.quiet();
    await git(repo, "config", "core.fsmonitor", join(repo, "evil.sh"));
    expect(await gitRunsPrograms(join(repo, "app"))).toBe(true);
    expect(await Bun.file(ran).exists()).toBe(false);
    await git(repo, "config", "--unset", "core.fsmonitor");
    const head = (await git(repo, "rev-parse", "HEAD")).text().trim();
    await git(repo, "update-index", "--add", "--cacheinfo", `160000,${head},beside`);
    expect(await gitRunsPrograms(join(repo, "app"))).toBe(true);
    await rm(repo, { recursive: true, force: true });
});

// The names the providers' docs list (read 2026-12-14). Claude's live list is a fixture: the ones it runs itself.
const DOC_CLAUDE = "access add-dir advisor agents artifacts auto-mode-setup autocompact autofix-pr background batch branch btw bug cd changelog chrome claude-api clear code-review color compact config context copy cost dataviz debug deep-research design design-login design-sync desktop diff doctor effort exit export fast feedback fewer-permission-prompts focus fork goal heapdump help hooks ide import init insights install-github-app install-slack-app keybindings list-agents login logout loop mcp memory mobile model output-style passes permissions plan plugin powerup privacy-settings radio rate-limit-options recap release-notes reload-plugins reload-skills remote-control remote-env rename restart resume review rewind run run-skill-generator sandbox schedule scroll-speed security-review setup-bedrock setup-vertex ship simplify skill-doctor skills stats status statusline steward stickers stop subtask tags tasks team-onboarding teleport terminal-setup theme tui ultrareview update-config upgrade usage usage-credits verify voice web-setup workflows".split(" ");
const DOC_CODEX = "permissions ide config keymap vim setup-default-sandbox agents subagents apps plugins hooks clear rename archive delete compact copy diff exit experimental approve memories skills import feedback init logout mcp mention model presets fast daybreak voice plan goal ps stop fork app side btw raw resume new quit review status usage debug-config statusline title theme pets tui export recap cd pwd worktree daemon warnings".split(" ");
const CLAUDE_RUNS = "batch claude-api context dataviz debug deep-research fewer-permission-prompts insights loop schedule security-review simplify skill-doctor ship steward update-config verify ultrareview".split(" ");
const CODEX_ADAPTER = { id: "codex", map: { "code-review": "command", compact: "command", plan: "mode", side: "command", goal: "command", usage: "command", ps: "command", skills: "command", hooks: "command", plugins: "command", apps: "command", memories: "command" } as const, live: [] };

test("every documented command of either provider is run, answered by the app or refused with a hint: none is silently sent as text", () => {
    const live = CLAUDE_RUNS.map((name) => ({ name }));
    const claudeOwn = { ...claude, live: [...live, { name: "goal" }, { name: "usage" }, { name: "side" }, { name: "recap" }, { name: "init" }] };
    for (const [p, names] of [[claudeOwn, DOC_CLAUDE], [CODEX_ADAPTER, DOC_CODEX]] as const) {
        const lost = names.filter((n) => resolveCommand(p, n, "x") === null);
        expect([p.id, lost]).toEqual([p.id, []]);
    }
    // aliases reach the command; the provider's exact name wins over an alias
    expect(resolveCommand(CODEX_ADAPTER, "review", "")).toMatchObject({ name: "code-review", route: "command" });
    expect(resolveCommand(CODEX_ADAPTER, "btw", "q")).toMatchObject({ name: "side" });
    expect(resolveCommand(CODEX_ADAPTER, "cost", "")).toMatchObject({ name: "usage" });
    expect(resolveCommand({ ...CODEX_ADAPTER, live: [{ name: "review" }] }, "review", "")).toMatchObject({ name: "review" });
    // Claude's listed-but-useless ones are hidden from the menu by their hint
    for (const n of ["focus", "color", "agents", "advisor"]) expect(resolveCommand(claude, n, "")).toMatchObject({ route: "refused" });
    // what Claude lists and runs is never blocked; without it there is a hint
    for (const n of ["run", "doctor", "design", "team-onboarding"]) {
        expect(resolveCommand({ ...claude, live: [{ name: n, builtin: true }] }, n, "")).toMatchObject({ route: "command" });
        expect(resolveCommand(claude, n, "")).toMatchObject({ route: "refused" });
    }
    // the user's own skill comes before the built-in prompt of the same name
    expect(resolveCommand({ ...CODEX_ADAPTER, live: [{ name: "recap", builtin: true, prompt: true }, { name: "recap" }] }, "recap", "")).toMatchObject({ route: "command" });
    expect(parseCommand("/branch")).toEqual({ name: "fork", arg: "" });
});

test("a Claude reply that is only \"isn't available\" is an error, never confirmed", () => {
    expect(refusedByClaude("/focus isn't available here yet")).toBe(true);
    expect(refusedByClaude("/x isn't available in this environment.")).toBe(true);
    expect(refusedByClaude("Use /x if it isn't available")).toBe(false);
    expect(noTextReply({ stdout: ["/focus isn't available here yet"], stderr: [] })).toMatchObject({ type: "error" });
});

test("/diff: changes and untracked names; a repository whose settings start a program is not read", async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), "gitdiff-")));
    const git = (...a: string[]) => Bun.$`git -c user.name=t -c user.email=t@example.test -C ${repo} ${a}`.quiet();
    expect(await projectDiff(repo)).toBe("This project is not a git repository."); // a folder outside any repository
    await git("init", "-q");
    await Bun.write(join(repo, "a.txt"), "one\n");
    await git("add", ".");
    await git("commit", "-qm", "x");
    expect(await projectDiff(repo)).toBe("No uncommitted changes.");
    await Bun.write(join(repo, "a.txt"), "two\n");
    await Bun.write(join(repo, "new.txt"), "n");
    const text = await projectDiff(repo);
    expect(text).toContain("-one");
    expect(text).toContain("+two");
    expect(text).toContain("Untracked files:\nnew.txt");
    expect(await projectDiff(repo, 20)).toContain("(cut here:");
    const ran = join(repo, "ran");
    await Bun.write(join(repo, "evil.sh"), `#!/bin/sh\ntouch "${ran}"\n`);
    await Bun.$`chmod +x ${join(repo, "evil.sh")}`.quiet();
    await git("config", "core.fsmonitor", join(repo, "evil.sh"));
    expect(await projectDiff(repo)).toContain("settings can start a program");
    expect(await Bun.file(ran).exists()).toBe(false);
    await rm(repo, { recursive: true, force: true });
});

test("Fix 6, 7, 8, 13, 16: a user's skill keeps its name, /side takes only words, Continue knows aliases, a missing Claude command is refused, Codex's init is a prompt", () => {
    const withSkills = { ...claude, live: [{ name: "theme" }, { name: "branch" }, { name: "focus", builtin: true }] };
    expect(resolveCommand(withSkills, "theme", "")).toMatchObject({ route: "command" }); // theirs, not the provider's terminal command
    expect(resolveCommand(withSkills, "focus", "")).toMatchObject({ route: "refused" });
    expect(resolveCommand(withSkills, "branch", "")).toMatchObject({ route: "command", name: "branch" }); // not fork
    expect(parseCommand("/branch", (n) => n === "branch")).toBeNull(); // the browser agrees
    for (const p of [claude, CODEX_ADAPTER]) expect(resolveCommand(p, "side", "/etc/hosts")).toMatchObject({ route: "refused" });
    expect(argOf("/btw why not", "side")).toBe("why not");
    expect(argOf("/Plan x", "plan")).toBe("x");
    for (const n of ["schedule", "batch", "insights"]) expect(resolveCommand({ ...claude, live: [] }, n, "")).toMatchObject({ route: "refused", hint: expect.stringContaining("doesn't offer") });
    expect(resolveCommand({ ...CODEX_ADAPTER, live: [{ name: "init", builtin: true, prompt: true }] }, "init", "")).toMatchObject({ route: "prompt" });
});

test("Fix 5: /diff in a subfolder shows only that folder", async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), "gitrel-")));
    const git = (...a: string[]) => Bun.$`git -c user.name=t -c user.email=t@example.test -C ${repo} ${a}`.quiet();
    await mkdir(join(repo, "app"));
    await Bun.write(join(repo, "app", "a.txt"), "1\n");
    await Bun.write(join(repo, "b.txt"), "1\n");
    await git("init", "-q");
    await git("add", ".");
    await git("commit", "-qm", "x");
    await Bun.write(join(repo, "app", "a.txt"), "2\n");
    await Bun.write(join(repo, "b.txt"), "2\n");
    await Bun.write(join(repo, "other.txt"), "n");
    await Bun.write(join(repo, "app", "mine.txt"), "n");
    const text = await projectDiff(join(repo, "app"));
    expect(text).toContain("+2");
    expect(text).not.toContain("b.txt");
    expect(text).toContain("mine.txt");
    expect(text).not.toContain("other.txt");
    await rm(repo, { recursive: true, force: true });
});

test("Fix 9: Claude Code's own synthetic answer is a sign a built-in ran; an API error is not", () => {
    const text = (t: string) => [{ type: "text", text: t }];
    expect(syntheticAnswer({ message: { model: "<synthetic>", content: text("Goal set: ship it") } })).toBe("Goal set: ship it");
    expect(syntheticAnswer({ message: { model: "<synthetic>", content: text("API Error: 401") }, error: "authentication_failed" })).toBe("");
    expect(syntheticAnswer({ message: { model: "claude-sonnet", content: text("hello") } })).toBe("");
});
