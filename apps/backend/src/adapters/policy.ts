import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { EditMode, ToolCall, ToolDecision } from "./types";
import { gitReadPaths, gitRunsPrograms } from "./gitRead";
import { isInside, realPath } from "./paths";

export { isInside, realPath };

// Agent-neutral rules every tool call goes through, whichever agent made it:
//  1. sandbox: files outside the workspace can't be changed (or read, except readOnlyRoots)
//  2. edit mode + approvals: what may run on its own and what asks the user first
// Commands (Bash/shell) can't be path-checked; each adapter must also run them in an
// OS sandbox limited to the workspace (Claude: the SDK's `sandbox` option).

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
    planDir?: string; // where the agent keeps its plan (Claude: ~/.claude/plans); in plan mode its .md files there can be read and written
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

    // A plan file: a .md directly in planDir, neither it nor the folder a symlink
    const isPlanFile = async (abs: string) => {
        if (!opts.planDir || mode !== "plan" || dirname(abs) !== opts.planDir || !abs.endsWith(".md")) return false;
        const plain = async (p: string, dir: boolean) => (await lstat(p).then((s) => (dir ? s.isDirectory() : s.isFile()) && !s.isSymbolicLink(), (e) => e?.code === "ENOENT" && !dir));
        return (await plain(opts.planDir, true)) && (await plain(abs, false));
    };
    // Not cached: the repository's settings are read each time
    const gitReadOnly = async (command: string) => {
        const touched = await gitReadPaths(command, opts.root);
        return touched !== null && !(await gitRunsPrograms(opts.root, touched));
    };

    return async (
        call: ToolCall,
        signal: AbortSignal,
    ): Promise<ToolDecision> => {
        // 1. Sandbox, first: applies in every mode, even to trusted or approved tools
        const writes = call.kind === "edit";
        let inWritable = call.paths.length > 0; // every path is inside a writable root
        let planOnly = call.paths.length > 0; // every path of this call is a plan file (per call: calls overlap)
        for (const p of call.paths) {
            const abs = resolve(opts.root, p.replace(/^~(?=$|\/)/, homedir()));
            if (await isPlanFile(abs)) continue;
            planOnly = false;
            // Relative paths are relative to the workspace (the agent's cwd)
            const real = await realPath(abs);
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
                if (mode === "plan" && planOnly) return allow;
                if (mode === "plan")
                    return deny(
                        "Plan mode: no changes until the user approves a plan.",
                    );
                return mode === "acceptEdits" || inWritable
                    ? allow
                    : askUser(call, signal);
            case "command":
                if (mode === "plan" && opts.review) return (await gitReadOnly(call.detail ?? "")) ? allow : askUser(call, signal);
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
