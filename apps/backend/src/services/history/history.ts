// Snapshots a project folder into a separate bare git repo, so file changes by any agent can be undone.
// The project's own .git is never touched: every command runs with our own GIT_DIR and index.
import { rm, mkdir, lstat, readdir, mkdtemp, access, constants } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileChange } from "commons/types";

export type { FileChange };
export type Repo = { dir: string; workTree: string; index: string; ref: string };

const IDENTITY = "AgenticRouter";
const EMAIL = "local@agenticrouter";
const EXCLUDE = ["node_modules", ".env*", ".git", "dist", "build", ".next", ".venv", ".AgenticRouter"];

async function git(repo: Repo, args: string[], literal = true): Promise<string> {
    const { out, err, code } = await run(repo, args, literal);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out;
}

export function gitEnv(repo: Repo, literal: boolean): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
    }
    Object.assign(env, {
        GIT_DIR: repo.dir,
        GIT_WORK_TREE: repo.workTree,
        GIT_INDEX_FILE: repo.index,
        GIT_LITERAL_PATHSPECS: "1", // file names like app/[id]/page.tsx are not globs
        LC_ALL: "C", // snapshot() matches git's English error text
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: IDENTITY,
        GIT_AUTHOR_EMAIL: EMAIL,
        GIT_COMMITTER_NAME: IDENTITY,
        GIT_COMMITTER_EMAIL: EMAIL,
    });
    if (!literal) delete env.GIT_LITERAL_PATHSPECS; // only for pathspecs with magic like :(exclude)
    return env;
}

// Like git(), but returns the exit code instead of throwing, and can feed stdin
export async function run(repo: Repo, args: string[], literal = true, input?: string) {
    const env = gitEnv(repo, literal);
    if (args[0] === "init") delete env.GIT_WORK_TREE; // git refuses a work tree on a bare init
    // cwd: git resolves paths against it, not against the backend process dir
    const proc = Bun.spawn(["git", ...args], { env, cwd: repo.workTree, stdout: "pipe", stderr: "pipe", stdin: input === undefined ? "ignore" : new TextEncoder().encode(input) });
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    return { out, err, code };
}

// Two sessions of a new project would both run `git init` on one folder; one fails. So opens of a folder queue up.
// ponytail: in-memory, so it only works with a single backend process
const opening = new Map<string, Promise<unknown>>();

export function openRepo(dir: string, workTree: string, sessionId: string): Promise<Repo> {
    const turn = (opening.get(dir) ?? Promise.resolve()).then(() => openRepoNow(dir, workTree, sessionId));
    // A failed open must not block later ones
    const settled = turn.then(() => {}, () => {});
    opening.set(dir, settled);
    settled.then(() => opening.get(dir) === settled && opening.delete(dir));
    return turn;
}

async function openRepoNow(dir: string, workTree: string, sessionId: string): Promise<Repo> {
    if (!Bun.which("git")) throw new Error("Git isn't installed. AgenticRouter needs it for checkpoints.");
    const repo: Repo = { dir, workTree, index: join(dir, `index-${sessionId}`), ref: `refs/sessions/${sessionId}` };
    if (!(await Bun.file(join(dir, "HEAD")).exists())) {
        await mkdir(dir, { recursive: true });
        await git(repo, ["init", "--bare", "-q", dir]);
    }
    await mkdir(join(dir, "info"), { recursive: true });
    // Written only when different: another session's run may be reading them right now
    for (const [name, text] of [["exclude", EXCLUDE.join("\n") + "\n"], ["attributes", "* -text -filter -ident -working-tree-encoding\n"]] as const) {
        const file = join(dir, "info", name);
        if ((await Bun.file(file).text().catch(() => null)) !== text) await Bun.write(file, text);
    }
    // Callers hold the session lock, so a leftover lock is from a crash, not a live git.
    await rm(repo.index + ".lock", { force: true });
    return repo;
}

// Excluded on `add` as pathspecs too: a project .gitignore can re-include things (!.env.local) that info/exclude hides.
// The app writes its own entries into the project's Cursor file, also between a step and its undo, so that one file is
// left out of every snapshot, list and undo (also of the ones made when it was still recorded).
export const CURSOR_FILE = ".cursor/mcp.json";
const ALWAYS_EXCLUDED = [`:(exclude,literal)${CURSOR_FILE}`, ...EXCLUDE.flatMap((n) => [`:(exclude,glob)**/${n}`, `:(exclude,glob)**/${n}/**`])];

// extra: paths to save even though a .gitignore hides them (an undo is about to overwrite them). The built-in excludes still apply.
export async function snapshot(repo: Repo, extra: string[] = []): Promise<string> {
    const skipped: string[] = [];
    for (;;) {
        try {
            await git(repo, ["add", "-A", "--", ".", ...ALWAYS_EXCLUDED, ...skipped.map((d) => `:(exclude,literal)${d}`)], false);
            break;
        } catch (e) {
            // A nested repo with no commits can't be indexed at all, so skip that folder.
            // ponytail: names with control characters (newline, carriage return) are C-quoted by git, so they aren't matched and still throw.
            const dir = /error: '(.+)\/' does not have a commit checked out/.exec(String(e))?.[1];
            if (!dir || skipped.includes(dir)) throw e;
            skipped.push(dir);
        }
    }
    const files: string[] = [];
    for (const path of await checkable(repo, extra)) {
        if ((await stat(join(repo.workTree, path)))?.isDirectory() === false) files.push(path); // only what exists, as a file or symlink
    }
    for (const file of files) {
        try {
            await git(repo, ["add", "-f", "--", file, ...ALWAYS_EXCLUDED], false);
        } catch (e) {
            // ponytail: a path inside a nested repo can't be added; it stays out of the snapshot
            if (!/does not have a commit checked out/.test(String(e))) throw e;
        }
    }
    return commit(repo, (await git(repo, ["write-tree"])).trim());
}

// A file (or symlink) in a snapshot; null if the snapshot has none at that path
export type Entry = { mode: string; sha: string } | null;
export async function entryAt(repo: Repo, commit: string, path: string): Promise<Entry> {
    const [mode, type, sha] = (await git(repo, ["ls-tree", "-z", commit, "--", path])).split(/[ \t\0]/);
    return type === "blob" ? { mode: mode!, sha: sha! } : null;
}
export const sameEntry = (a: Entry, b: Entry) => a?.sha === b?.sha && a?.mode === b?.mode;

// A commit like `base` with these paths replaced, built in its own index. It goes on the session's chain, so gc keeps it.
export async function compose(repo: Repo, base: string, sets: { path: string; entry: Entry }[]): Promise<string> {
    const own = { ...repo, index: `${repo.index}-compose` };
    try {
        await git(own, ["read-tree", base]);
        // Removals first: a file may take the place of a folder, or the other way round
        for (const { path, entry } of sets) if (!entry) await git(own, ["update-index", "--force-remove", "--", path]);
        for (const { path, entry } of sets) if (entry) await git(own, ["update-index", "--add", "--replace", "--cacheinfo", `${entry.mode},${entry.sha},${path}`]);
        return await commit(own, (await git(own, ["write-tree"])).trim());
    } finally {
        await rm(own.index, { force: true });
        await rm(own.index + ".lock", { force: true });
    }
}

async function commit(repo: Repo, tree: string): Promise<string> {
    const parent = (await git(repo, ["for-each-ref", "--format=%(objectname)", repo.ref])).trim();
    const id = (await git(repo, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "snapshot"])).trim();
    await git(repo, ["update-ref", repo.ref, id]);
    return id;
}

export async function diff(repo: Repo, from: string, to: string): Promise<FileChange[]> {
    const out = await git(repo, ["diff", "--numstat", "--no-renames", "--ignore-submodules=all", "-z", from, to]);
    // -z numstat is "added\tremoved\tpath\0"; binary files report "-", counted as 0.
    return out.split("\0").filter(Boolean).map((rec) => {
        const [a, r, ...rest] = rec.split("\t");
        return { path: rest.join("\t"), added: Number(a) || 0, removed: Number(r) || 0 };
    }).filter((f) => f.path !== CURSOR_FILE);
}

const stat = (p: string) => lstat(p).catch(() => null);

// True if p holds nothing but (nested) empty folders, so removing it loses no file.
async function onlyEmptyDirs(p: string): Promise<boolean> {
    for (const e of await readdir(p, { withFileTypes: true })) {
        if (!e.isDirectory() || !(await onlyEmptyDirs(join(p, e.name)))) return false;
    }
    return true;
}

const isIgnoreFile = (p: string) => p === ".gitignore" || p.endsWith("/.gitignore");

// Splits items by whether the file exists in the old snapshot. Only a blob (file or symlink) counts as present;
// a folder in the old snapshot means the file wasn't there.
async function classify(repo: Repo, items: { path: string; from: string }[]) {
    const present: { path: string; from: string }[] = [];
    const gone: string[] = [];
    for (const item of items) {
        const entry = await git(repo, ["ls-tree", "-z", item.from, "--", item.path]); // "<mode> <type> <sha>\t<path>"
        if (entry.split(" ")[1] === "blob") present.push(item);
        else gone.push(item.path);
    }
    return { present, gone };
}

// Which of paths a .gitignore hides. `after` = .gitignore files about to be restored: they're checked in a scratch
// tree holding the .gitignore files each path would see, so nothing is written to the project.
async function ignoredPaths(repo: Repo, paths: string[], after: { path: string; from: string }[] = []): Promise<Set<string>> {
    if (!paths.length) return new Set();
    let tree = repo;
    let scratch = "";
    try {
        if (after.length) {
            scratch = await mkdtemp(join(tmpdir(), "ignore-"));
            tree = { ...repo, workTree: scratch };
            const files = new Set(paths.flatMap((p) => p.split("/").slice(0, -1).map((_, i, d) => [...d.slice(0, i + 1), ".gitignore"].join("/")).concat(".gitignore")));
            for (const file of files) {
                const restored = after.find((a) => a.path === file);
                const content = restored
                    ? (await classify(repo, [restored])).present.length ? await git(repo, ["show", `${restored.from}:${file}`]) : null
                    : await Bun.file(join(repo.workTree, file)).text().catch(() => null);
                if (content !== null) await Bun.write(join(scratch, file), content);
            }
        }
        // 0 = some are ignored, 1 = none; --no-index: also judge files that are in the index
        const { out, err, code } = await run(tree, ["check-ignore", "--no-index", "-z", "--stdin"], false, paths.join("\0") + "\0");
        if (code > 1) throw new Error(`git check-ignore failed: ${err.trim()}`);
        return new Set(out.split("\0").filter(Boolean));
    } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
    }
}

// Not the paths behind a symlink or a nested repo: git refuses them, and restore skips them anyway
async function checkable(repo: Repo, paths: string[]): Promise<string[]> {
    const ok: string[] = [];
    for (const path of paths) if ((await parents(repo.workTree, path)) !== "bad") ok.push(path);
    return ok;
}

// Paths undo would delete, but a .gitignore (as restored) hides: restore leaves them alone, so a preview must not list them
export async function ignoredRemovals(repo: Repo, items: { path: string; from: string }[]): Promise<Set<string>> {
    const { gone } = await classify(repo, items.filter((i) => !isIgnoreFile(i.path)));
    return ignoredPaths(repo, await checkable(repo, gone), items.filter((i) => isIgnoreFile(i.path)));
}

// Returns the paths left alone because something we didn't record is in the way, or a .gitignore hides it.
export async function restore(repo: Repo, all: { path: string; from: string }[]): Promise<string[]> {
    const items = all.filter((i) => i.path !== CURSOR_FILE);
    // .gitignore files first, so the ignore check below sees the rules as they were
    const ignoreItems = items.filter((i) => isIgnoreFile(i.path));
    // A recorded file that now stands where such a file's folder must be would block it: clear it first
    const recorded = new Set(items.map((i) => i.path));
    for (const { path } of (await classify(repo, ignoreItems)).present) {
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
            const parent = parts.slice(0, i).join("/");
            const st = await stat(join(repo.workTree, parent));
            if (!st) break;
            // Like parents(): a folder that is its own repo is not ours to touch
            if (st.isDirectory() && (await stat(join(repo.workTree, parent, ".git")))) break;
            if (st.isDirectory()) continue;
            if (recorded.has(parent)) await rm(join(repo.workTree, parent), { force: true });
            break;
        }
    }
    const left = await apply(repo, ignoreItems, false);
    return [...left, ...(await apply(repo, items.filter((i) => !isIgnoreFile(i.path)), true))];
}

async function apply(repo: Repo, items: { path: string; from: string }[], skipIgnored: boolean): Promise<string[]> {
    // Classify first, so the order of items doesn't matter.
    const { present, gone } = await classify(repo, items);
    const left: string[] = [];
    // A file the agent never touched can look "added" when it was ignored before a step and isn't anymore
    const ignored = new Set<string>();
    if (skipIgnored) {
        for (const path of await ignoredPaths(repo, await checkable(repo, gone))) ignored.add(path);
    }
    // Removals first, deepest first, so a file turning into a folder (or back) never collides with its replacement.
    for (const path of gone.sort((a, b) => b.length - a.length)) {
        if (ignored.has(path)) {
            if (await stat(join(repo.workTree, path))) left.push(path);
            continue;
        }
        if ((await parents(repo.workTree, path)) !== "ok") continue; // already gone, or outside the project via a symlink
        const full = join(repo.workTree, path);
        const st = await stat(full);
        if (!st) continue;
        // A folder now stands there; clear it only if it holds nothing but empty folders.
        if (!st.isDirectory()) await rm(full, { force: true });
        else if (await onlyEmptyDirs(full)) await rm(full, { recursive: true });
    }
    for (const { path, from } of present) {
        if (await blocked(repo.workTree, path)) left.push(path);
        else await git(repo, ["restore", `--source=${from}`, "--worktree", "--", path]);
    }
    return left;
}

// Walks the parents of path: "bad" if one is a file, a symlink or its own git repo, "missing" if one doesn't exist.
async function parents(root: string, path: string): Promise<"ok" | "missing" | "bad"> {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
        const dir = join(root, ...parts.slice(0, i));
        const st = await stat(dir);
        if (!st) return "missing";
        // A folder that became its own repo (below the project root) isn't ours to write in
        if (!st.isDirectory() || (await stat(join(dir, ".git")))) return "bad";
    }
    return "ok";
}

// A file or symlink in the way of a parent, or a folder with real content at the path itself.
async function blocked(root: string, path: string): Promise<boolean> {
    const state = await parents(root, path);
    if (state !== "ok") return state === "bad";
    const full = join(root, path);
    const st = await stat(full);
    if (!st?.isDirectory()) return false;
    if (!(await onlyEmptyDirs(full))) return true;
    await rm(full, { recursive: true });
    return false;
}

// What /code-review sends: the diff text and the changed files. A diff past this many characters is dropped, only the list stays.
export const DIFF_LIMIT = 100_000;
// Any path part starting with .env: secrets stay out of a prompt. Case-insensitive, at any depth.
const isEnvPath = (p: string) => p.split("/").some((part) => /^\.env/i.test(part));
const ENV_EXCLUDE = [":(exclude,icase,glob)**/.env*", ":(exclude,icase,glob)**/.env*/**"];

// Runs a command and reads at most `cap`+1 characters of its output, then kills it, so a huge diff can't fill memory.
// A failure (an exit code not in `ok`) throws git's own message, unless we cut the output ourselves; ok null = any code.
async function capped(cmd: string[], cwd: string, env: Record<string, string>, cap: number, ok: number[] | null = [0]) {
    const proc = Bun.spawn(cmd, { env, cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const err = new Response(proc.stderr).text();
    const decoder = new TextDecoder();
    let out = "";
    let cut = false;
    for await (const chunk of proc.stdout) {
        out += decoder.decode(chunk, { stream: true });
        if (out.length > cap) {
            cut = true;
            proc.kill();
            break;
        }
    }
    await proc.exited;
    const code = proc.exitCode;
    if (!cut && ok && !ok.includes(code ?? -1)) throw new Error(`git ${cmd.find((a) => !a.startsWith("-") && a !== "git" && a !== "core.fsmonitor=false")} failed: ${(await err).trim().slice(0, 300) || `exit ${code}`}`);
    return { out, cut, code, err: await err };
}

// The project's uncommitted changes (staged, unstaged and new files) for a review; null if it isn't a git repo or has no commit.
// Read-only: explicit argument arrays, no shell, no optional index refresh, and none of the repo's external diff, textconv or filter programs.
// leftOut: staged renames of an .env* file (the new name isn't shown). unreadable: untracked files that can't be opened.
export async function workingDiff(path: string): Promise<{ diff: string; files: string[]; leftOut: string[]; unreadable: string[] } | null> {
    if (!Bun.which("git")) return null;
    const env: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
    // Entries of our own environment come first, so the filter list below sees them too
    const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
    for (let i = 0; i < count; i++) {
        for (const k of [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]) if (process.env[k] !== undefined) env[k] = process.env[k]!;
    }
    env.GIT_CONFIG_COUNT = String(count);
    const cmd = (args: string[]) => ["git", "-c", "core.fsmonitor=false", ...args];
    // Exit 1 = no commit yet; "not a git repository" = no repo. Anything else (a malformed config...) is an error.
    const probe = await capped(cmd(["rev-parse", "--verify", "--quiet", "HEAD"]), path, env, 1000, null);
    if (probe.code === 1 || /not a git repository/i.test(probe.err)) return null;
    if (probe.code !== 0) throw new Error(`git rev-parse failed: ${probe.err.trim().slice(0, 300) || `exit ${probe.code}`}`);
    // Git runs filter.<name>.clean and .process programs on files it diffs. Switch every configured filter off, through GIT_CONFIG_*
    // (not -c) so an odd filter name can't break the argument. Ours come after the entries already set.
    // ponytail: with the filters off, a Git LFS file that was touched shows as changed.
    const set = (await capped(cmd(["config", "--null", "--name-only", "--get-regexp", "^filter\\."]), path, env, 1_000_000, [0, 1])).out.split("\0").filter(Boolean);
    let n = count;
    for (const name of new Set(set.map((k) => k.slice("filter.".length, k.lastIndexOf("."))))) {
        for (const [key, value] of [["clean", ""], ["process", ""], ["required", "false"]]) {
            env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
            env[`GIT_CONFIG_VALUE_${n}`] = value!;
            n++;
        }
    }
    env.GIT_CONFIG_COUNT = String(n);
    const git = (args: string[], cap: number, ok = [0]) => capped(cmd(args), path, env, cap, ok);
    const common = ["--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--submodule=short"];
    // Staged renames from an .env* file: git would show the new file whole. Checked over the whole repo, without a rename limit:
    // the source may lie outside the project folder, or the change may be too big for git's default limit.
    // ponytail: only staged renames are detected; an unstaged rename shows the old name as a plain deletion
    const prefix = (await git(["rev-parse", "--show-prefix"], 10_000)).out.replace(/\n$/, ""); // only the final newline: the folder name may start or end with a space
    const status = (await git(["diff", "--cached", "--name-status", "-z", "--find-renames", "-l0", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "HEAD"], 100_000_000)).out.split("\0");
    const leftOut: string[] = [];
    for (let i = 0; i < status.length; i++) {
        if (/^[RC]/.test(status[i]!)) {
            const [from, to] = [status[i + 1]!, status[i + 2]!];
            if (isEnvPath(from) && !isEnvPath(to) && to.startsWith(prefix)) leftOut.push(to.slice(prefix.length));
            i += 2;
        } else i += 1;
    }
    const tracked = [...common, "--relative", "HEAD", "--", ".", ...ENV_EXCLUDE, ...leftOut.map((f) => `:(exclude,literal)${f}`)];
    const names = await git(["diff", "--name-only", "-z", ...tracked], 10_000_000);
    const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"], 10_000_000);
    // ponytail: a list past 10 MB of names is cut, so a project with that many changed files gets a partial list
    // a name ending in "/" is a nested repo, not a file
    const candidates = untracked.out.split("\0").filter((f) => f && !f.endsWith("/") && !isEnvPath(f));
    const added: string[] = [];
    const unreadable: string[] = [];
    for (const f of candidates) {
        // A symlink is shown as the link itself (even a dangling one), so only other files need to be readable
        const link = (await lstat(join(path, f)).catch(() => null))?.isSymbolicLink();
        (link || (await access(join(path, f), constants.R_OK).then(() => true, () => false)) ? added : unreadable).push(f);
    }
    const files = [...names.out.split("\0").filter(Boolean), ...added];
    let diff = (await git(["diff", ...tracked], DIFF_LIMIT)).out;
    for (const file of added) {
        if (diff.length > DIFF_LIMIT) break;
        // ./name: a file called "-" or "--x" can't be taken for an option; exit 1 = differs
        diff += (await git(["diff", ...common, "--no-index", "--", "/dev/null", `./${file}`], DIFF_LIMIT, [0, 1])).out;
    }
    return { diff: diff.length > DIFF_LIMIT ? diff.slice(0, DIFF_LIMIT + 1) : diff, files, leftOut, unreadable };
}

// The same for two snapshots (a project without git): this session's changes
export async function snapshotDiff(repo: Repo, from: string, to: string): Promise<{ diff: string; files: string[] }> {
    const files = (await diff(repo, from, to)).map((f) => f.path).filter((f) => !isEnvPath(f));
    const env = { ...gitEnv(repo, false), GIT_OPTIONAL_LOCKS: "0" };
    const args = ["git", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", from, to, "--", ".", `:(exclude,literal)${CURSOR_FILE}`, ...ENV_EXCLUDE];
    const { out } = await capped(args, repo.workTree, env, DIFF_LIMIT);
    return { diff: out.length > DIFF_LIMIT ? out.slice(0, DIFF_LIMIT + 1) : out, files };
}

// Forgets the snapshots before each of `cuts` (the first one a chat still needs) and packs the repository.
// git's shallow list makes a commit count as the first of its chain, so the ids in the step logs stay as they are.
export async function dropBefore(dir: string, cuts: string[], expire = "1.hour.ago"): Promise<void> {
    if (!(await Bun.file(join(dir, "HEAD")).exists())) return;
    const repo: Repo = { dir, workTree: dir, index: join(dir, "index-gc"), ref: "" };
    const found: string[] = [];
    for (const cut of cuts) if ((await run(repo, ["cat-file", "-e", `${cut}^{commit}`])).code === 0) found.push(cut);
    if (found.length) await Bun.write(join(dir, "shallow"), found.sort().join("\n") + "\n");
    // Not --prune=now: a run that started meanwhile has objects nothing points to yet
    await git(repo, ["gc", "--quiet", `--prune=${expire}`]);
}

export async function dropSession(dir: string, sessionId: string): Promise<void> {
    const repo: Repo = { dir, workTree: dir, index: join(dir, `index-${sessionId}`), ref: `refs/sessions/${sessionId}` };
    if (await Bun.file(join(dir, "HEAD")).exists()) await git(repo, ["update-ref", "-d", repo.ref]);
    await rm(repo.index, { force: true });
}
