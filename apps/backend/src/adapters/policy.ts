import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { EditMode, ToolCall, ToolDecision } from "./types";

// Agent-neutral rules every tool call goes through, whichever agent made it:
//  1. sandbox: files outside the workspace can't be changed (or read, except readOnlyRoots)
//  2. edit mode + approvals: what may run on its own and what asks the user first
// Commands (Bash/shell) can't be path-checked; each adapter must also run them in an
// OS sandbox limited to the workspace (Claude: the SDK's `sandbox` option).

// Canonical real path: resolves ~, "..", symlinks and (on macOS) letter case, so none
// of them can be used to escape. A path that doesn't exist yet (a file about to be
// written) is resolved through its nearest existing parent.
export async function realPath(p: string): Promise<string> {
    const abs = resolve(p.replace(/^~(?=$|\/)/, homedir()));
    try {
        return await realpath(abs);
    } catch {
        const parent = dirname(abs);
        return parent === abs
            ? abs
            : join(await realPath(parent), basename(abs));
    }
}

export const isInside = (root: string, p: string) =>
    p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

// Folders that must never be a workspace: the agent could change anything below them
export async function unsafeWorkspace(
    path: string,
): Promise<string | undefined> {
    const real = await realPath(path);
    const home = await realPath(homedir());
    if (real === sep) return "The root folder can't be a workspace.";
    if (real === home)
        return "Your home folder can't be a workspace; pick a project folder inside it.";
    if (isInside(home, real) && real.slice(home.length + 1).startsWith("."))
        return "Hidden folders in your home directory (like ~/.ssh or ~/.config) can't be workspaces.";
    if (
        !isInside(home, real) &&
        !real.startsWith("/private/tmp/") &&
        !real.startsWith("/tmp/") &&
        !real.startsWith("/Volumes/")
    )
        return `Workspaces must be inside your home folder (got ${real}).`;
    return undefined;
}

// A /code-review reads the project with git. This says if a Bash command only does that: `cd` inside the project and
// `git diff|status|log|show|merge-base|rev-parse|ls-files` with plain arguments, joined by ; or &&, each optionally
// ending in 2>/dev/null. Anything else (pipes, $(), backticks, newlines, redirects, other options) is false and goes to the approval card.
const GIT_READ = new Set(["diff", "status", "log", "show", "merge-base", "rev-parse", "ls-files"]);
const PLAIN = /^[\w@%+=:,.\/^~-]+$/;
// Options that write a file, run a program or leave the project; long ones may be shortened (--out), so any prefix counts
const BAD_LONG = ["output", "ext-diff", "textconv", "open-files-in-pager", "no-index", "git-dir", "work-tree", "exec-path", "paginate"];
const plainArg = (a: string) => PLAIN.test(a) && !a.startsWith("~") && !a.split("/").includes("..") && !a.startsWith("/");
export function isGitRead(command: string, root: string): boolean {
    const parts = command.trim().split(/&&|;/);
    return parts.every((part) => {
        const t = part.trim().split(" "); // single spaces only: an empty word, a tab or a newline is no plain argument
        if (t.at(-1) === "2>/dev/null") t.pop();
        if (t[0] === "cd") return t.length === 2 && PLAIN.test(t[1]!) && !t[1]!.startsWith("-") && !t[1]!.startsWith("~") && isInside(root, resolve(root, t[1]!));
        if (t[0] !== "git" || !GIT_READ.has(t[1] ?? "")) return false;
        return t.slice(2).every((a) => {
            if (!plainArg(a)) return false;
            if (a.startsWith("--")) {
                const name = a.slice(2).split("=")[0]!;
                return !name || !BAD_LONG.some((b) => b.startsWith(name));
            }
            return !/^-[A-Za-z]*[cO]/.test(a); // -c, -O and clusters holding them
        });
    });
}

// The checkTool() an adapter's RunContext gets. `ask` shows an approval card and
// resolves to the user's answer.
export function createPolicy(opts: {
    root: string; // canonical workspace path
    readOnlyRoots: string[]; // canonical; readable but never writable
    writableRoots: string[]; // canonical; read, write and edit without asking (project memory)
    protectedRoots?: string[]; // canonical; never edited, except what writableRoots allows inside them (AgenticRouter's own data, when it is the workspace)
    mode: EditMode;
    trustedServers: Set<string>; // MCP servers whose tools run without asking
    ask(call: ToolCall, signal: AbortSignal): Promise<boolean>;
    onPlan?: (plan: string) => void; // set for /plan: record the plan and stop
    review?: boolean; // a /code-review: commands that only read git run in plan mode
}) {
    let mode = opts.mode; // a plan approved in "plan" mode switches to "default"
    const deny = (reason: string): ToolDecision => ({
        decision: "deny",
        reason,
    });
    const allow: ToolDecision = { decision: "allow" };
    const askUser = async (call: ToolCall, signal: AbortSignal) =>
        (await opts.ask(call, signal)) ? allow : deny("The user denied this.");

    return async (
        call: ToolCall,
        signal: AbortSignal,
    ): Promise<ToolDecision> => {
        // 1. Sandbox, first: applies in every mode, even to trusted or approved tools
        const writes = call.kind === "edit";
        let inWritable = call.paths.length > 0; // every path is inside a writable root
        for (const p of call.paths) {
            // Relative paths are relative to the workspace (the agent's cwd)
            const real = await realPath(
                resolve(opts.root, p.replace(/^~(?=$|\/)/, homedir())),
            );
            if (opts.writableRoots.some((r) => isInside(r, real))) continue;
            inWritable = false;
            if (writes && opts.protectedRoots?.some((r) => isInside(r, real)))
                return deny(`Blocked: ${real} is AgenticRouter's own data. Only the project memory folder can be edited.`);
            if (isInside(opts.root, real)) continue;
            if (!writes && opts.readOnlyRoots.some((r) => isInside(r, real)))
                continue;
            return deny(
                `Blocked: ${real} is outside the workspace (${opts.root}). The agent can only ${writes ? "change" : "read"} files inside it.`,
            );
        }

        // 2. Edit mode
        switch (call.kind) {
            // MCP tools can do anything (send email, write a DB...): ask unless trusted
            case "mcp":
                return opts.trustedServers.has(call.mcpServer ?? "")
                    ? allow
                    : askUser(call, signal);
            case "plan": {
                if (opts.onPlan) {
                    opts.onPlan(call.plan ?? call.detail ?? "");
                    return deny(
                        "The plan is saved. Stop here; don't implement it.",
                    );
                }
                const decision = await askUser(call, signal);
                // Plan approved: the agent now implements it, asking before each change
                if (decision.decision === "allow") mode = "default";
                return decision;
            }
            case "edit":
                if (mode === "plan")
                    return deny(
                        "Plan mode: no changes until the user approves a plan.",
                    );
                return mode === "acceptEdits" || inWritable
                    ? allow
                    : askUser(call, signal);
            case "command":
                if (mode === "plan" && opts.review) return isGitRead(call.detail ?? "", opts.root) ? allow : askUser(call, signal);
                if (mode === "plan")
                    return deny(
                        "Plan mode: no commands until the user approves a plan.",
                    );
                return askUser(call, signal);
            default:
                return { decision: "pass" };
        }
    };
}
