// Snapshots a project folder into a separate bare git repo, so file changes by any agent can be undone.
// The project's own .git is never touched: every command runs with our own GIT_DIR and index.
import { rm, mkdir, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FileChange } from "commons/types";

export type { FileChange };
export type Repo = { dir: string; workTree: string; index: string; ref: string };

const IDENTITY = "AgenticRouter";
const EMAIL = "local@agenticrouter";
const EXCLUDE = ["node_modules", ".env*", ".git", "dist", "build", ".next", ".venv", ".AgenticRouter"];

async function git(repo: Repo, args: string[], literal = true): Promise<string> {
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
    if (args[0] === "init") delete env.GIT_WORK_TREE; // git refuses a work tree on a bare init
    // cwd: git resolves paths against it, not against the backend process dir
    const proc = Bun.spawn(["git", ...args], { env, cwd: repo.workTree, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out;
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
    await Bun.write(join(dir, "info/exclude"), EXCLUDE.join("\n") + "\n");
    await Bun.write(join(dir, "info/attributes"), "* -text -filter -ident -working-tree-encoding\n");
    // Callers hold the session lock, so a leftover lock is from a crash, not a live git.
    await rm(repo.index + ".lock", { force: true });
    return repo;
}

// Excluded on `add` as pathspecs too: a project .gitignore can re-include things (!.env.local) that info/exclude hides.
const ALWAYS_EXCLUDED = EXCLUDE.flatMap((n) => [`:(exclude,glob)**/${n}`, `:(exclude,glob)**/${n}/**`]);

export async function snapshot(repo: Repo): Promise<string> {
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
    const tree = (await git(repo, ["write-tree"])).trim();
    const parent = (await git(repo, ["for-each-ref", "--format=%(objectname)", repo.ref])).trim();
    const commit = (await git(repo, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "snapshot"])).trim();
    await git(repo, ["update-ref", repo.ref, commit]);
    return commit;
}

export async function diff(repo: Repo, from: string, to: string): Promise<FileChange[]> {
    const out = await git(repo, ["diff", "--numstat", "--no-renames", "--ignore-submodules=all", "-z", from, to]);
    // -z numstat is "added\tremoved\tpath\0"; binary files report "-", counted as 0.
    return out.split("\0").filter(Boolean).map((rec) => {
        const [a, r, ...rest] = rec.split("\t");
        return { path: rest.join("\t"), added: Number(a) || 0, removed: Number(r) || 0 };
    });
}

const stat = (p: string) => lstat(p).catch(() => null);

// True if p holds nothing but (nested) empty folders, so removing it loses no file.
async function onlyEmptyDirs(p: string): Promise<boolean> {
    for (const e of await readdir(p, { withFileTypes: true })) {
        if (!e.isDirectory() || !(await onlyEmptyDirs(join(p, e.name)))) return false;
    }
    return true;
}

// Returns the paths left alone because something we didn't record is in the way.
export async function restore(repo: Repo, items: { path: string; from: string }[]): Promise<string[]> {
    // Classify first, so the order of items doesn't matter. Only a blob (file or symlink) counts as present;
    // a folder in the old snapshot means the file wasn't there.
    const present: { path: string; from: string }[] = [];
    const gone: string[] = [];
    for (const item of items) {
        const entry = await git(repo, ["ls-tree", "-z", item.from, "--", item.path]); // "<mode> <type> <sha>\t<path>"
        if (entry.split(" ")[1] === "blob") present.push(item);
        else gone.push(item.path);
    }
    // Removals first, deepest first, so a file turning into a folder (or back) never collides with its replacement.
    for (const path of gone.sort((a, b) => b.length - a.length)) {
        if ((await parents(repo.workTree, path)) !== "ok") continue; // already gone, or outside the project via a symlink
        const full = join(repo.workTree, path);
        const st = await stat(full);
        if (!st) continue;
        // A folder now stands there; clear it only if it holds nothing but empty folders.
        if (!st.isDirectory()) await rm(full, { force: true });
        else if (await onlyEmptyDirs(full)) await rm(full, { recursive: true });
    }
    const left: string[] = [];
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

export async function dropSession(dir: string, sessionId: string): Promise<void> {
    const repo: Repo = { dir, workTree: dir, index: join(dir, `index-${sessionId}`), ref: `refs/sessions/${sessionId}` };
    if (await Bun.file(join(dir, "HEAD")).exists()) await git(repo, ["update-ref", "-d", repo.ref]);
    await rm(repo.index, { force: true });
}
