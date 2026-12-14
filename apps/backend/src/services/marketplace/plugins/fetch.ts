import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CatalogPlugin } from "../catalog";
import { inside } from "./paths";

// Plugins can run code on this computer (hooks, servers), but nothing from them is run here:
// files are fetched and copied, and git is told to run no hooks.
export const MAX_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 5000;
const GIT_TIMEOUT_MS = 180_000;
const MARKETPLACE_REPO = "https://github.com/anthropics/claude-plugins-official.git";
export const MCPB = /\.(mcpb|dxt)$/i;

async function git(cwd: string, args: string[]): Promise<string> {
    const proc = Bun.spawn(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.fsmonitor=false", ...args],
        {
            cwd,
            // No prompts, and none of the user's git settings (url rewrites, credential helpers)
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
            stdout: "pipe",
            stderr: "pipe",
            timeout: GIT_TIMEOUT_MS,
        },
    );
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${err.trim().split("\n").slice(-2).join(" ").slice(0, 300) || `exit ${code}`}`);
    return out.trim();
}

// Copies a folder as real files: symlinks that stay inside it become copies, ones that leave it are refused
export async function copyTree(src: string, dst: string): Promise<void> {
    const root = await realpath(src);
    let entries = 0; // every file, folder and link counts, so linked folders can't multiply
    let bytes = 0;
    const walk = async (from: string, to: string, depth: number): Promise<void> => {
        if (depth > 30) throw new Error("The plugin has folders nested more than 30 levels deep.");
        await mkdir(to, { recursive: true });
        for (const e of await readdir(from, { withFileTypes: true })) {
            if (e.name.toLowerCase() === ".git") continue; // any letter case: the file system may not tell them apart
            if (++entries > MAX_FILES) throw new Error(`The plugin has more than ${MAX_FILES} files and folders.`);
            const p = join(from, e.name);
            const info = await lstat(p);
            if (info.isSymbolicLink()) {
                const real = await realpath(p).catch(() => null);
                if (!real) throw new Error(`The plugin has a symlink that points nowhere: ${relative(root, p)}`);
                if (!inside(root, real) || relative(root, real).split(sep).some((x) => x.toLowerCase() === ".git")) throw new Error(`The plugin has a symlink that leaves it: ${relative(root, p)}`);
            } else if (!info.isDirectory() && !info.isFile()) {
                throw new Error(`The plugin has a file of an unsupported type: ${relative(root, p)}`);
            }
            const target = await stat(p);
            if (target.isDirectory()) {
                await walk(p, join(to, e.name), depth + 1);
                continue;
            }
            bytes += target.size;
            if (bytes > MAX_BYTES) throw new Error("The plugin is larger than 100 MB.");
            await cp(p, join(to, e.name), { dereference: true });
        }
    };
    await walk(src, dst, 0);
}

export const text = (v: unknown, what: string): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new Error(`The catalogue entry's ${what} isn't text.`);
    return v;
};

function repoUrl(u: string | undefined): string {
    if (!u) throw new Error("The catalogue entry has no repository.");
    if (/^[\w.-]+\/[\w.-]+$/.test(u)) return `https://github.com/${u}.git`;
    let url: URL;
    try {
        url = new URL(u);
    } catch {
        throw new Error("The repository address isn't a valid https:// URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Only https:// repositories (without a user name or password) can be installed from.");
    return url.href;
}

type Acquired = { dir: string; commit?: string; source: string; localId?: string };

// Shallow fetch of exactly one commit: the pinned sha, else the ref, else the default branch
async function fetchRepo(url: string, into: string, sha?: string, ref?: string): Promise<string> {
    if (sha !== undefined && !/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) throw new Error("The catalogue's sha isn't a full commit id (40 or 64 hex characters).");
    if (ref !== undefined && !/^[\w][\w./@+-]{0,200}$/.test(ref)) throw new Error("The catalogue's ref isn't a plain branch or tag name.");
    await mkdir(into, { recursive: true });
    await git(into, ["init", "-q"]);
    await git(into, ["fetch", "-q", "--depth", "1", "--no-tags", "--no-recurse-submodules", "--", url, sha ?? ref ?? "HEAD"]);
    await git(into, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    const commit = await git(into, ["rev-parse", "HEAD"]);
    if (sha && commit.toLowerCase() !== sha.toLowerCase()) throw new Error("The commit that was fetched isn't the one the catalogue pins.");
    return commit;
}

export async function acquire(entry: CatalogPlugin | { path: string }, tmp: string): Promise<Acquired> {
    if (!("source" in entry)) {
        const dir = resolve(entry.path);
        if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(`Plugin folder not found: ${dir}`);
        return { dir, source: `folder ${dir}`, localId: createHash("sha256").update(await realpath(dir)).digest("hex").slice(0, 8) };
    }
    const s = entry.source;
    const src = typeof s === "string" ? { source: "marketplace", path: s } : (s as Record<string, unknown>);
    const kind = src.source;
    let url: string;
    let subpath = "";
    if (kind === "marketplace") {
        url = MARKETPLACE_REPO;
        subpath = text(src.path, "source")!;
    } else if (kind === "url") url = repoUrl(text(src.url, "url"));
    else if (kind === "github") url = repoUrl(text(src.repo, "repo"));
    else if (kind === "git-subdir") {
        url = repoUrl(text(src.url, "url"));
        subpath = text(src.path, "path") ?? "";
    } else throw new Error(`Plugins from a "${String(kind).slice(0, 20)}" source aren't supported yet.`);
    if (isAbsolute(subpath) || subpath.split(/[\\/]/).some((x) => x === ".." || x.toLowerCase() === ".git")) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" leaves the repository.`);
    const repo = join(tmp, "repo");
    const commit = await fetchRepo(url, repo, text(src.sha, "sha"), text(src.ref, "ref"));
    const dir = resolve(repo, subpath);
    const real = await realpath(dir).catch(() => null);
    if (!real || !inside(await realpath(repo), real)) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't in the repository.`);
    if (!(await stat(real)).isDirectory()) throw new Error(`The plugin's path "${subpath.slice(0, 80)}" isn't a folder.`);
    const shown = url.replace(/\.git$/, "") + (subpath && kind !== "marketplace" ? ` (${subpath})` : "");
    return { dir: real, commit, source: `${shown} @ ${commit.slice(0, 12)}` };
}

export async function treeBytes(dir: string): Promise<number> {
    let n = 0;
    for (const e of await readdir(dir, { withFileTypes: true })) n += e.isDirectory() ? await treeBytes(join(dir, e.name)) : (await lstat(join(dir, e.name))).size;
    return n;
}
