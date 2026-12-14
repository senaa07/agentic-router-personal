import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isInside, realPath } from "./paths";

// A /code-review reads the project with git. isGitRead says if a Bash command only does that: `git diff|status|log|show|
// merge-base|rev-parse|ls-files` with options from the lists below and arguments that stay in the project, joined by ; or &&,
// each optionally ending in `2>/dev/null` or `|| true`, the whole optionally in one ( ). `cd` only to the project itself.
// Anything else (pipes, $(), backticks, newlines, redirects, other options) is false and goes to the approval card.
const WORD = /^[\w@{}%+=:,.\/^~-]+$/;
const REV = /^(?:[\w%+=:,.\/^~-]|@(?:\{\w+\})?)+$/; // `@{upstream}`, but no other braces
const COMMON = ["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--no-color", "--no-ext-diff", "--no-textconv", "--patch", "--raw", "--summary", "--minimal", "--full-index", "--no-renames", "--find-renames", "--ignore-all-space", "--quiet", "--exit-code", "--cached", "--staged", "--merge-base", "--oneline", "--graph", "--decorate", "--no-merges", "--merges", "--first-parent", "--reverse", "--all", "--no-patch", "--abbrev-commit", "--"];
const SHORT = /^-(?:[pusMwb]|U\d+|n\d+|\d+)$/;
const VALUE = /^--(?:unified|max-count|diff-filter|since|until|author|abbrev|color|stat-width|find-renames)=[\w.:+-]+$/;
const FORMAT = /^--(?:format=|pretty=format:)(?:%(?:[Hhsb]|a[nedr]|c[dr]|[Pp]))+$/;
const BY_COMMAND: Record<string, (a: string) => boolean> = {
    diff: (a) => COMMON.includes(a) || SHORT.test(a) || VALUE.test(a),
    show: (a) => COMMON.includes(a) || SHORT.test(a) || VALUE.test(a) || FORMAT.test(a) || /^--pretty=(?:oneline|short|medium|full)$/.test(a),
    log: (a) => COMMON.includes(a) || SHORT.test(a) || VALUE.test(a) || FORMAT.test(a) || /^--pretty=(?:oneline|short|medium|full)$/.test(a),
    status: (a) => ["--short", "--branch", "--porcelain", "--porcelain=v1", "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all", "-s", "-b", "-uno", "-unormal", "-uall", "--"].includes(a),
    "merge-base": (a) => ["--is-ancestor", "--fork-point", "--all"].includes(a),
    "rev-parse": (a) => ["--show-toplevel", "--abbrev-ref", "--verify", "--short", "--is-inside-work-tree", "--symbolic-full-name", "--"].includes(a),
    "ls-files": (a) => ["--cached", "--others", "--modified", "--deleted", "--exclude-standard", "--full-name", "-m", "-o", "-d", "--"].includes(a),
};

export const isGitRead = async (command: string, root: string) => (await gitReadPaths(command, root)) !== null;

// null: not only git reads. Else the real paths the command names (for gitRunsPrograms).
export async function gitReadPaths(command: string, root: string): Promise<string[] | null> {
    let text = command.trim();
    if (text.startsWith("(")) {
        if (!text.endsWith(")")) return null;
        text = text.slice(1, -1);
    }
    const realRoot = await realPath(root);
    const touched: string[] = [];
    for (let part of text.split(/&&|;/)) {
        part = part.trim();
        if (part.endsWith(" || true")) part = part.slice(0, -8);
        const t = part.split(" "); // single spaces only: an empty word, a tab or a newline is no plain argument
        if (t.at(-1) === "2>/dev/null") t.pop();
        if (t[0] === "cd") {
            if (t.length !== 2 || !WORD.test(t[1]!) || t[1]!.startsWith("~") || (await realPath(resolve(root, t[1]!))) !== realRoot) return null;
            continue;
        }
        const options = BY_COMMAND[t[1] ?? ""];
        if (t[0] !== "git" || !options || !Object.hasOwn(BY_COMMAND, t[1]!)) return null;
        for (const a of t.slice(2)) {
            if (a.startsWith("-")) {
                if (!options(a)) return null;
            } else {
                // a revision or a path, and a path stays in the project
                const real = REV.test(a) && !a.startsWith("~") ? await realPath(resolve(root, a)) : undefined;
                if (!real || !isInside(realRoot, real)) return null;
                touched.push(real);
            }
        }
    }
    return touched;
}

// Programs git starts on its own, from the repository's own settings: nothing is allowed without asking if any is set,
// if there is a nested repository (its settings are another's), or if git can't be asked in time. Checked each time.
const RISKY = /^(?:core\.(?:fsmonitor|hookspath|pager|worktree)|diff\.external|diff\..+\.(?:textconv|command)|filter\..+|gpg\..+|pager\..+|alias\..+|include.*|remote\..+\.(?:uploadpack|receivepack|promisor|partialclonefilter|vcs)|extensions\.partialclone)$/i;
const git = async (root: string, args: string[], ms = 3000) => {
    const p = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(ms) });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if ((await p.exited) !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? args[0]} failed${err.trim() ? `: ${err.trim().split("\n")[0]}` : ""}`);
    return out;
};

// /diff: the uncommitted changes and the names of untracked files, as text. Our own git call, so the repository's settings must not start a program;
// the options turn off the ones a setting could name. `cut` characters at most.
export async function projectDiff(root: string, cut = 100_000): Promise<string> {
    if (!(await git(root, ["rev-parse", "--show-toplevel"]).then(() => true, () => false))) return "This project is not a git repository.";
    if (await gitRunsPrograms(root)) return "Not shown: this repository's settings can start a program, or git couldn't be read. Look at it in a terminal.";
    const safe = ["-c", "core.fsmonitor=false", "--no-pager"];
    const head = await git(root, [...safe, "rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false);
    const diff = await git(root, [...safe, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative", head ? "HEAD" : "--cached", "--", "."], 20_000);
    const untracked = (await git(root, [...safe, "ls-files", "--others", "--exclude-standard", "--", "."])).trim();
    const text = [diff.trim(), untracked && `Untracked files:\n${untracked}`].filter(Boolean).join("\n\n");
    if (!text) return "No uncommitted changes.";
    return text.length > cut ? `${text.slice(0, cut)}\n\n(cut here: ${text.length - cut} more characters)` : text;
}
export async function gitRunsPrograms(root: string, touched: string[] = []): Promise<boolean> {
    try {
        // The settings first: any later git call could already start what they name
        const risky = (await git(root, ["config", "--list", "--show-scope", "--name-only"])).split("\n").some((l) => {
            const [scope, name] = l.split("\t");
            return (scope === "local" || scope === "worktree") && RISKY.test(name ?? "");
        });
        if (risky) return true;
        // From the top: the project may be a folder inside the repository
        const top = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
        if (await stat(join(top, ".gitmodules")).then(() => true, () => false)) return true;
        const real = await realPath(root);
        // A directory with a .git of its own on the way from the project to a path the command names
        for (const path of touched) {
            const isDir = await stat(path).then((s) => s.isDirectory(), () => false);
            for (let dir = isDir ? path : dirname(path); dir !== real && isInside(real, dir); dir = dirname(dir)) {
                if (await stat(join(dir, ".git")).then(() => true, () => false)) return true;
            }
        }
        return (await git(top, ["-c", "core.fsmonitor=false", "ls-files", "--stage"])).split("\n").some((l) => l.startsWith("160000")); // a gitlink: a nested repository
    } catch (e) {
        console.error(`Couldn't read git's settings: ${e instanceof Error ? e.message : String(e)}`);
        return true; // unknown: ask
    }
}
