// Takes a chat's changes back out of a file and keeps what others did since. Works on snapshot entries, writes nothing to the project.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv, run, sameEntry, type Entry, type Repo } from "./history";

const MERGE_CAP = 5 * 1024 * 1024;
export type Change = { before: Entry; after: Entry }; // one unbroken stretch of our own changes to a file
export type Action = "restore" | "merge" | "conflict";

async function must(repo: Repo, args: string[]) {
    const { out, err, code } = await run(repo, args);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim()}`);
    return out.trim();
}

// Regular text files only: not a symlink, not binary, not too big
async function textInto(repo: Repo, entry: Entry, file: string): Promise<boolean> {
    if (!entry?.mode.startsWith("100") || Number(await must(repo, ["cat-file", "-s", entry.sha])) > MERGE_CAP) return false;
    // Straight to the file: reading it as text would damage anything that isn't UTF-8
    const proc = Bun.spawn(["git", "cat-file", "blob", entry.sha], { env: gitEnv(repo, true), cwd: repo.workTree, stdout: Bun.file(file), stderr: "ignore" });
    if ((await proc.exited) !== 0) throw new Error("git cat-file failed");
    return !(await Bun.file(file).bytes()).subarray(0, 8000).includes(0);
}

// The change base -> other applied to current; undefined if both changed the same lines, or it can't be merged
async function merge(repo: Repo, current: Entry, base: Entry, other: Entry): Promise<Entry | undefined> {
    const dir = await mkdtemp(join(tmpdir(), "ar-merge-"));
    try {
        const files = [join(dir, "current"), join(dir, "base"), join(dir, "other")] as const;
        for (const [i, entry] of [current, base, other].entries()) {
            if (!(await textInto(repo, entry, files[i]!))) return undefined;
        }
        const { code, err } = await run(repo, ["merge-file", "--quiet", ...files]); // the result lands in the first file
        if (code > 127 || code < 0) throw new Error(`git merge-file failed: ${err.trim()}`);
        if (code !== 0) return undefined; // the number of conflicts
        const mode = current!.mode === base!.mode ? other!.mode : current!.mode; // the executable bit merges too
        return { mode, sha: await must(repo, ["hash-object", "-w", "--no-filters", files[0]]) };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

// changes: oldest first. Taken out from the last one to the first.
export async function takeBack(repo: Repo, now: Entry, changes: Change[]): Promise<{ entry: Entry; action: Action }> {
    let entry = now;
    let action: Action = "restore";
    for (const { before, after } of [...changes].reverse()) {
        if (sameEntry(entry, before) || sameEntry(before, after)) continue;
        if (sameEntry(entry, after)) entry = before;
        else {
            const merged = await merge(repo, entry, after, before);
            if (merged === undefined) return { entry: now, action: "conflict" };
            [entry, action] = [merged, "merge"];
        }
    }
    return { entry, action };
}
