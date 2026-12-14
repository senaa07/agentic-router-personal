import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, rename, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRepo, snapshot, diff, restore, ignoredRemovals, workingDiff, type Repo } from "../src/services/history/history";

let root: string, project: string, dir: string, repo: Repo;
const sessionId = "s1";

// Runs git inside the project's own repo (test setup and "did we leave it alone" checks only).
async function userGit(...args: string[]): Promise<string> {
    const p = Bun.spawn(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { cwd: project, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.trim();
}
const read = (p: string) => Bun.file(join(project, p)).text();
const exists = (p: string) => Bun.file(join(project, p)).exists();
const write = (p: string, s: string) => Bun.write(join(project, p), s);

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "history-"));
    project = join(root, "project");
    dir = join(root, "history.git");
    await mkdir(project);
    await userGit("init", "-q", ".");
    await write("a.txt", "one");
    await write("del.txt", "gone");
    await write("mine.txt", "mine");
    await userGit("add", "-A");
    await userGit("commit", "-qm", "init");
    repo = await openRepo(dir, project, sessionId);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("restores edited, added and deleted files, then redoes it", async () => {
    const head = await userGit("rev-parse", "HEAD");
    const c0 = await snapshot(repo);
    await write("a.txt", "two");
    await write("b.txt", "new");
    await rm(join(project, "del.txt"));
    const c1 = await snapshot(repo);
    await write("mine.txt", "my edit");

    expect((await diff(repo, c0, c1)).map((f) => f.path).sort()).toEqual(["a.txt", "b.txt", "del.txt"]);
    const pre = await snapshot(repo);
    const paths = ["a.txt", "b.txt", "del.txt"];

    await restore(repo, paths.map((path) => ({ path, from: c0 })));
    expect(await read("a.txt")).toBe("one");
    expect(await exists("b.txt")).toBe(false);
    expect(await read("del.txt")).toBe("gone");
    expect(await read("mine.txt")).toBe("my edit");

    await restore(repo, paths.map((path) => ({ path, from: pre })));
    expect(await read("a.txt")).toBe("two");
    expect(await exists("b.txt")).toBe(true);
    expect(await exists("del.txt")).toBe(false);

    // the project's own git is untouched: same HEAD, nothing staged
    expect(await userGit("rev-parse", "HEAD")).toBe(head);
    expect(await userGit("diff", "--cached", "--name-only")).toBe("");
});

test("treats file names literally", async () => {
    await write("app/[id]/page.tsx", "old");
    await write("app/i/page.tsx", "old");
    const c0 = await snapshot(repo);
    await write("app/[id]/page.tsx", "new");
    await write("app/i/page.tsx", "new");
    await write("sp ace é.txt", "x");
    const c1 = await snapshot(repo);

    expect((await diff(repo, c0, c1)).map((f) => f.path)).toContain("sp ace é.txt");
    await restore(repo, [{ path: "app/[id]/page.tsx", from: c0 }]);
    expect(await read("app/[id]/page.tsx")).toBe("old");
    expect(await read("app/i/page.tsx")).toBe("new");
});

test("recovers from a stale index.lock", async () => {
    await Bun.write(repo.index + ".lock", "");
    await snapshot(await openRepo(dir, project, sessionId)); // doesn't throw
    expect(existsSync(repo.index + ".lock")).toBe(false);
});

test("restores files even when the process cwd is inside the project", async () => {
    await write("sub/keep.txt", "k");
    const c0 = await snapshot(repo);
    await write("a.txt", "two");
    const cwd = process.cwd();
    process.chdir(join(project, "sub"));
    try {
        await restore(repo, [{ path: "a.txt", from: c0 }]);
    } finally {
        process.chdir(cwd);
    }
    expect(await read("a.txt")).toBe("one");
});

test("skips nested repos instead of failing", async () => {
    const nested = async (name: string, commit: boolean) => {
        await mkdir(join(project, name));
        await write(`${name}/f.txt`, "f");
        const run = (...a: string[]) => Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: join(project, name), stdout: "ignore", stderr: "ignore" }).exited;
        await run("init", "-q", ".");
        if (commit) { await run("add", "-A"); await run("commit", "-qm", "n"); }
    };
    await nested("with commits", true);
    const c0 = await snapshot(repo);
    await write("with commits/g.txt", "g");
    await Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "x", "--allow-empty"], { cwd: join(project, "with commits"), stdout: "ignore", stderr: "ignore" }).exited;
    await nested("empty", false);
    await nested("added", true);
    await write("a.txt", "two");
    const c1 = await snapshot(repo);
    expect((await diff(repo, c0, c1)).map((f) => f.path)).toEqual(["a.txt"]);
});

test("restores a file replaced by a folder and back", async () => {
    await write("x", "file");
    const c0 = await snapshot(repo);
    await rm(join(project, "x"));
    await write("x/y", "inner");
    const c1 = await snapshot(repo);
    const paths = (await diff(repo, c0, c1)).map((f) => f.path);
    await restore(repo, paths.map((path) => ({ path, from: c0 })));
    expect(await read("x")).toBe("file");
    await restore(repo, paths.map((path) => ({ path, from: c1 })));
    expect(await read("x/y")).toBe("inner");
});

test("keeps bytes of files with working-tree-encoding", async () => {
    await write(".gitattributes", "*.txt working-tree-encoding=UTF-16\n");
    const bytes = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    await Bun.write(join(project, "u.txt"), bytes);
    const c0 = await snapshot(repo);
    await Bun.write(join(project, "u.txt"), "edited");
    await snapshot(repo);
    await restore(repo, [{ path: "u.txt", from: c0 }]);
    expect(new Uint8Array(await Bun.file(join(project, "u.txt")).arrayBuffer())).toEqual(bytes);
});

async function tree(commit: string): Promise<string[]> {
    const p = Bun.spawn(["git", "ls-tree", "-r", "--name-only", commit], { env: { ...process.env, GIT_DIR: dir }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.split("\n").filter(Boolean);
}

test("skips a gitignore-re-included nested repo without commits", async () => {
    await write(".gitignore", "vendor/*\n!vendor/mine/\n");
    await mkdir(join(project, "vendor/mine"), { recursive: true });
    await write("vendor/mine/f.txt", "f");
    await Bun.spawn(["git", "init", "-q", "."], { cwd: join(project, "vendor/mine"), stdout: "ignore", stderr: "ignore" }).exited;
    await write("other.txt", "o");
    const files = await tree(await snapshot(repo));
    expect(files).toContain("other.txt");
    expect(files.some((f) => f.startsWith("vendor/mine"))).toBe(false);
}, 10000);

test("built-in excludes survive a project gitignore that re-includes them", async () => {
    await write(".gitignore", "!.env.local\n!node_modules/\n");
    await write(".env.local", "S");
    await write("sub/.env.local", "S");
    await write("node_modules/m.js", "m");
    await write("sub/node_modules/m.js", "m");
    const files = await tree(await snapshot(repo));
    expect(files).toContain("a.txt");
    expect(files.filter((f) => f.includes(".env") || f.includes("node_modules"))).toEqual([]);
}, 10000);

test("undo and redo neither delete nor restore .cursor/mcp.json, but do restore its neighbours", async () => {
    const before = await snapshot(repo);
    await write(".cursor/mcp.json", "v1");
    await write(".cursor/rules.md", "r");
    await write("sub/.cursor/mcp.json", "s");
    const after = await snapshot(repo, [".cursor/mcp.json"]);
    const paths = (await diff(repo, before, after)).map((f) => f.path).sort();
    expect(paths).toEqual([".cursor/rules.md", "sub/.cursor/mcp.json"]);
    const all = [...paths, ".cursor/mcp.json"]; // a step recorded by an older version may still name it
    await write(".cursor/mcp.json", "v2");
    await restore(repo, all.map((path) => ({ path, from: before })));
    expect(await read(".cursor/mcp.json")).toBe("v2");
    expect(await exists(".cursor/rules.md")).toBe(false);
    await rm(join(project, ".cursor/mcp.json"));
    await restore(repo, all.map((path) => ({ path, from: after })));
    expect(await exists(".cursor/mcp.json")).toBe(false);
    expect(await read(".cursor/rules.md")).toBe("r");
});

test("restore leaves alone a folder that holds files we never recorded", async () => {
    await write("x", "file");
    await write("other.txt", "o1");
    const c0 = await snapshot(repo);
    await rm(join(project, "x"));
    await write("x/y", "inner");
    await write("other.txt", "o2");
    await snapshot(repo);
    await write("x/.env.local", "SECRET");
    const left = await restore(repo, [{ path: "x", from: c0 }, { path: "other.txt", from: c0 }]);
    expect(left).toEqual(["x"]);
    expect(await read("x/.env.local")).toBe("SECRET");
    expect(await read("x/y")).toBe("inner");
    expect(await read("other.txt")).toBe("o1");
});

test("restore undoes a file that was later replaced by a folder", async () => {
    await write("zz", "z");
    const c0 = await snapshot(repo);
    await write("x", "file");
    await snapshot(repo);
    await write("zz", "z2");
    await rm(join(project, "x"));
    await write("x/y", "inner");
    await snapshot(repo);
    const left = await restore(repo, [{ path: "x", from: c0 }, { path: "x/y", from: c0 }, { path: "zz", from: c0 }]);
    expect(left).toEqual([]);
    expect(await exists("x")).toBe(false);
    expect(existsSync(join(project, "x"))).toBe(false);
    expect(await read("zz")).toBe("z");
});

test("restore never deletes through a symlinked parent", async () => {
    const c0 = await snapshot(repo);
    await write("d/f", "inner");
    await snapshot(repo);
    const outside = join(root, "outside");
    await mkdir(outside);
    await rename(join(project, "d"), join(outside, "d"));
    await symlink(join(outside, "d"), join(project, "d"));
    await snapshot(repo);
    const left = await restore(repo, [{ path: "d/f", from: c0 }, { path: "d", from: c0 }]);
    expect(left).toEqual([]);
    expect(await Bun.file(join(outside, "d/f")).text()).toBe("inner");
    expect(existsSync(join(project, "d"))).toBe(false);
});

for (const order of ["file first", "folder first"]) {
    test(`restore treats a folder in the target snapshot as absent (${order})`, async () => {
        await write("x/y", "c0");
        const c0 = await snapshot(repo);
        await write("x/y", "step1");
        const c1 = await snapshot(repo);
        await rm(join(project, "x"), { recursive: true });
        await write("x", "now a file");
        await snapshot(repo);
        const items = [{ path: "x", from: c1 }, { path: "x/y", from: c0 }];
        if (order === "folder first") items.reverse();
        expect(await restore(repo, items)).toEqual([]);
        expect(await read("x/y")).toBe("c0");
    });
}

test("restore never writes or deletes inside a folder that became its own repo", async () => {
    await write("d/g", "g1");
    const c0 = await snapshot(repo);
    await write("d/g", "g2");
    await write("d/f", "new");
    await Bun.spawn(["git", "init", "-q", "."], { cwd: join(project, "d"), stdout: "ignore", stderr: "ignore" }).exited;
    const left = await restore(repo, [{ path: "d/g", from: c0 }, { path: "d/f", from: c0 }]);
    expect(left).toEqual(["d/g"]); // the removal is skipped quietly
    expect(await read("d/g")).toBe("g2");
    expect(await read("d/f")).toBe("new");
});

test("restore leaves alone a file a restored .gitignore hides, and removes one the agent really added", async () => {
    await write(".gitignore", "data/\n");
    await write("data/mine.csv", "mine");
    const c0 = await snapshot(repo);
    await write(".gitignore", "");
    await write("new.txt", "agent");
    await snapshot(repo); // now data/mine.csv looks "added" by this step
    const items = ["data/mine.csv", "new.txt", ".gitignore"].map((path) => ({ path, from: c0 }));
    expect([...(await ignoredRemovals(repo, items))]).toEqual(["data/mine.csv"]);
    expect(await restore(repo, items)).toEqual(["data/mine.csv"]);
    expect(await read("data/mine.csv")).toBe("mine");
    expect(await exists("new.txt")).toBe(false);
    expect(await read(".gitignore")).toBe("data/\n");
});

test("a snapshot saves extra ignored paths but never the built-in excludes", async () => {
    await write(".gitignore", "conf.json\n");
    await write("conf.json", "user's");
    await write(".env.local", "SECRET");
    const plain = await snapshot(repo);
    expect(await tree(plain)).not.toContain("conf.json");
    const c = await snapshot(repo, ["conf.json", ".env.local"]);
    expect(await tree(c)).toContain("conf.json");
    expect(await tree(c)).not.toContain(".env.local");
    await rm(join(project, "conf.json"));
    await restore(repo, [{ path: "conf.json", from: c }]);
    expect(await read("conf.json")).toBe("user's");
});

test("a snapshot skips extra paths behind a symlink, and undo leaves the symlink's target alone", async () => {
    await write("other.txt", "o1");
    const c0 = await snapshot(repo);
    await write("d/g", "inner");
    await write("other.txt", "o2");
    await snapshot(repo);
    const outside = join(root, "outside");
    await mkdir(outside);
    await rename(join(project, "d"), join(outside, "d"));
    await symlink(join(outside, "d"), join(project, "d"));
    const items = [{ path: "d/g", from: c0 }, { path: "other.txt", from: c0 }];
    await snapshot(repo, items.map((i) => i.path)); // must not throw
    expect(await restore(repo, items)).toEqual([]);
    expect(await read("other.txt")).toBe("o1");
    expect(await Bun.file(join(outside, "d/g")).text()).toBe("inner");
});

test("restore brings back a .gitignore whose folder the agent replaced by a file", async () => {
    await write("x/.gitignore", "*.log\n");
    await write("x/y.txt", "y");
    const c0 = await snapshot(repo);
    await rm(join(project, "x"), { recursive: true });
    await write("x", "now a file");
    await snapshot(repo);
    const items = ["x", "x/.gitignore", "x/y.txt"].map((path) => ({ path, from: c0 }));
    expect(await restore(repo, items)).toEqual([]);
    expect(await read("x/.gitignore")).toBe("*.log\n");
    expect(await read("x/y.txt")).toBe("y");
});

test("workingDiff shows tracked and new files, leaves .env files out, and is null without a commit", async () => {
    const empty = join(root, "empty");
    await mkdir(empty);
    await Bun.spawn(["git", "init", "-q", "."], { cwd: empty }).exited;
    expect(await workingDiff(empty)).toBeNull(); // a repo with no commit
    await write("conf/.Env.prod", "SECRET=0\n");
    await userGit("add", "-A");
    await userGit("commit", "-qm", "tracked env file");
    await write("conf/.Env.prod", "SECRET=3\n"); // a tracked change must stay out too
    // A clean filter must not run (it would write the marker), even a required one; a submodule's .env stays out even with diff.submodule=diff
    const marker = join(root, "filter-ran");
    await write(".gitattributes", "*.dat filter=probe\n");
    await write("k.dat", "v1\n");
    await userGit("config", "filter.probe.clean", `touch ${marker} && cat`);
    await userGit("config", "filter.probe.required", "true");
    await userGit("config", "diff.submodule", "diff");
    const sub = join(root, "sub");
    await mkdir(sub);
    await Bun.spawn(["git", "init", "-q", "."], { cwd: sub }).exited;
    await Bun.write(join(sub, ".env"), "SUBSECRET=1\n");
    await Bun.write(join(sub, "s.txt"), "s\n");
    await Bun.spawn(["git", "add", "-f", "-A"], { cwd: sub }).exited;
    await Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "s"], { cwd: sub }).exited;
    await userGit("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sm");
    await userGit("add", "-A");
    await userGit("commit", "-qm", "more");
    await rm(marker, { force: true }); // the commit above may have run the filter
    await write("a.txt", "two\n");
    await write("k.dat", "v2\n");
    await Bun.write(join(project, "sm/.env"), "SUBSECRET=2\n");
    await Bun.write(join(project, "sm/s.txt"), "changed\n");
    await write("new.txt", "fresh\n");
    await symlink("no-such-target", join(project, "dangling")); // shown as the link, not reported unreadable
    await write(".env.local", "SECRET=1\n");
    await write("sub/.ENV", "SECRET=2\n");
    const d = (await workingDiff(project))!;
    expect(existsSync(marker)).toBe(false);
    expect(d.diff).not.toContain("SUBSECRET");
    expect(d.diff).not.toContain("changed");
    expect(d.files.sort()).toEqual(["a.txt", "dangling", "k.dat", "new.txt"]);
    expect(d.unreadable).toEqual([]);
    expect(d.diff).toContain("+two");
    expect(d.diff).toContain("+fresh");
    expect(d.diff).not.toContain("SECRET");

    // A staged rename of an .env file is left out when the source lies outside the project folder, and when diff.renameLimit is low
    const g = (cwd: string, ...a: string[]) => Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdout: "ignore", stderr: "ignore" }).exited;
    const secret = Array.from({ length: 40 }, (_, i) => `SECRET_${i}=value${i}\n`).join("");
    // " lead": a project folder whose name starts with a space
    for (const [name, small, dir] of [["outer", false, "proj"], ["limit", true, "proj"], ["space", false, " lead"]] as const) {
        const repo = join(root, name);
        await mkdir(join(repo, dir), { recursive: true });
        await g(repo, "init", "-q", ".");
        await Bun.write(join(repo, ".env"), secret);
        for (const f of [`${dir}/a`, `${dir}/b`, `${dir}/c`]) await Bun.write(join(repo, f), `${f}\n`.repeat(30));
        await g(repo, "add", "-f", "-A");
        await g(repo, "commit", "-qm", "i");
        if (small) await g(repo, "config", "diff.renameLimit", "1");
        await g(repo, "mv", ".env", `${dir}/moved.txt`);
        for (const f of ["a", "b", "c"]) await g(repo, "mv", `${dir}/${f}`, `${dir}/${f}2`);
        // changed content too, so git has to compare files (an exact copy is found without the rename limit)
        for (const f of ["moved.txt", "a2", "b2", "c2"]) await Bun.write(join(repo, dir, f), (await Bun.file(join(repo, dir, f)).text()) + "one more line\n");
        await g(repo, "add", "-A");
        const r = (await workingDiff(join(repo, dir)))!;
        expect(r.leftOut).toEqual(["moved.txt"]);
        expect(r.diff).not.toContain("SECRET_");
        expect(r.files).not.toContain("moved.txt");
    }
});
