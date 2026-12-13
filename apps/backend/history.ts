// Snapshots a project folder into a separate bare git repo, so file changes by any agent can be undone.
// The project's own .git is never touched: every command runs with our own GIT_DIR and index.
import { rm, mkdir } from "node:fs/promises";
import { join } from "node:path";

export type FileChange = { path: string; added: number; removed: number };
export type Repo = { dir: string; workTree: string; index: string; ref: string };

const IDENTITY = "AgenticRouter";
const EMAIL = "local@agenticrouter";
const EXCLUDE = ["node_modules", ".env*", ".git", "dist", "build", ".next", ".venv", ".AgenticRouter"];

async function git(repo: Repo, args: string[]): Promise<string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
    }
    Object.assign(env, {
        GIT_DIR: repo.dir,
        GIT_WORK_TREE: repo.workTree,
        GIT_INDEX_FILE: repo.index,
        GIT_LITERAL_PATHSPECS: "1", // file names like app/[id]/page.tsx are not globs
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: IDENTITY,
        GIT_AUTHOR_EMAIL: EMAIL,
        GIT_COMMITTER_NAME: IDENTITY,
        GIT_COMMITTER_EMAIL: EMAIL,
    });
    if (args[0] === "init") delete env.GIT_WORK_TREE; // git refuses a work tree on a bare init
    const proc = Bun.spawn(["git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out;
}

export async function openRepo(dir: string, workTree: string, sessionId: string): Promise<Repo> {
    if (!Bun.which("git")) throw new Error("Git isn't installed. AgenticRouter needs it for checkpoints.");
    const repo: Repo = { dir, workTree, index: join(dir, `index-${sessionId}`), ref: `refs/sessions/${sessionId}` };
    if (!(await Bun.file(join(dir, "HEAD")).exists())) {
        await mkdir(dir, { recursive: true });
        await git(repo, ["init", "--bare", "-q", dir]);
    }
    await mkdir(join(dir, "info"), { recursive: true });
    await Bun.write(join(dir, "info/exclude"), EXCLUDE.join("\n") + "\n");
    await Bun.write(join(dir, "info/attributes"), "* -text -filter -ident\n");
    // Callers hold the session lock, so a leftover lock is from a crash, not a live git.
    await rm(repo.index + ".lock", { force: true });
    return repo;
}

export async function snapshot(repo: Repo): Promise<string> {
    await git(repo, ["add", "-A"]);
    const tree = (await git(repo, ["write-tree"])).trim();
    const parent = (await git(repo, ["for-each-ref", "--format=%(objectname)", repo.ref])).trim();
    const commit = (await git(repo, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "snapshot"])).trim();
    await git(repo, ["update-ref", repo.ref, commit]);
    return commit;
}

export async function diff(repo: Repo, from: string, to: string): Promise<FileChange[]> {
    const out = await git(repo, ["diff", "--numstat", "--no-renames", "-z", from, to]);
    // -z numstat is "added\tremoved\tpath\0"; binary files report "-", counted as 0.
    return out.split("\0").filter(Boolean).map((rec) => {
        const [a, r, ...rest] = rec.split("\t");
        return { path: rest.join("\t"), added: Number(a) || 0, removed: Number(r) || 0 };
    });
}

export async function restore(repo: Repo, items: { path: string; from: string }[]): Promise<void> {
    for (const { path, from } of items) {
        const present = await git(repo, ["ls-tree", "-z", "--name-only", from, "--", path]);
        if (present) await git(repo, ["restore", `--source=${from}`, "--worktree", "--", path]);
        else await rm(join(repo.workTree, path), { force: true }); // file didn't exist back then
    }
}

export async function dropSession(dir: string, sessionId: string): Promise<void> {
    const repo: Repo = { dir, workTree: dir, index: join(dir, `index-${sessionId}`), ref: `refs/sessions/${sessionId}` };
    if (await Bun.file(join(dir, "HEAD")).exists()) await git(repo, ["update-ref", "-d", repo.ref]);
    await rm(repo.index, { force: true });
}
