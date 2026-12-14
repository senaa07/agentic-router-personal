import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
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

export async function isGitRead(command: string, root: string): Promise<boolean> {
    let text = command.trim();
    if (text.startsWith("(")) {
        if (!text.endsWith(")")) return false;
        text = text.slice(1, -1);
    }
    const realRoot = await realPath(root);
    for (let part of text.split(/&&|;/)) {
        part = part.trim();
        if (part.endsWith(" || true")) part = part.slice(0, -8);
        const t = part.split(" "); // single spaces only: an empty word, a tab or a newline is no plain argument
        if (t.at(-1) === "2>/dev/null") t.pop();
        if (t[0] === "cd") {
            if (t.length !== 2 || !WORD.test(t[1]!) || t[1]!.startsWith("~") || (await realPath(resolve(root, t[1]!))) !== realRoot) return false;
            continue;
        }
        const options = BY_COMMAND[t[1] ?? ""];
        if (t[0] !== "git" || !options || !Object.hasOwn(BY_COMMAND, t[1]!)) return false;
        for (const a of t.slice(2)) {
            if (a.startsWith("-")) {
                if (!options(a)) return false;
            } else if (!REV.test(a) || a.startsWith("~") || !isInside(realRoot, await realPath(resolve(root, a)))) return false; // a revision or a path, and a path stays in the project
        }
    }
    return true;
}

// Programs git starts on its own, from the repository's own settings: nothing is allowed without asking if any is set
const RISKY = /^(?:core\.(?:fsmonitor|hookspath|pager)|diff\.external|diff\..+\.(?:textconv|command)|filter\..+|gpg\..+|pager\..+|alias\..+|include.*)$/i;
export async function gitRunsPrograms(root: string): Promise<boolean> {
    try {
        if (await stat(join(root, ".gitmodules")).then(() => true, () => false)) return true;
        const p = Bun.spawn(["git", "config", "--list", "--show-scope", "--name-only"], { cwd: root, stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(3000) });
        const out = await new Response(p.stdout).text();
        if ((await p.exited) !== 0) return false; // not a repository: git reads nothing
        return out.split("\n").some((l) => {
            const [scope, name] = l.split("\t");
            return (scope === "local" || scope === "worktree") && RISKY.test(name ?? "");
        });
    } catch (e) {
        console.error(`Couldn't read git's settings: ${e instanceof Error ? e.message : String(e)}`);
        return true; // unknown: ask
    }
}
