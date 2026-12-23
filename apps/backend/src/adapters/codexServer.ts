import type { ThreadItem } from "@openai/codex-sdk";
import { VIEWS } from "commons/types";

// A small client for `codex app-server` (JSON lines over stdio), for what `codex exec` can't do:
// its own /review, plan mode, compact and skills. One process per command run, ended afterwards.
// Never calls account/login/start: that would replace the user's own login. Every request the server makes is refused.

const WAIT_MS = 60_000; // a request the server never answers

type Raw = Record<string, any>;
class RpcError extends Error {
    constructor(
        message: string,
        readonly code?: number,
    ) {
        super(message);
    }
}

// The processes and everything below them, deepest first, so nothing is left to respawn
export async function killTree(roots: number[]) {
    const ps = await Bun.$`ps -Ao pid=,ppid=`.quiet().nothrow();
    const procs = ps.stdout
        .toString()
        .split("\n")
        .map((l) => /^\s*(\d+)\s+(\d+)/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
    const tree: number[] = [];
    const visit = (pid: number) => {
        for (const child of procs.filter((p) => p.ppid === pid)) visit(child.pid);
        tree.push(pid);
    };
    roots.forEach(visit);
    for (const pid of tree) {
        try {
            process.kill(pid, "SIGKILL");
        } catch {} // already gone
    }
}

const status = (s: string) => (s === "inProgress" ? "in_progress" : s === "completed" ? "completed" : "failed");

// The server's item -> the SDK's shape, so the adapter's own item handling is reused. Items it has no use for: undefined.
export function toSdkItem(item: Raw): ThreadItem | undefined {
    const id = String(item.id);
    switch (item.type) {
        case "agentMessage":
        case "plan":
            return { id, type: "agent_message", text: String(item.text ?? "") };
        case "exitedReviewMode": // the review's text is its reply
            return { id, type: "agent_message", text: String(item.review ?? "") };
        case "commandExecution":
            return { id, type: "command_execution", command: String(item.command), aggregated_output: item.aggregatedOutput ?? "", exit_code: item.exitCode ?? undefined, status: status(item.status) } as ThreadItem;
        case "fileChange":
            return { id, type: "file_change", changes: (item.changes ?? []).map((c: Raw) => ({ path: c.path, kind: c.kind?.type, diff: c.diff, movedTo: c.kind?.move_path ?? undefined })), status: item.status === "completed" ? "completed" : "failed" } as ThreadItem;
        case "mcpToolCall":
            return { id, type: "mcp_tool_call", server: item.server, tool: item.tool, arguments: item.arguments, status: status(item.status) } as ThreadItem;
        case "webSearch":
            return { id, type: "web_search", query: String(item.query ?? "") };
    }
}

// /code-review's text: nothing = the uncommitted changes; "base <branch>" and "commit <sha>"; else the text is the instruction
// `extra` (what the user added when continuing) can't ride on those targets, so then the instruction says what to review
export function reviewTarget(args: string, extra = "") {
    const base = /^base\s+(\S+)$/.exec(args);
    const commit = /^commit\s+(\S+)$/.exec(args);
    const target = base ? { type: "baseBranch", branch: base[1] } : commit ? { type: "commit", sha: commit[1], title: null } : args ? { type: "custom", instructions: args } : { type: "uncommittedChanges" };
    if (!extra.trim()) return target;
    const what = base ? `Review the changes against ${base[1]}.` : commit ? `Review commit ${commit[1]}.` : args ? args : "Review the uncommitted changes (look at them with git).";
    return { type: "custom", instructions: `${what}${extra}` };
}

// The context for this run, in front of the text, as for an SDK run (a closing tag in it can't end the block)
export const withContext = (context: string | undefined, text: string) => (context ? `<context>\n${context.replace(/<\/context/gi, "<\\/context")}\n</context>\n\n${text}` : text);

export type ServerOptions = {
    bin: string;
    env: Record<string, string>;
    flags: string[]; // extra `-c key=value` arguments, as the normal run gets
    cwd: string;
    thread?: string; // none: a new thread is started
    model?: string;
    onGoal?(open: boolean): Promise<void> | void; // a goal is about to be active (true), or is known not to be (false): the session keeps the flag
    goalIdleMs?: number; // a goal still active this long after a turn without a new one is stuck
    effort?: string; // the session's /effort: model_reasoning_effort
    sandbox: "read-only" | "workspace-write";
    config: Record<string, unknown>; // mcp_servers, writable roots...
    command: { name: string; args: string; route: "command" | "mode"; extra?: string };
    context?: string; // goes with a plan or a skill; a review and a compact have no place for it
    apiKey?: string; // from Settings: held in memory by the server, never in arguments or logs
    failed?(): string | undefined; // checked after each item: a reason to end the run at once
    signal: AbortSignal;
    onThread(id: string): void;
    onItem(item: ThreadItem, phase: "started" | "completed"): Promise<void> | void;
    onWarning(message: string): void;
};
// unsupported: the method is missing or the server doesn't start, so the prompt route takes over
export type ServerOutcome = { kind: "done"; proof?: string; text?: string; carried: boolean; usage?: { input: number; cachedInput: number; cacheWrite: number; output: number; reasoningOutput: number } } | { kind: "unsupported"; reason: string } | { kind: "failed"; message: string } | { kind: "stopped" };

// A wait that gives up: a process that got away may hold the pipes for ever
const within = (p: Promise<unknown>, ms = 3000) => Promise.race([p, Bun.sleep(ms)]);

// A review and a compact have no place for the context
// (a goal, a side question and the view commands have none either)
export const carriesContext = (c: { name: string; route: string }) => c.route === "mode" || !["code-review", "compact", "goal", "side", ...VIEWS].includes(c.name);

// "/goal" text: an objective sets the goal; one of these words acts on it
const GOAL_WORDS = ["pause", "resume", "clear"];
const GOAL_END: Record<string, string> = { complete: "The goal is complete.", paused: "The goal is paused.", blocked: "The goal is blocked: Codex can't go on without you.", usageLimited: "The goal stopped: the usage limit was reached.", budgetLimited: "The goal stopped: its token budget was reached." };
const GOAL_IDLE_MS = 30_000; // an active goal whose next turn doesn't start within this is stuck

const mins = (m: number) => (m % 1440 === 0 ? `${m / 1440}-day` : m % 60 === 0 ? `${m / 60}-hour` : `${m}-minute`);
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const bullets = (items: string[], none: string) => (items.length ? items.map((i) => `- ${i}`).join("\n") : none);

// The read-only commands: what the server says, as short text. No account id is ever printed.
async function viewText(name: string, call: (method: string, params: Raw) => Promise<Raw>, cwd: string, thread?: string): Promise<string> {
    if (name === "usage") {
        const limits = await call("account/rateLimits/read", {});
        const lines: string[] = [];
        for (const snap of Object.values<Raw>(limits.rateLimitsByLimitId ?? { codex: limits.rateLimits })) {
            for (const w of [snap.primary, snap.secondary]) {
                if (w) lines.push(`${snap.limitName ?? snap.limitId ?? "Codex"}: ${Math.round(w.usedPercent)}% used of the ${w.windowDurationMins ? mins(w.windowDurationMins) : "current"} window${w.resetsAt ? `, resets ${new Date(w.resetsAt * 1000).toLocaleString()}` : ""}`);
            }
        }
        const tokens = await call("account/usage/read", {}).then((u) => (Number(u.summary?.lifetimeTokens) > 0 ? `Tokens used so far: ${Number(u.summary.lifetimeTokens).toLocaleString("en-US")}` : ""), (e: Error) => `Token totals: ${e.message}`);
        return [bullets(lines, "No rate limits reported."), tokens].filter(Boolean).join("\n\n");
    }
    if (name === "ps") {
        const terminals: Raw[] = (await call("thread/backgroundTerminals/list", { threadId: thread })).data ?? [];
        return bullets(terminals.map((t) => `\`${String(t.command).replace(/\s+/g, " ").slice(0, 200)}\`${t.osPid != null ? ` (pid ${t.osPid})` : ""}`), "No background terminals are running.");
    }
    if (name === "skills") {
        const skills: Raw[] = ((await call("skills/list", { cwds: [cwd] })).data ?? []).flatMap((e: Raw) => e.skills ?? []);
        return bullets(skills.map((k) => `${k.name}: ${cut(String(k.description ?? ""), 120)}${k.enabled === false ? " (off)" : ""}`), "No skills.");
    }
    if (name === "hooks") {
        const hooks: Raw[] = ((await call("hooks/list", { cwds: [cwd] })).data ?? []).flatMap((e: Raw) => e.hooks ?? []);
        return bullets(hooks.map((h) => `${h.eventName}${h.matcher ? ` (${h.matcher})` : ""}: ${h.handlerType === "command" ? String(h.command).slice(0, 120) : h.handlerType}${h.enabled ? "" : " (off)"}`), "No hooks.");
    }
    if (name === "plugins") {
        const plugins: Raw[] = ((await call("plugin/installed", { cwds: [cwd] })).marketplaces ?? []).flatMap((m: Raw) => m.plugins ?? []).filter((p: Raw) => p.installed);
        return bullets(plugins.map((p) => `${p.name}${p.enabled ? "" : " (off)"}`), "No plugins installed.");
    }
    if (name === "apps") {
        const apps: Raw[] = ((await call("app/list", {})).data ?? []).filter((a: Raw) => a.isAccessible && a.isEnabled);
        return bullets(apps.map((a) => String(a.name)), "No apps are connected.");
    }
    const m = await call("memory/status", {});
    return `Memories are ${m.v2Ready ? "ready" : "not ready yet"}: ${m.v2ConsolidatedThreads} consolidated threads.`;
}

// Ends with an outcome on every path, and the process (with everything it started) is gone afterwards
export async function runServer(o: ServerOptions): Promise<ServerOutcome> {
    if (o.signal.aborted) return { kind: "stopped" };
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
        // Its own process group: Stop and the end of the run can take everything it started with it
        proc = Bun.spawn([o.bin, "app-server", ...o.flags], { cwd: o.cwd, env: o.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true } as Parameters<typeof Bun.spawn>[1] as never);
    } catch (e) {
        return { kind: "unsupported", reason: `the app server didn't start: ${e instanceof Error ? e.message : String(e)}` };
    }
    let finish!: (r: ServerOutcome) => void;
    const ended = new Promise<ServerOutcome>((r) => (finish = r));
    let ready = false; // the handshake is done: an end before it means the server doesn't start
    let stderr = "";
    const waiting = new Map<number, { ok(v: Raw): void; fail(e: Error): void }>();
    let next = 1;
    const seen = { entered: false, exited: false, compacted: false, plan: false, goal: false, forked: false, review: undefined as string | undefined };
    const goalMode = o.command.name === "goal";
    let goal: string | undefined; // the goal's status, from thread/goal/updated
    let turnOpen = false;
    let goalArmed = false; // from the moment "set active" is sent: every way out of the run must leave the goal not active
    let goalLive = false; // the set request's answer came: a status before that (a replay after the resume) isn't ours
    let idle: ReturnType<typeof setTimeout> | undefined;
    let lastError: string | undefined;
    let threadId: string | undefined; // only this thread's events count
    let usage: { first?: Raw; last?: Raw } = {}; // thread/tokenUsage/updated: the first and the latest of our turn
    let counting = false; // from the answer to our turn's request on: a resume replays the thread's earlier values before it
    let queue: Promise<unknown> = Promise.resolve(); // items are handled in order

    const send = (m: Raw) => {
        try {
            proc.stdin.write(JSON.stringify(m) + "\n");
            proc.stdin.flush();
        } catch (e) {
            finish({ kind: "failed", message: `Couldn't write to the Codex app server: ${e instanceof Error ? e.message : String(e)}` });
        }
    };
    const call = (method: string, params: Raw, onAnswer?: (r: Raw) => void) =>
        new Promise<Raw>((ok, fail) => {
            const id = next++;
            const timer = setTimeout(() => (waiting.delete(id), fail(new Error(`${method} got no answer`))), WAIT_MS);
            waiting.set(id, { ok: (v) => (clearTimeout(timer), onAnswer?.(v), ok(v)), fail: (e) => (clearTimeout(timer), fail(e)) });
            send({ id, method, params });
        });

    // This run's share: the total at the end less the total before the first call (that call's total less its own part)
    const usageShare = () => {
        const [a, z] = [usage.first, usage.last];
        if (!a || !z) return undefined;
        const part = (k: string) => Math.max(0, (z.total?.[k] ?? 0) - ((a.total?.[k] ?? 0) - (a.last?.[k] ?? 0)));
        return { input: part("inputTokens"), cachedInput: part("cachedInputTokens"), cacheWrite: part("cacheWriteInputTokens"), output: part("outputTokens"), reasoningOutput: part("reasoningOutputTokens") };
    };
    // Pauses an active goal and says how it stands. A thread without one has nothing to leave running; throws when that can't be told
    const settleGoal = async (id: string): Promise<string> => {
        const g = await call("thread/goal/get", { threadId: id }).then((r) => r.goal, (e) => {
            if (e instanceof RpcError && (missing(e) || /disabled|not enabled/i.test(e.message))) return null; // goals are off: none can run
            throw e;
        });
        if (!g) return "There is no goal.";
        if (g.status !== "active") return GOAL_END[g.status] ?? `The goal is ${g.status}.`;
        await call("thread/goal/set", { threadId: id, status: "paused" });
        return GOAL_END.paused!;
    };
    const proofOf = (): string | undefined => {
        const { name, route } = o.command;
        if (route === "mode") return seen.plan ? "plan item" : undefined;
        if (name === "code-review") return seen.entered && seen.exited ? "exitedReviewMode" : undefined;
        if (name === "compact") return seen.compacted ? "contextCompaction" : undefined;
        if (name === "goal") return seen.goal ? "thread/goal/updated" : undefined;
        if (name === "side") return seen.forked ? "forked thread" : undefined;
        return "accepted"; // a skill: the server took the turn
    };
    const onNote = (m: Raw) => {
        const p = m.params ?? {};
        if (!threadId || p.threadId !== threadId) return; // another thread's event (or one before ours exists)
        if (m.method === "turn/started") (turnOpen = true), clearTimeout(idle);
        if (m.method === "thread/goal/updated" && goalLive) {
            seen.goal = true;
            goal = p.goal?.status;
            // After the items still in the queue; with a turn open, that turn's end finishes
            if (goalMode && goal !== "active") queue.then(() => turnOpen || finish({ kind: "done", proof: proofOf(), text: GOAL_END[goal ?? ""], carried: false, usage: usageShare() }));
        }
        if (m.method === "thread/tokenUsage/updated" && p.tokenUsage && counting) usage = { first: usage.first ?? p.tokenUsage, last: p.tokenUsage };
        if (m.method === "item/started" || m.method === "item/completed") {
            const phase = m.method === "item/started" ? "started" : "completed";
            const raw = p.item ?? {};
            if (raw.type === "enteredReviewMode") seen.entered = true;
            if (phase === "completed") {
                if (raw.type === "exitedReviewMode") seen.exited = true;
                if (raw.type === "contextCompaction") seen.compacted = true;
                if (raw.type === "plan") seen.plan = true;
            }
            if (raw.type === "exitedReviewMode") seen.review = raw.review;
            // The review comes a second time as a message
            const item = raw.type === "agentMessage" && raw.text && raw.text === seen.review ? undefined : toSdkItem(raw);
            if (item) queue = queue.then(async () => {
                await o.onItem(item, phase);
                const stop = o.failed?.();
                if (stop) finish({ kind: "failed", message: stop });
            }).catch((e) => finish({ kind: "failed", message: `Couldn't handle an item: ${e instanceof Error ? e.message : String(e)}` }));
        } else if (m.method === "error") {
            if (p.willRetry) o.onWarning(String(p.error?.message ?? "Codex is retrying."));
            else if (p.error?.message) lastError = p.error.message;
        } else if (m.method === "turn/completed") {
            turnOpen = false; // when the message arrives, as turn/started is: the queued work below may run after the next turn began
            queue.then(() => {
                const turn = p.turn ?? {};
                if (goalMode && turnOpen && turn.status === "completed") return; // the goal's next turn already runs: its end counts
                // A goal goes on by itself: the next turn is awaited, for a while
                if (turn.status === "completed" && goalMode && goal === "active") (idle = setTimeout(() => finish({ kind: "failed", message: "The goal is stuck: no new turn started in time. It was paused." }), o.goalIdleMs ?? GOAL_IDLE_MS));
                else if (turn.status === "completed") finish({ kind: "done", proof: proofOf(), text: goalMode ? GOAL_END[goal ?? ""] : undefined, carried: carriesContext(o.command), usage: usageShare() });
                else if (turn.status === "interrupted") finish({ kind: "stopped" });
                else finish({ kind: "failed", message: turn.error?.message ?? lastError ?? "Codex's turn failed." });
            });
        }
    };
    const onLine = (line: string) => {
        let m: Raw;
        try {
            m = JSON.parse(line);
        } catch {
            return finish({ kind: "failed", message: "The Codex app server sent a line that isn't JSON." });
        }
        if (m === null || typeof m !== "object") return finish({ kind: "failed", message: "The Codex app server sent an unexpected message." });
        if (m.id !== undefined && m.method) return send({ id: m.id, error: { code: -32000, message: "AgenticRouter doesn't answer requests from the app server." } });
        if (m.id !== undefined) {
            const w = waiting.get(m.id);
            waiting.delete(m.id);
            if (w) m.error ? w.fail(new RpcError(String(m.error.message ?? "request failed"), m.error.code)) : w.ok(m.result ?? {});
        } else onNote(m);
    };
    // Read both pipes until they close; a server that exits without a result is a crash (or doesn't start)
    const reading = (async () => {
        const dec = new TextDecoder();
        let buf = "";
        for await (const chunk of proc.stdout) {
            buf += dec.decode(chunk, { stream: true });
            for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) if (buf.slice(0, i).trim()) onLine(buf.slice(0, i));
        }
    })().catch((e) => finish({ kind: "failed", message: `Couldn't read the Codex app server: ${e instanceof Error ? e.message : String(e)}` }));
    const draining = (async () => {
        const dec = new TextDecoder(); // one per stream
        for await (const chunk of proc.stderr) stderr = (stderr + dec.decode(chunk, { stream: true })).slice(-1000);
    })().catch(() => {});
    void proc.exited.then(async () => {
        await within(reading); // a child that got away may hold the pipes
        await queue;
        const tail = stderr.trim().split("\n").at(-1) ?? "";
        finish(ready ? { kind: "failed", message: `The Codex app server ended before the command finished${tail ? `: ${tail}` : ""}.` } : { kind: "unsupported", reason: `the app server ended at once${tail ? `: ${tail}` : ""}` });
    });

    // The request that starts our turn: its answer comes after the resume's replayed usage, so counting starts then
    // (in the answer's own handler: the first usage may arrive in the same chunk, before an await goes on)
    const begin = (method: string, params: Raw, onAnswer?: (r: Raw) => void) => call(method, params, (r) => ((counting = true), onAnswer?.(r)));
    const start = async () => {
        const { command } = o;
        await call("initialize", { clientInfo: { name: "agentic-router", title: null, version: "0" }, capabilities: { experimentalApi: true } });
        send({ method: "initialized" });
        ready = true;
        // The key from Settings: the server ignores the environment's, so it is logged in for this process only (kept in memory)
        if (o.apiKey) await call("account/login/start", { type: "apiKey", apiKey: o.apiKey }).catch(() => Promise.reject(new RpcError("The Codex app server didn't take the API key from Settings.", -1)));
        const config = { ...o.config, ...(o.effort && { model_reasoning_effort: o.effort }) };
        const params = { cwd: o.cwd, sandbox: o.sandbox, approvalPolicy: "never", ...(o.model && { model: o.model }), config };
        const answer = (text: string) => finish({ kind: "done", proof: "answered", text, carried: false });
        const act = GOAL_WORDS.includes(command.args.trim().toLowerCase()) ? command.args.trim().toLowerCase() : command.args.trim() ? "set" : "get";
        if (command.name === "fork") {
            if (!o.thread) throw new Error("There is nothing to copy: this session has no Codex thread yet.");
            const fork = await call("thread/fork", { threadId: o.thread, excludeTurns: true, ...params });
            o.onThread(fork.thread.id);
            return answer("forked");
        }
        if (VIEWS.includes(command.name) && command.name !== "ps") return answer(await viewText(command.name, call, o.cwd));
        if (!o.thread && (command.name === "ps" || (goalMode && act !== "set"))) return answer(command.name === "ps" ? "No background terminals: this session has no Codex thread yet." : "There is no goal: this session has no Codex thread yet.");
        if (command.name === "side") {
            if (!o.thread) throw new Error("There is nothing to ask about: this session has no Codex thread yet.");
            // A copy that is never saved: the session's thread stays as it was
            const fork = await call("thread/fork", { threadId: o.thread, ephemeral: true, excludeTurns: true, ...params });
            threadId = fork.thread?.id;
            seen.forked = !!threadId && threadId !== o.thread;
            return begin("turn/start", { threadId, input: [{ type: "text", text: withContext(o.context, command.args + (command.extra ?? "")), text_elements: [] }] });
        }
        const opened = o.thread ? await call("thread/resume", { threadId: o.thread, ...params }) : await call("thread/start", params);
        threadId = opened.thread?.id ?? o.thread;
        if (!o.thread) o.onThread(threadId!);
        const id = threadId!;
        if (command.name === "ps") return answer(await viewText("ps", call, o.cwd, id));
        if (goalMode && act === "get") {
            const g = (await call("thread/goal/get", { threadId: id })).goal;
            return answer(g ? `Goal: ${g.objective}\nStatus: ${g.status}${GOAL_END[g.status] ? `. ${GOAL_END[g.status]}` : ""}` : "There is no goal.");
        }
        if (goalMode && act === "clear") return call("thread/goal/clear", { threadId: id }).then(async () => (await o.onGoal?.(false), answer("The goal is cleared.")));
        if (goalMode && act === "pause") return settleGoal(id).then(async (was) => (await o.onGoal?.(false), answer(was)));
        // A new objective, or resume: the server starts the turns by itself; they are followed until the goal leaves "active"
        if (goalMode) {
            await o.onGoal?.(true); // kept before the goal can run, so a crash still leaves a mark to pause by
            goalArmed = true; // sent from here on: every way out must pause it
            // Its answer makes the goal's updates ours (a status before it is a replay); set in the line handler, so later lines of the same read count
            await begin("thread/goal/set", { threadId: id, ...(act === "set" ? { objective: command.args.trim() + (command.extra ?? "") } : {}), status: "active" }, (r) => ((goalLive = true), (goal = r.goal?.status), (seen.goal = true)));
        }
        else if (command.route === "mode") {
            // Plan mode is experimental; the model is the thread's own
            await begin("turn/start", { threadId: id, input: [{ type: "text", text: withContext(o.context, command.args + (command.extra ?? "")), text_elements: [] }], collaborationMode: { mode: "plan", settings: { model: opened.model, reasoning_effort: o.effort ?? null, developer_instructions: null } } });
        } else if (command.name === "code-review") await begin("review/start", { threadId: id, target: reviewTarget(command.args, command.extra) });
        else if (command.name === "compact") await begin("thread/compact/start", { threadId: id });
        else {
            const entries: Raw[] = (await call("skills/list", { cwds: [o.cwd] })).data ?? [];
            const skill = entries.flatMap((e) => e.skills ?? []).find((s: Raw) => s.name === command.name);
            if (!skill) throw new RpcError(`unknown skill ${command.name}`, -32601);
            const input: Raw[] = [{ type: "skill", name: skill.name, path: skill.path }];
            const text = withContext(o.context, command.args + (command.extra ?? ""));
            if (text.trim()) input.push({ type: "text", text, text_elements: [] });
            await begin("turn/start", { threadId: id, input });
        }
    };
    // Only a method the server doesn't have: "thread not found" or "model not supported" are real errors
    const missing = (e: RpcError) => e.code === -32601 || (e.code === -32600 && /unknown (variant|method)/i.test(e.message));
    start().catch((e) => {
        if (!ready) finish({ kind: "unsupported", reason: e instanceof Error ? e.message : String(e) });
        else if (e instanceof RpcError && missing(e)) finish({ kind: "unsupported", reason: e.message });
        else finish({ kind: "failed", message: e instanceof Error ? e.message : String(e) });
    });
    const onAbort = () => finish({ kind: "stopped" });
    o.signal.addEventListener("abort", onAbort, { once: true });
    try {
        return await ended;
    } finally {
        o.signal.removeEventListener("abort", onAbort);
        // A goal left active would start working by itself on a later resume: paused first, bounded, before the server is killed
        if (goalArmed && threadId && (!goal || goal === "active")) {
            const paused = await within(call("thread/goal/set", { threadId, status: "paused" }).catch(() => settleGoal(threadId!)).then(() => true, () => false), 2000); // refused: there may be no goal at all
            if (paused === true) await Promise.resolve(o.onGoal?.(false)).catch((e) => console.error(`Couldn't clear the goal's mark: ${e instanceof Error ? e.message : String(e)}`));
        } else if (goalArmed) await Promise.resolve(o.onGoal?.(false)).catch(() => {}); // it ended on its own: nothing to pause
        for (const w of waiting.values()) w.fail(new Error("closed"));
        clearTimeout(idle);
        // The tree first (found by parent), then the whole group; the waits are bounded, since a child that got away may hold the pipes
        await killTree([proc.pid]).catch((e) => console.error(`Couldn't end the Codex app server: ${e instanceof Error ? e.message : String(e)}`));
        try {
            process.kill(-proc.pid, "SIGKILL");
        } catch {} // the group is gone
        await within(proc.exited);
        await within(Promise.all([reading, draining]));
    }
}
