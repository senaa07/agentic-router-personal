// The state before a patch, from the patch itself: for an agent that only says what it did once it may have done it
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv, run, type Entry, type Repo } from "./history";

// As Codex's app server reports one file. diff: the hunks of an update, the whole content of an added or deleted file
export type Patch = { path: string; kind: "add" | "delete" | "update"; diff: string; movedTo?: string };

async function blobOf(repo: Repo, file: string) {
    const { out, err, code } = await run(repo, ["hash-object", "-w", "--no-filters", file]);
    if (code !== 0) throw new Error(`git hash-object failed: ${err.trim()}`);
    return out.trim();
}

// now: the file after the patch (at its new name, if it was moved). The result is what the patch started from; undefined: it can't be told
export async function unpatch(repo: Repo, now: Entry, patch: Patch): Promise<{ before: Entry } | undefined> {
    const dir = await mkdtemp(join(tmpdir(), "ar-patch-"));
    try {
        const file = join(dir, "f");
        const whole = async () => (await Bun.write(file, patch.diff), blobOf(repo, file));
        if (patch.kind === "delete") return now ? undefined : { before: { mode: "100644", sha: await whole() } };
        if (!now?.mode.startsWith("100")) return undefined;
        if (patch.kind === "add") return now.sha === (await whole()) ? { before: null } : undefined;
        const hunks = patch.diff.replace(/\n\nMoved to: [^\n]*$/, "\n");
        if (!hunks.trim()) return { before: now }; // only moved
        const cat = Bun.spawn(["git", "cat-file", "blob", now.sha], { env: gitEnv(repo, true), cwd: repo.workTree, stdout: Bun.file(file), stderr: "ignore" });
        if ((await cat.exited) !== 0) throw new Error("git cat-file failed");
        await Bun.write(join(dir, "patch"), `--- a/f\n+++ b/f\n${hunks.endsWith("\n") ? hunks : hunks + "\n"}`);
        // Outside any repository, so git patches the plain file
        const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CEILING_DIRECTORIES: tmpdir() };
        const apply = Bun.spawn(["git", "apply", "-R", "--unidiff-zero", "--whitespace=nowarn", "patch"], { env, cwd: dir, stdout: "ignore", stderr: "ignore" });
        if ((await apply.exited) !== 0) return undefined;
        return { before: { mode: now.mode, sha: await blobOf(repo, file) } };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}
