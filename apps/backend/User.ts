import WebSocket from "ws";
import { uuid } from "uuidv4";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
    AddMessageSchema,
    CreateSessionSchema,
    CreateWorkspaceSchema,
    DeleteSessionSchema,
    DeleteWorkspaceSchema,
    RenameSessionSchema,
    StopRunSchema,
    PermissionResponseSchema,
    ListSkillsSchema,
    UpdateSessionToolsSchema,
    CreateSkillSchema,
    CreateIntegrationSchema,
    IntegrationIdSchema,
    UpdateSettingsSchema,
    VerifyProviderSchema,
    ListStepsSchema,
    UndoSchema,
    RedoSchema,
    SwitchAgentSchema,
    CompactSessionSchema,
    SessionInfoSchema,
    continuable,
    parseCommand,
    type AgentId,
    type Integration,
    type IntegrationConfig,
    type SkillInfo,
    type IncomingMessgageType,
    type Message,
    type OutgoingMessageType,
    type PermissionRequest,
    type Task,
    type ToolUse,
} from "commons/types";
import { IntegrationModel, SessionModel, WorkspaceModel } from "db/client";
import {
    createPolicy,
    isInside,
    getAdapter,
    realPath,
    requireAvailable,
    unsafeWorkspace,
    type AgentAdapter,
    type EditMode,
    type RunIntegration,
    type RunResult,
    type ToolCall,
} from "./adapters";
import {
    getSettings,
    PROVIDERS,
    toClientSettings,
    updateSettings,
} from "./settings";
import { buildContext, buildHandoff, dirsFor, readMemoryFiles, readSteps, ROOT } from "./store";
import { DIFF_LIMIT, dropSession, openRepo, snapshot, snapshotDiff, workingDiff } from "./history";
import { latestChangedTask, listPaths, listSteps, previewUndo, redo, sessionState, startTask, undo, type StoredTask, type TaskRun } from "./tasks";

type IntegrationDoc = {
    _id: unknown;
    name: string;
    trusted: boolean;
    config: unknown;
};

const toRunIntegration = (i: IntegrationDoc): RunIntegration => ({
    name: i.name,
    trusted: i.trusted,
    config: i.config as IntegrationConfig,
});

// What the browser sees: never the env/header values, which are usually API keys
function toClientIntegration(i: IntegrationDoc): Integration {
    const c = i.config as IntegrationConfig;
    return {
        id: String(i._id),
        name: i.name,
        kind: c.kind,
        trusted: i.trusted,
        summary:
            c.kind === "stdio"
                ? [c.command, ...c.args].join(" ")
                : c.kind === "plugin"
                  ? c.path
                  : c.url,
        // ?? {}: records saved before the schema kept empty objects have no env/headers
        secretKeys: Object.keys(
            (c.kind === "stdio"
                ? c.env
                : c.kind === "plugin"
                  ? {}
                  : c.headers) ?? {},
        ),
    };
}

export async function listIntegrations(): Promise<Integration[]> {
    const all = await IntegrationModel.find().sort({ createdAt: 1 });
    return all.map(toClientIntegration);
}

// Skills the session's agent sees in its workspace, including enabled plugins' skills
async function loadSkills(sessionId: string): Promise<SkillInfo[]> {
    const session = await SessionModel.findById(sessionId);
    if (!session)
        throw new Error("Session not found. It may have been deleted.");
    const workspace = await WorkspaceModel.findById(session.workspace);
    if (!workspace)
        throw new Error("This session's workspace no longer exists.");
    const adapter = getAdapter(session.agent as AgentId);
    if (!adapter.capabilities.skills) return [];
    const integrations = await IntegrationModel.find({
        _id: { $in: session.integrations },
    });
    return adapter.listCommands(
        workspace.path,
        integrations.map(toRunIntegration),
    );
}

// Sessions with an agent run in progress -> the controller that stops it. Shared across connections.
// ponytail: in-memory, so it only works with a single backend process
const runningSessions = new Map<string, AbortController>();

// Workspaces where an undo or redo is working: no run may start there meanwhile
// ponytail: in-memory, so it only works with a single backend process
const busyWorkspaces = new Set<string>();

// Runs fn with the workspace held, if it isn't held already and none of the `watch` sessions is running
async function holdWorkspace<T>(
    workspaceId: string,
    watch: string[],
    fn: () => Promise<T>,
    running = "Wait for the running task in this project to finish first.",
): Promise<T> {
    // No await from here to the claim: a run can't slip in between
    if (busyWorkspaces.has(workspaceId)) throw new Error("An undo is in progress. Try again in a moment.");
    if (watch.some((id) => runningSessions.has(id))) throw new Error(running);
    busyWorkspaces.add(workspaceId);
    try {
        return await fn();
    } finally {
        busyWorkspaces.delete(workspaceId);
    }
}

// Undo, redo and preview: holds the session's workspace, refusing if any session of it is running
async function holdSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const session = await SessionModel.findById(sessionId).select("workspace");
    if (!session) throw new Error("Session not found. It may have been deleted.");
    const workspaceId = String(session.workspace);
    const ids = (await SessionModel.distinct("_id", { workspace: workspaceId })).map(String);
    return holdWorkspace(workspaceId, ids, fn);
}

// Every open connection: a run's end and its approval cards go to all of them, not only the tab that started it
// ponytail: in-memory, so it only works with a single backend process
const connected = new Set<User>();

// With no tab left nobody can answer a card, so deny them rather than leave runs paused forever.
// ponytail: after a grace period, so a reload (old socket closes, new one connects) keeps its cards: 30 seconds
let graceTimer: ReturnType<typeof setTimeout> | undefined;
function startGrace() {
    clearTimeout(graceTimer);
    graceTimer = setTimeout(() => {
        if (!connected.size) for (const p of [...pendingApprovals.values()]) p.answer(false);
    }, 30_000);
    graceTimer.unref();
}

// Tool calls waiting for the user's approve/deny, by requestId. Any tab can answer.
const pendingApprovals = new Map<
    string,
    { sessionId: string; request: PermissionRequest; answer: (allow: boolean) => void }
>();

// For a tab that connects while a run waits: the cards it missed
export const pendingRequests = (): OutgoingMessageType[] =>
    [...pendingApprovals.values()].map(({ sessionId, request }) => ({ type: "permission-request", payload: { sessionId, request } }));

// First validation issue as a readable sentence, e.g. "Invalid add-message request: Message can't be empty"
function invalid(type: string, error: { issues: { message: string }[] }) {
    return new Error(
        `Invalid ${type} request: ${error.issues[0]?.message ?? "bad payload"}`,
    );
}

const firstLine = (s: string) => s.split("\n")[0] ?? "";

// Only ever called with paths from dirsFor
async function removeDir(path: string) {
    await rm(path, { recursive: true, force: true }).catch((e) =>
        console.error(`Couldn't delete ${path}:`, e),
    );
}

// The continued task, then the one it continued, and so on back to the first; a loop in the data ends the walk
function chainOf(tasks: Task[], from: Task): Task[] {
    const chain: Task[] = [];
    for (let t: Task | undefined = from; t && !chain.includes(t); t = t.continues ? tasks.find((x) => x.n === t!.continues) : undefined) chain.push(t);
    return chain;
}

// The first task's prompt, and what the user typed along with each Continue (oldest first)
function originalPrompt(chain: Task[], conversation: Message[]): { prompt: string; added: string[] } {
    const added = chain
        .filter((t) => t.continues)
        .map((t) => conversation.find((m) => m.id === t.messageId)?.payload.message.trim() ?? "")
        .filter((text) => text && text !== "Continue")
        .reverse();
    return { prompt: chain[chain.length - 1]!.prompt, added };
}

// What the user typed after the command; a message without the command word counts as the argument itself
const argOf = (message: string, command: string) => {
    const p = parseCommand(message);
    return p?.name === command ? p.arg : message.trim();
};

const planPrompt = (task: string) =>
    `Make a plan for this task. Change no files and run no commands. Write the complete plan: the steps, the files involved and the risks. Then stop.\n\nTask: ${task}`;

const REVIEW_PROMPT =
    "Review these uncommitted changes. Change no files. Report real problems only: bugs, security, data loss, broken behavior. For each: file and line, what goes wrong, and a fix, most serious first. Read surrounding files when you need context. If you find nothing, say so.";

function reviewPrompt(focus: string, found: { diff: string; files: string[]; leftOut?: string[]; unreadable?: string[] }): string {
    const big = found.diff.length > DIFF_LIMIT;
    // ponytail: 300 names at most; the agent can list the rest itself
    const list = `${found.files.slice(0, 300).join("\n")}${found.files.length > 300 ? `\nand ${found.files.length - 300} more` : ""}`;
    return (
        REVIEW_PROMPT +
        (focus ? `\n\nFocus on: ${focus}` : "") +
        "\n\n" +
        (big ? `The diff is too large to include. Read these files:\n${list}` : found.diff.trim() ? found.diff : `The changes have no text diff. Changed files:\n${list}`) +
        (found.leftOut ?? []).map((f) => `\nLeft out because it was renamed from an environment file: ${f}`).join("") +
        (found.unreadable ?? []).map((f) => `\nLeft out because it couldn't be read: ${f}`).join("")
    );
}

// Text for a code span: one line, no backticks
const inline = (s: string, max = 200) => "`" + s.replace(/\s+/g, " ").replace(/`/g, "'").trim().slice(0, max) + "`";

// A damaged document (e.g. threads: null) counts as empty
const plainRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

const SHARED = new Set<string>(["workspace-created", "workspace-deleted", "session-deleted", "session-renamed", "session-updated"]);

export class User {
    public id: string;
    private socket: WebSocket;

    constructor(socket: WebSocket) {
        this.id = uuid();
        this.socket = socket;
        connected.add(this);
        clearTimeout(graceTimer);
    }

    // Until the first state is sent (see release), messages wait here so they can't be overtaken by an older init
    private held: OutgoingMessageType[] | null = [];

    // Sends the opening state, then whatever came in while it was being read
    release(first?: OutgoingMessageType) {
        const queued = this.held ?? [];
        this.held = null;
        if (first) this.sendMessage(first);
        for (const m of queued) this.sendMessage(m);
    }

    // The socket closed
    close() {
        connected.delete(this);
        if (!connected.size) startGrace();
    }

    // To every open tab; `except` gets the same message as the answer to its own request
    private broadcast(payload: OutgoingMessageType, except?: User) {
        for (const u of connected) if (u !== except) u.sendMessage(payload);
    }

    async sendMessage(payload: OutgoingMessageType) {
        // The client may disconnect mid agent run; the result is still saved to the db
        if (this.held) return void this.held.push(payload);
        if (this.socket.readyState !== WebSocket.OPEN) return;
        this.socket.send(JSON.stringify(payload));
    }

    // Results that every tab needs; the tab that asked gets its copy as the answer
    async handleIncomingMessage(msg: IncomingMessgageType): Promise<OutgoingMessageType> {
        const r = await this.handle(msg);
        if (r.type === "session-created") this.broadcast({ ...r, payload: { ...r.payload, fromOtherTab: true } }, this);
        else if (SHARED.has(r.type)) this.broadcast(r, this);
        return r;
    }

    private async handle(
        msg: IncomingMessgageType,
    ): Promise<OutgoingMessageType> {
        if (msg.type === "create-workspace") {
            const { success, data, error } = CreateWorkspaceSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            // Normalizes trailing slashes and ".." so the same folder can't be added twice
            const info = await stat(resolve(data.path)).catch(() => null);
            if (!info?.isDirectory()) {
                throw new Error(`Folder not found: ${resolve(data.path)}`);
            }
            const unsafe = await unsafeWorkspace(data.path);
            if (unsafe) throw new Error(unsafe);
            // Canonical path (symlinks, case, "..", trailing slash), so the sandbox root
            // and the duplicate check can't be fooled by another spelling
            const path = await realPath(data.path);
            if (await WorkspaceModel.exists({ path })) {
                throw new Error(`Workspace already added: ${path}`);
            }

            // Last folder name; resolve() already stripped any trailing slash
            const name = path.split("/").pop();
            if (!name) {
                throw new Error(`Can't use the root folder as a workspace`);
            }

            const workspace = await WorkspaceModel.create({
                path,
                name,
                createdAt: new Date(),
            });

            return {
                type: "workspace-created",
                payload: {
                    id: workspace._id.toString(),
                    path: workspace.path,
                    name: workspace.name,
                },
            };
        } else if (msg.type === "create-session") {
            const { success, data, error } = CreateSessionSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            if (!(await WorkspaceModel.exists({ _id: data.workspaceId }))) {
                throw new Error(
                    "Workspace not found. It may have been deleted.",
                );
            }
            // Throws e.g. "Codex support isn't implemented yet." for agents that can't run
            await requireAvailable(data.agent);

            const session = await SessionModel.create({
                workspace: data.workspaceId,
                agent: data.agent,
                conversation: [],
            });

            return {
                type: "session-created",
                payload: {
                    id: session._id.toString(),
                    workspaceId: data.workspaceId,
                    agent: data.agent,
                },
            };
        } else if (msg.type === "add-message") {
            const { success, data, error } = AddMessageSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            // A refused Continue or command comes back without a sessionId: with one the UI would end a task that is running
            const refuse = (text: string): OutgoingMessageType => {
                if (!data.continues && !data.command) throw new Error(text);
                return { type: "error", payload: { message: text } };
            };
            if (runningSessions.has(data.sessionId)) {
                return refuse(
                    "The agent is still working on this session. Wait for it to finish.",
                );
            }
            // Claimed before the first await: two quick sends can't both pass the check.
            // stop-run uses this controller too, so a Stop before the agent starts still works.
            const controller = new AbortController();
            runningSessions.set(data.sessionId, controller);
            const started = { task: false }; // set once the task exists and other tabs may know of it
            try {
                const session = await SessionModel.findById(data.sessionId);
                if (!session) {
                    throw new Error(
                        "Session not found. It may have been deleted.",
                    );
                }
                const agent = session.agent as AgentId;
                // A tab that hasn't seen a switch would send the old provider's mode and model
                if (data.agent && data.agent !== agent) {
                    await this.sendSessionState(data.sessionId);
                    return {
                        type: "error",
                        payload: { message: `This session now uses ${getAdapter(agent).name}. Check the mode and send again.`, code: "agent-changed" },
                    };
                }

                // Re-checked per message: the agent may have been uninstalled since
                const adapter = await requireAvailable(agent);

                const workspace = await WorkspaceModel.findById(
                    session.workspace,
                );
                if (!workspace) {
                    throw new Error(
                        "This session's workspace no longer exists.",
                    );
                }
                // Held by an undo or redo (which refuse while we are in runningSessions)
                if (busyWorkspaces.has(String(workspace._id))) {
                    return refuse("An undo is in progress. Try again in a moment.");
                }
                // The server decides what can be continued, not the browser
                const tasks = session.tasks as Task[];
                const continued = data.continues ? tasks.find((t) => t.n === data.continues) : undefined;
                if (data.continues && (!continued || continuable(tasks)?.n !== continued.n)) {
                    return refuse("That task can't be continued.");
                }
                // Continuing runs the same command again, so an interrupted review or plan never turns into edits
                if (continued && data.command && data.command !== continued.command) {
                    return refuse("That task can't be continued with a different command.");
                }
                const command = continued ? continued.command : data.command;
                if (command && !adapter.capabilities.modes.includes("plan")) {
                    return refuse(`${adapter.name} can't run /${command}: it has no read-only mode.`);
                }
                // The server decides: whatever mode the browser sent, a command never edits
                const mode: EditMode = command ? "plan" : (data.mode ?? "default");
                // Without this agents fail with misleading errors (Claude: "binary failed to launch (ENOENT)")
                const folder = await stat(workspace.path).catch(() => null);
                if (!folder?.isDirectory()) {
                    throw new Error(
                        `The workspace folder no longer exists: ${workspace.path}`,
                    );
                }
                // Also re-checked here: workspaces added before the sandbox existed (e.g. a home folder)
                const unsafe = await unsafeWorkspace(workspace.path);
                if (unsafe) {
                    throw new Error(
                        `${unsafe} Remove this workspace and add a project folder.`,
                    );
                }
                // What the agent is asked, before a task starts: "no changes" must not leave a task behind
                const chain = continued && chainOf(tasks, continued);
                const original = chain && originalPrompt(chain, session.conversation as Message[]);
                let commandPrompt: string | undefined;
                if (command === "plan") {
                    const task = argOf(original?.prompt ?? data.message, "plan");
                    if (!task) throw new Error("Give the plan a task: /plan <task>");
                    commandPrompt = planPrompt(task);
                } else if (command === "code-review") {
                    const found = await this.reviewDiff(session, workspace);
                    if (!found) throw new Error("There are no uncommitted changes to review.");
                    commandPrompt = reviewPrompt(argOf(original?.prompt ?? data.message, "code-review"), found);
                }
                if (commandPrompt && continued) {
                    // what the user added to the continuation, besides the default "Continue"
                    const added = [...original!.added, data.message === "Continue" ? "" : data.message].filter(Boolean);
                    commandPrompt += added.map((text) => `\n\nThe user added: ${text}`).join("");
                }
                const integrations = await IntegrationModel.find({
                    _id: { $in: session.integrations },
                });
                const settings = await getSettings();

                // A continued task keeps the first task's prompt, so lists don't show "Continue" over and over
                const message = {
                    id: crypto.randomUUID(),
                    role: "user" as const,
                    payload: { message: data.message },
                };
                // Throws if the base snapshot fails: the task doesn't start
                const run = await startTask({
                    sessionId: data.sessionId,
                    workspace: {
                        id: String(workspace._id),
                        name: workspace.name,
                        path: workspace.path,
                    },
                    agent,
                    prompt: original?.prompt ?? data.message,
                    messageId: message.id,
                    continues: continued?.n,
                    command,
                    // No sessionId: the UI would take it as the end of the running task
                    warn: (text) =>
                        this.sendMessage({
                            type: "error",
                            payload: { message: text },
                        }),
                });
                started.task = true;
                try {
                    await SessionModel.updateOne(
                        { _id: data.sessionId },
                        { $push: { conversation: message } },
                    );
                } catch (e) {
                    // The task already started: close it, or it stays "running" until a restart
                    await run
                        .finish(
                            {
                                type: "error",
                                message: firstLine(
                                    e instanceof Error ? e.message : String(e),
                                ),
                            },
                            "",
                        )
                        .catch((err) =>
                            console.error("Couldn't finish the task:", err),
                        );
                    // The browser has to see the interrupted task
                    await this.sendSessionState(data.sessionId);
                    throw e;
                }
                // Ack the user message now, so it shows before the agent's reply
                this.broadcast({
                    type: "message-added",
                    payload: { sessionId: data.sessionId, message },
                });
                await this.sendSessionState(data.sessionId);

                let reply: Message;
                let note: string | undefined;
                const adapterStarted = { value: false };
                let planned: string | undefined;
                try {
                    // Built from the session as it was before this message's task was added
                    const memoryDir = await realPath(run.dirs.memory);
                    // Each provider is told once; see markDelivered
                    const told = Array.isArray(session.noteSeenBy) ? session.noteSeenBy : [];
                    note = session.pendingNote && !told.includes(agent) ? session.pendingNote : undefined;
                    const context = await this.contextFor(session, agent, run.dirs, memoryDir, note, mode === "plan", chain);
                    reply = await this.runAgent(
                        adapter,
                        data.sessionId,
                        run,
                        {
                            prompt: commandPrompt ?? (continued
                                ? `Continue this interrupted task from where it stopped: ${original!.prompt}` +
                                  original!.added.map((text) => `\n\nThe user added: ${text}`).join("") +
                                  (continued.reason ? `\n\nIt stopped because: ${continued.reason}` : "") +
                                  (data.message === "Continue" ? "" : `\n\n${data.message}`)
                                : data.message),
                            cwd: workspace.path,
                            resume: session.threads?.[agent] ?? undefined,
                            model: data.model,
                            mode,
                            // empty = every discovered skill (the agent's default)
                            skills: session.skills.length
                                ? session.skills
                                : undefined,
                            integrations: adapter.capabilities.integrations
                                ? integrations.map(toRunIntegration)
                                : [],
                            limits: {
                                maxTurns: settings.limits.maxTurns ?? undefined,
                                maxBudgetUsd:
                                    settings.limits.maxBudgetUsd ?? undefined,
                            },
                            context,
                            memoryDir,
                            started: adapterStarted,
                            // /plan records the plan and stops; a review has no plan to keep
                            onPlan: command === "plan" ? (plan) => void (planned = plan.trim() || planned) : command ? () => {} : undefined,
                        },
                        controller,
                    );
                    if (command === "plan") reply = await this.savePlan(reply, planned, run, agent);
                } catch (e) {
                    // runAgent shouldn't throw; the task must still be closed if it does
                    console.error("runAgent failed:", e);
                    reply = {
                        id: crypto.randomUUID(),
                        role: "assistant",
                        payload: {
                            type: "error",
                            message: `The agent crashed: ${firstLine(e instanceof Error ? e.message : String(e))}`,
                            tools: [],
                        },
                    };
                }

                // A failure here must not lose the reply
                try {
                    await run.finish(
                        {
                            type:
                                "type" in reply.payload
                                    ? (reply.payload.type ?? "result")
                                    : "result",
                            message: reply.payload.message,
                        },
                        reply.payload.message,
                    );
                } catch (e) {
                    console.error("Couldn't finish the task:", e);
                }
                // Delivered: the adapter really ran and ended with a result or a stop
                if (adapterStarted.value && "type" in reply.payload && reply.payload.type !== "error") {
                    await this.markDelivered(data.sessionId, agent, run.n, note).catch((e) => console.error("Couldn't record what the agent was told:", e));
                }
                // matchedCount is 0 if the session was deleted mid-run; nothing to save then
                await SessionModel.updateOne(
                    { _id: data.sessionId },
                    { $push: { conversation: reply } },
                );
                await this.sendSessionState(data.sessionId);

                // Returned to this tab; every other tab gets it here
                const done: OutgoingMessageType = { type: "assistant-message", payload: { sessionId: data.sessionId, message: reply } };
                this.broadcast(done, this);
                return done;
            } catch (e) {
                // Tabs that saw the task start must see it end, whatever the reason
                if (started.task) {
                    await this.sendSessionState(data.sessionId);
                    this.broadcast({ type: "error", payload: { message: e instanceof Error ? e.message : String(e), sessionId: data.sessionId } }, this);
                }
                throw e;
            } finally {
                runningSessions.delete(data.sessionId);
            }
        } else if (msg.type === "switch-agent") {
            return this.switchAgent(msg);
        } else if (msg.type === "compact-session") {
            return this.compactSession(msg);
        } else if (msg.type === "session-info") {
            return this.sessionInfo(msg);
        } else if (msg.type === "delete-workspace") {
            const { success, data, error } = DeleteWorkspaceSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const sessionIds = await SessionModel.distinct("_id", {
                workspace: data.workspaceId,
            });
            // Held, so no undo works on the snapshots while they're deleted
            await holdWorkspace(
                data.workspaceId,
                sessionIds.map(String),
                async () => {
                    const workspace = await WorkspaceModel.findById(
                        data.workspaceId,
                    );
                    const result = await WorkspaceModel.deleteOne({
                        _id: data.workspaceId,
                    });
                    if (result.deletedCount === 0) {
                        throw new Error(
                            "Workspace not found. It may have been deleted.",
                        );
                    }
                    // A session can't exist without its workspace
                    await SessionModel.deleteMany({
                        workspace: data.workspaceId,
                    });
                    // The records are gone, so a failed folder delete is only logged
                    if (workspace) {
                        const ws = {
                            id: String(workspace._id),
                            name: workspace.name,
                        };
                        const first = dirsFor(ws, "");
                        await removeDir(first.memory);
                        await removeDir(first.history);
                        for (const id of sessionIds) {
                            await removeDir(dirsFor(ws, String(id)).session);
                        }
                    }
                },
                "The agent is still working in this workspace. Wait for it to finish before deleting.",
            );

            return {
                type: "workspace-deleted",
                payload: { id: data.workspaceId },
            };
        } else if (msg.type === "delete-session") {
            const { success, data, error } = DeleteSessionSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const doomed = await SessionModel.findById(data.sessionId).select(
                "workspace",
            );
            const workspace = doomed
                ? await WorkspaceModel.findById(doomed.workspace)
                : null;
            // Held, so no undo works on the snapshots while they're dropped. Only this session's own run
            // blocks it: other sessions of the project may keep running.
            await holdWorkspace(
                String(doomed?.workspace),
                [data.sessionId],
                async () => {
                    const result = await SessionModel.deleteOne({
                        _id: data.sessionId,
                    });
                    if (result.deletedCount === 0) {
                        throw new Error(
                            "Session not found. It may have been deleted.",
                        );
                    }
                    if (workspace) {
                        const dirs = dirsFor(
                            { id: String(workspace._id), name: workspace.name },
                            data.sessionId,
                        );
                        await removeDir(dirs.session);
                        await dropSession(dirs.history, data.sessionId).catch(
                            (e) =>
                                console.error(
                                    "Couldn't drop the session's snapshots:",
                                    e,
                                ),
                        );
                    }
                },
                "The agent is still working on this session. Wait for it to finish before deleting.",
            );

            return {
                type: "session-deleted",
                payload: { id: data.sessionId },
            };
        } else if (msg.type === "rename-session") {
            const { success, data, error } = RenameSessionSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const result = await SessionModel.updateOne(
                { _id: data.sessionId },
                { name: data.name },
            );
            if (result.matchedCount === 0) {
                throw new Error("Session not found. It may have been deleted.");
            }

            return {
                type: "session-renamed",
                payload: { id: data.sessionId, name: data.name },
            };
        } else if (msg.type === "permission-response") {
            const { success, data, error } = PermissionResponseSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const pending = pendingApprovals.get(data.requestId);
            if (!pending) {
                throw new Error(
                    "This request was already answered or the run has ended.",
                );
            }
            pending.answer(data.allow); // resumes the paused run
            return {
                type: "permission-resolved",
                payload: {
                    sessionId: pending.sessionId,
                    requestId: data.requestId,
                },
            };
        } else if (msg.type === "stop-run") {
            const { success, data, error } = StopRunSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const controller = runningSessions.get(data.sessionId);
            if (!controller) {
                throw new Error("The agent isn't running on this session.");
            }
            // The run's own add-message handler then saves and sends the "stopped" reply
            controller.abort();

            return {
                type: "stop-requested",
                payload: { sessionId: data.sessionId },
            };
        } else if (
            msg.type === "list-steps" ||
            msg.type === "undo-preview" ||
            msg.type === "undo" ||
            msg.type === "redo"
        ) {
            return this.handleUndoMessage(msg);
        } else if (msg.type === "list-skills") {
            const { success, data, error } = ListSkillsSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            return {
                type: "skills",
                payload: {
                    sessionId: data.sessionId,
                    skills: await loadSkills(data.sessionId),
                },
            };
        } else if (msg.type === "update-session-tools") {
            const { success, data, error } = UpdateSessionToolsSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            // Drop ids of integrations that were deleted meanwhile
            const existing = await IntegrationModel.distinct("_id", {
                _id: { $in: data.integrations },
            });
            const skills = [...new Set(data.skills)];
            const integrations = existing.map(String);
            const result = await SessionModel.updateOne(
                { _id: data.sessionId },
                { skills, integrations },
            );
            if (result.matchedCount === 0) {
                throw new Error("Session not found. It may have been deleted.");
            }

            return {
                type: "session-tools-updated",
                payload: { id: data.sessionId, skills, integrations },
            };
        } else if (msg.type === "create-skill") {
            const { success, data, error } = CreateSkillSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const session = await SessionModel.findById(data.sessionId);
            if (!session) {
                throw new Error("Session not found. It may have been deleted.");
            }
            const workspace = await WorkspaceModel.findById(session.workspace);
            if (!workspace) {
                throw new Error("This session's workspace no longer exists.");
            }

            // The session's agent's own project-skill folder (Claude: .claude/skills,
            // Codex: .agents/skills), so it also works in that agent's own CLI
            const adapter = getAdapter(session.agent as AgentId);
            if (!adapter.capabilities.skills) {
                throw new Error(`${adapter.name} doesn't support skills.`);
            }
            const dir = adapter.skillDir(workspace.path, data.name);
            const file = join(dir, "SKILL.md");
            if (await stat(file).catch(() => null)) {
                throw new Error(
                    `A skill named "${data.name}" already exists in this workspace.`,
                );
            }
            await mkdir(dir, { recursive: true });
            // JSON strings are valid YAML, so the description can't break the frontmatter
            await writeFile(
                file,
                `---\nname: ${data.name}\ndescription: ${JSON.stringify(data.description)}\n---\n\n${data.body}\n`,
            );

            return {
                type: "skills",
                payload: {
                    sessionId: data.sessionId,
                    skills: await loadSkills(data.sessionId),
                },
            };
        } else if (msg.type === "create-integration") {
            const { success, data, error } = CreateIntegrationSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            let config = data.config;
            if (config.kind === "plugin") {
                const path = resolve(config.path);
                const info = await stat(path).catch(() => null);
                if (!info?.isDirectory()) {
                    throw new Error(`Plugin folder not found: ${path}`);
                }
                config = { ...config, path };
            }
            if (await IntegrationModel.exists({ name: data.name })) {
                throw new Error(
                    `An integration named "${data.name}" already exists.`,
                );
            }
            await IntegrationModel.create({
                name: data.name,
                trusted: data.trusted,
                config,
                createdAt: new Date(),
            });

            return {
                type: "integrations",
                payload: { integrations: await listIntegrations() },
            };
        } else if (msg.type === "delete-integration") {
            const { success, data, error } = IntegrationIdSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const result = await IntegrationModel.deleteOne({ _id: data.id });
            if (result.deletedCount === 0) {
                throw new Error(
                    "Integration not found. It may have been deleted.",
                );
            }
            await SessionModel.updateMany(
                {},
                { $pull: { integrations: data.id } },
            );

            return {
                type: "integrations",
                payload: { integrations: await listIntegrations() },
            };
        } else if (msg.type === "test-integration") {
            const { success, data, error } = IntegrationIdSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const integration = await IntegrationModel.findById(data.id);
            if (!integration) {
                throw new Error(
                    "Integration not found. It may have been deleted.",
                );
            }
            // Integrations are global, so they're tested with Claude, the agent that
            // supports them today; a per-agent test can use getAdapter(id).test() the same way
            const result = await getAdapter("claude").test(
                toRunIntegration(integration),
            );
            return {
                type: "integration-tested",
                payload: { id: data.id, name: integration.name, ...result },
            };
        } else if (msg.type === "update-settings") {
            const { success, data, error } = UpdateSettingsSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            return {
                type: "settings",
                payload: {
                    settings: toClientSettings(await updateSettings(data)),
                },
            };
        } else if (msg.type === "verify-provider") {
            const { success, data, error } = VerifyProviderSchema.safeParse(
                msg.payload,
            );
            if (!success) {
                throw invalid(msg.type, error);
            }

            const provider = PROVIDERS[data.provider];
            const key = (await getSettings()).apiKeys[data.provider];
            let result: { ok: boolean; message: string };
            if (key && provider.verifyKey) {
                result = await provider.verifyKey(key);
            } else if (key) {
                result = {
                    ok: true,
                    message: `Key saved. ${provider.name} keys can't be verified from here yet.`,
                };
            } else {
                // No key: report how the provider's agent is signed in instead (e.g. Claude Code login)
                const account = getAdapter(provider.agents[0]!).account;
                result = account
                    ? await account()
                    : {
                          ok: false,
                          message: `No ${provider.name} API key set.`,
                      };
            }

            return {
                type: "provider-verified",
                payload: { provider: data.provider, ...result },
            };
        } else {
            throw new Error(`Unknown message type: ${(msg as any).type}`);
        }
    }

    // Same checks as undo: not while the session runs or an undo holds the project. Errors come back without a
    // sessionId, like undo's, so they can't end a running task in the UI.
    private async switchAgent(msg: Extract<IncomingMessgageType, { type: "switch-agent" }>): Promise<OutgoingMessageType> {
        let claimed: string | undefined;
        try {
            const { success, data, error } = SwitchAgentSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before switching provider.");
            // Claimed before the first await, so a message can't start between the checks and the update
            runningSessions.set(data.sessionId, new AbortController());
            claimed = data.sessionId;
            const session = await SessionModel.findById(data.sessionId).select("workspace agent");
            if (!session) throw new Error("Session not found. It may have been deleted.");
            if (busyWorkspaces.has(String(session.workspace))) throw new Error("An undo is in progress. Try again in a moment.");
            if (session.agent !== data.agent) {
                await requireAvailable(data.agent);
                const r = await SessionModel.updateOne({ _id: data.sessionId }, { $set: { agent: data.agent } });
                if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
            }
            return { type: "session-updated", payload: await sessionState(data.sessionId) };
        } catch (e) {
            console.error("switch-agent failed:", e);
            return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
        } finally {
            if (claimed) runningSessions.delete(claimed);
        }
    }

    // Same checks as switch-agent. The next run has no thread, so contextFor gives it the memory and the full handoff.
    private async compactSession(msg: Extract<IncomingMessgageType, { type: "compact-session" }>): Promise<OutgoingMessageType> {
        let claimed: string | undefined;
        try {
            const { success, data, error } = CompactSessionSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            if (runningSessions.has(data.sessionId)) throw new Error("Stop the running task before compacting.");
            runningSessions.set(data.sessionId, new AbortController());
            claimed = data.sessionId;
            const session = await SessionModel.findById(data.sessionId).select("workspace agent");
            if (!session) throw new Error("Session not found. It may have been deleted.");
            if (busyWorkspaces.has(String(session.workspace))) throw new Error("An undo is in progress. Try again in a moment.");
            // The undo note goes to the new thread too: it has not seen it
            const r = await SessionModel.updateOne({ _id: data.sessionId }, { $unset: { [`threads.${session.agent}`]: "" }, $pull: { noteSeenBy: session.agent } });
            if (r.matchedCount === 0) throw new Error("Session not found. It may have been deleted.");
            return {
                type: "notice",
                payload: { sessionId: data.sessionId, title: "Compact", text: "Started a fresh thread. The next message carries the project memory and a summary." },
            };
        } catch (e) {
            console.error("compact-session failed:", e);
            return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
        } finally {
            if (claimed) runningSessions.delete(claimed);
        }
    }

    // /status and /memory: read-only, from this session's files and this project's memory folder. Errors carry no sessionId.
    private async sessionInfo(msg: Extract<IncomingMessgageType, { type: "session-info" }>): Promise<OutgoingMessageType> {
        try {
            const { success, data, error } = SessionInfoSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            const session = await SessionModel.findById(data.sessionId).select("workspace agent tasks");
            const workspace = session && (await WorkspaceModel.findById(session.workspace));
            if (!session || !workspace) throw new Error("Session not found. It may have been deleted.");
            const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, data.sessionId);
            const sessionId = data.sessionId;
            if (data.what === "memory") {
                const files = await readMemoryFiles(dirs.memory);
                const text = files.map((f) => `## ${f.name}\n\n${f.text}${f.cut ? "\n\n(cut here)" : ""}`).join("\n\n");
                return { type: "notice", payload: { sessionId, title: "Project memory", text: text || "No memory files yet." } };
            }
            const tasks = session.tasks as Task[];
            const lines = [`**Provider:** ${getAdapter(session.agent as AgentId).name}`];
            const last = tasks[tasks.length - 1];
            if (!last) lines.push("No tasks yet.");
            else {
                lines.push(`**Task ${last.n}:** ${last.status}${last.reason ? ` (${inline(last.reason)})` : ""}`, inline(last.prompt));
                const done = last.todos.filter((t) => t.done).length;
                if (last.todos.length) lines.push(`**Progress:** ${done} of ${last.todos.length} todos`, ...last.todos.slice(0, 20).map((t) => `- [${t.done ? "x" : " "}] ${inline(t.text, 120)}`));
            }
            const changed = new Map<string, { added: number; removed: number }>();
            let incomplete = false;
            for (const t of tasks.filter((t) => t.status !== "undone")) {
                for (const step of await readSteps(dirs.session, t).catch(() => ((incomplete = true), []))) {
                    for (const f of step.files) {
                        const c = changed.get(f.path) ?? { added: 0, removed: 0 };
                        changed.set(f.path, { added: c.added + f.added, removed: c.removed + f.removed });
                    }
                }
            }
            lines.push(`**Files changed this session:** ${changed.size || "none"}`);
            // ponytail: 50 files at most
            for (const [f, c] of [...changed].slice(0, 50)) lines.push(`- ${inline(f, 120)} +${c.added} -${c.removed}`);
            if (changed.size > 50) lines.push(`- and ${changed.size - 50} more`);
            if (incomplete) lines.push("Some step logs couldn't be read, so this list may be incomplete.");
            return { type: "notice", payload: { sessionId, title: "Status", text: lines.join("\n\n").replace(/\n\n(- )/g, "\n$1") } };
        } catch (e) {
            console.error("session-info failed:", e);
            return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
        }
    }

    // The diff for /code-review: the project's uncommitted changes, or without git this session's changes since its first task
    private async reviewDiff(session: { tasks: unknown[]; _id: unknown }, workspace: { _id: unknown; name: string; path: string }) {
        const found = await workingDiff(workspace.path);
        if (found) return found.diff.trim() || found.files.length || found.leftOut.length || found.unreadable.length ? found : null;
        const base = (session.tasks as StoredTask[])[0]?.base;
        if (!base) return null;
        const dirs = dirsFor({ id: String(workspace._id), name: workspace.name }, String(session._id));
        const repo = await openRepo(dirs.history, await realPath(workspace.path), String(session._id));
        const changes = await snapshotDiff(repo, base, await snapshot(repo));
        return changes.diff.trim() || changes.files.length ? changes : null;
    }

    // /plan: the plan goes to <agent>/<n>.plan.md and is the chat reply. Claude may record no text (ExitPlanMode without a plan), then the reply is the plan.
    private async savePlan(reply: Message, planned: string | undefined, run: TaskRun, agent: AgentId): Promise<Message> {
        if (reply.role !== "assistant") return reply;
        const ok = reply.payload.type === "result";
        const plan = planned || (ok ? reply.payload.message.trim() : "");
        if (!plan) return reply;
        try {
            await mkdir(join(run.dirs.session, agent), { recursive: true, mode: 0o700 });
            await writeFile(join(run.dirs.session, agent, `${String(run.n).padStart(3, "0")}.plan.md`), plan + "\n", { mode: 0o600 });
        } catch (e) {
            console.error("Couldn't save the plan:", e);
            // No sessionId: with one the UI would take it as the end of a run
            this.sendMessage({ type: "error", payload: { message: `Couldn't save the plan file: ${firstLine(e instanceof Error ? e.message : String(e))}` } });
        }
        return planned && ok ? { ...reply, payload: { ...reply.payload, message: planned } } : reply;
    }

    // Errors come back without a sessionId: with one the UI would end that session's running task
    private async handleUndoMessage(
        msg: Extract<IncomingMessgageType, { type: "list-steps" | "undo-preview" | "undo" | "redo" }>,
    ): Promise<OutgoingMessageType> {
        try {
            if (msg.type === "list-steps") {
                const { success, data, error } = ListStepsSchema.safeParse(msg.payload);
                if (!success) throw invalid(msg.type, error);
                const steps = await listSteps(data.sessionId, data.n);
                return { type: "task-steps", payload: { sessionId: data.sessionId, n: data.n, steps } };
            }
            if (msg.type === "redo") {
                const { success, data, error } = RedoSchema.safeParse(msg.payload);
                if (!success) throw invalid(msg.type, error);
                const { sessionId } = data;
                const r = await holdSession(sessionId, () => redo(sessionId, data.force));
                if (r.conflicts.length) return { type: "redo-conflict", payload: { sessionId, files: r.conflicts } };
                return await this.afterUndo(sessionId, r.left);
            }
            const { success, data, error } = UndoSchema.safeParse(msg.payload);
            if (!success) throw invalid(msg.type, error);
            const { sessionId } = data;
            const n = data.n || (await latestChangedTask(sessionId));
            const step = data.n ? data.step : undefined;
            if (msg.type === "undo-preview") {
                const files = await holdSession(sessionId, () => previewUndo(sessionId, { n, step }));
                return { type: "undo-preview", payload: { sessionId, n, ...(step && { step }), files } };
            }
            return await this.afterUndo(sessionId, await holdSession(sessionId, () => undo(sessionId, { n, step })));
        } catch (e) {
            console.error(`${msg.type} failed:`, e);
            // A failed undo or redo may still have left a redo behind: show the Redo button
            const sessionId = (msg.payload as { sessionId?: unknown }).sessionId;
            if ((msg.type === "undo" || msg.type === "redo") && typeof sessionId === "string") {
                await this.sendSessionState(sessionId);
            }
            return { type: "error", payload: { message: e instanceof Error ? e.message : String(e) } };
        }
    }

    private async afterUndo(sessionId: string, left: string[]): Promise<OutgoingMessageType> {
        if (left.length) {
            this.sendMessage({
                type: "error",
                payload: { message: `Left these alone because they're ignored or contain files AgenticRouter didn't record: ${listPaths(left, 10)}` },
            });
        }
        return { type: "session-updated", payload: await sessionState(sessionId) };
    }

    // The session's tasks and redo state; skipped if the session was deleted meanwhile
    private async sendSessionState(sessionId: string) {
        try {
            this.broadcast({
                type: "session-updated",
                payload: await sessionState(sessionId),
            });
        } catch (e) {
            console.error("Couldn't send session state:", e);
        }
    }

    // Pauses the run until the user approves or denies this tool call (an approval card).
    // Stop, or the agent cancelling the call, denies it so the run can end.
    private askUser(
        sessionId: string,
        call: ToolCall,
        signal: AbortSignal,
        stop: AbortSignal,
    ): Promise<boolean> {
        if (signal.aborted || stop.aborted) return Promise.resolve(false); // no card for a dead run
        const requestId = crypto.randomUUID();
        return new Promise<boolean>((resolve) => {
            const request = { requestId, name: call.name, file: call.file, detail: call.detail };
            const answer = (allow: boolean) => {
                if (!pendingApprovals.delete(requestId)) return; // already answered
                resolve(allow);
                // The card goes away in every tab, whoever answered or whatever ended the run
                this.broadcast({ type: "permission-resolved", payload: { sessionId, requestId } });
            };
            pendingApprovals.set(requestId, { sessionId, request, answer });
            signal.addEventListener("abort", () => answer(false), {
                once: true,
            });
            stop.addEventListener("abort", () => answer(false), { once: true });
            this.broadcast({ type: "permission-request", payload: { sessionId, request } });
            if (!connected.size) startGrace(); // no tab to show the card
        });
    }

    // Records that this provider got the handoff (up to task n) and the undo note. Each write is one atomic update.
    // The note goes away once every provider with a thread has had it; the exact-text condition keeps a newer note.
    private async markDelivered(sessionId: string, agent: AgentId, n: number, note?: string) {
        await SessionModel.updateOne({ _id: sessionId }, { $set: { [`seen.${agent}`]: n } });
        if (!note) return;
        await SessionModel.updateOne({ _id: sessionId, pendingNote: note }, { $addToSet: { noteSeenBy: agent } });
        const session = await SessionModel.findById(sessionId).select("threads");
        const providers = new Set([agent, ...Object.entries(plainRecord(session?.threads)).filter(([, id]) => id).map(([a]) => a)]);
        await SessionModel.updateOne(
            { _id: sessionId, pendingNote: note, noteSeenBy: { $all: [...providers] } },
            { $unset: { pendingNote: "", pendingPaths: "", noteSeenBy: "" } },
        );
    }

    // What the agent is told besides the user's message. Memory is information only: nothing read here reaches the policy.
    private async contextFor(
        session: { tasks: unknown[]; threads?: unknown; seen?: unknown; conversation: Message[] },
        agent: AgentId,
        dirs: TaskRun["dirs"],
        memoryDir: string,
        pendingNote: string | undefined,
        readOnly: boolean,
        chain?: Task[], // the continued task and those it continued
    ): Promise<string> {
        const tasks = session.tasks as Task[];
        const threads = plainRecord(session.threads) as Partial<Record<AgentId, string>>;
        // seen: the last task of this agent's whose context was really delivered; other providers' later tasks are news to it
        const seen = Number(plainRecord(session.seen)[agent]) || 0;
        const unseen = threads[agent] ? tasks.filter((t) => t.agent !== agent && t.n > seen) : tasks; // no thread: its own tasks too
        const fresh = !threads[agent] || unseen.length > 0;
        let handoff: ((room: number) => string) | undefined;
        // Continuing always brings the continued task's handoff, even to a provider that is caught up
        if (chain || (fresh && unseen.length)) {
            const read = (t: Task) => readSteps(dirs.session, t).catch((e) => (console.warn("Couldn't read steps for the handoff:", e?.code ?? e?.name), [] as Awaited<ReturnType<typeof readSteps>>));
            // Main task: when continuing, the nearest task of the chain with steps (a continuation that failed at once has none),
            // else the continued one; otherwise the latest unseen task with steps, else the latest unseen
            let main: Task | undefined;
            let mainSteps: Awaited<ReturnType<typeof readSteps>> = [];
            for (const t of chain ?? [...unseen].reverse()) {
                const found = await read(t);
                if (found.length) [main, mainSteps] = [t, found];
                if (main) break;
            }
            main ??= chain?.[0] ?? unseen[unseen.length - 1]!;
            const steps = new Map([[main.n, mainSteps]]);
            const i = session.conversation.findIndex((m) => m.id === main.messageId);
            const reply = i < 0 ? undefined : session.conversation.slice(i + 1).find((m) => m.role === "assistant");
            // The session's latest plan that still stands, whichever task is being handed over
            let planPath: string | undefined;
            for (const t of [...tasks].reverse()) {
                const file = join(dirs.session, t.agent, `${String(t.n).padStart(3, "0")}.plan.md`);
                if (t.command === "plan" && t.status !== "undone" && (await Bun.file(file).exists())) {
                    planPath = file;
                    break;
                }
            }
            handoff = (room) =>
                buildHandoff({ tasks: unseen, main, steps, lastMessage: reply?.payload.message, sessionDir: dirs.session, planPath }, room);
        } else if (fresh && !tasks.length && session.conversation.length) {
            // From before tasks were recorded: all there is to hand over is the last exchange
            const last = (role: Message["role"]) => session.conversation.findLast((m) => m.role === role)?.payload.message.replace(/\s+/g, " ").trim();
            const user = last("user");
            const assistant = last("assistant");
            handoff = () => [user && `The user's last message: "${user.slice(0, 800)}"`, assistant && `The assistant's last message: "${assistant.slice(-800)}"`].filter(Boolean).join("\n");
        }
        return buildContext({ memoryDir, fresh, handoff, pendingNote, readOnly });
    }

    // Runs any agent through its adapter and always resolves to a message: the reply, or
    // an error saying why the run failed. Never throws, so the UI never hangs on "Working...".
    // Agent-neutral: the adapter reports text / tool use / its session id through the
    // context, and every tool call goes through the shared policy (sandbox + edit mode).
    private async runAgent(
        adapter: AgentAdapter,
        sessionId: string,
        run: TaskRun,
        opts: {
            prompt: string;
            cwd: string;
            resume?: string;
            model?: string;
            mode: EditMode;
            skills?: string[];
            integrations: RunIntegration[];
            limits: { maxTurns?: number; maxBudgetUsd?: number };
            context?: string;
            memoryDir: string; // canonical
            onPlan?: (plan: string) => void;
            started: { value: boolean }; // set when adapter.run was really called
        },
        controller: AbortController,
    ): Promise<Message> {
        const tools: ToolUse[] = [];
        // Everything streamed to the client; kept as the reply if the user stops the run
        let streamed = "";
        const root = await realPath(opts.cwd);
        const readOnlyRoots = await Promise.all(
            [
                ...adapter.readOnlyPaths(opts.integrations),
                run.dirs.session,
            ].map(realPath),
        );
        const checkTool = createPolicy({
            root,
            readOnlyRoots,
            writableRoots: [opts.memoryDir],
            // When AgenticRouter itself is the workspace, its history and checkpoints are inside it
            protectedRoots: isInside(root, await realPath(ROOT)) ? [await realPath(ROOT)] : [],
            mode: opts.mode,
            onPlan: opts.onPlan,
            trustedServers: new Set(
                opts.integrations.filter((i) => i.trusted).map((i) => i.name),
            ),
            ask: (call, signal) =>
                this.askUser(sessionId, call, signal, controller.signal),
        });

        let result: RunResult;
        try {
            // Stop pressed before the agent started: don't start it
            if (!controller.signal.aborted) opts.started.value = true;
            result = controller.signal.aborted
                ? { type: "stopped", message: "" }
                : await adapter.run({
                ...opts,
                cwd: root,
                signal: controller.signal,
                sessionDir: run.dirs.session,
                onSession: (agentSessionId) => {
                    // updateOne, not session.save(): save() throws if the session was deleted mid-run
                    SessionModel.updateOne(
                        { _id: sessionId },
                        { $set: { [`threads.${adapter.id}`]: agentSessionId } },
                    ).catch((e) =>
                        console.error("Couldn't save the thread id:", e),
                    );
                },
                onText: (text) => {
                    if (controller.signal.aborted) return; // nothing more shows after Stop
                    streamed += text;
                    this.sendMessage({
                        type: "text-delta",
                        payload: { sessionId, text },
                    });
                },
                onToolUse: (tool) => {
                    tools.push(tool);
                    this.sendMessage({
                        type: "tool-use",
                        payload: { sessionId, tool },
                    });
                },
                checkTool,
                onStep: run.onStep,
                onTodos: run.onTodos,
            });
        } catch (e) {
            // Adapters shouldn't throw; this keeps a buggy one from hanging the UI
            console.error(`${adapter.name} adapter threw:`, e);
            const reason = (e instanceof Error ? e.message : String(e)).split(
                "\n",
            )[0];
            result = { type: "error", message: `The agent crashed: ${reason}` };
        }

        return {
            id: crypto.randomUUID(),
            role: "assistant",
            payload: {
                type: result.type,
                message: result.type === "stopped" ? streamed : result.message,
                tools,
                usage: result.usage,
            },
        };
    }
}
