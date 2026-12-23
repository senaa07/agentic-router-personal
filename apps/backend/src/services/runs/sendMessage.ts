import { stat } from "node:fs/promises";
import { FALLBACKS, LOCAL_PROOF, isConfirmed, parseSlash, readOnlyCommand, type AgentId, type CommandRecord, type Message, type OutgoingMessageType, type Task } from "commons/types";
import type { AddMessageSchemaType } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { resolveRun, skippedNote } from "../marketplace/resolve";
import { busyWorkspaces, runningSessions } from "../../lib/running";
import { errorKind } from "../../lib/errors";
import { getAdapter, realPath, requireAvailable, unsafeWorkspace, type EditMode } from "../../adapters/index";
import { getSettings } from "../settings/settings";
import type { Client } from "../../lib/client";
import { startTask } from "./tasks";
import { compactThread } from "./compact";
import { pauseOpenGoal } from "./goal";
import { dirsFor } from "../memory/store";
import { argOf, chainOf, firstLine, logCommand, originalPrompt, resolveFor, savePlan } from "./commands";
import { contextFor, markDelivered } from "./context";
import * as chat from "../chat/store";
import { answering, endRun, startRun } from "../chat/live";
import { saveAnswer } from "../chat/save";
import { record, timed } from "../../lib/metrics";
import { runAgent } from "./runAgent";
import { sendSessionState } from "./status";
import { verifyRules } from "./rulesRun";
import { ensureRules, rulesDir } from "../memory/rules";
import { writeConversation } from "../memory/conversation";

// The chat's Markdown copy; a failure only means a stale file
const saveConversation = (sessionId: string, sessionDir: string, n: number) => writeConversation(sessionId, sessionDir, n).catch((e) => console.error(`Couldn't write conversation.md: ${errorKind(e)}`));

// The add-message flow; the caller has validated `data`. Everything up to the claim of runningSessions
// is synchronous: two quick sends can't both pass the check.
export async function sendMessage(client: Client, data: AddMessageSchemaType): Promise<OutgoingMessageType> {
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
    const started: { n?: number } = {}; // set once the task exists and other tabs may know of it
    const askedAt = performance.now();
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
            await sendSessionState(client, data.sessionId);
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
            return refuse("This project is busy (an undo or an integration change is in progress). Try again in a moment.");
        }
        try {
            await pauseOpenGoal(data.sessionId, controller.signal);
        } catch (e) {
            return refuse(e instanceof Error ? e.message : String(e));
        }
        // A typed /compact has a flow of its own (it is no task)
        const typed = parseSlash(data.message);
        if (!data.continues && (data.command ?? typed?.name)?.toLowerCase() === "compact") {
            return { type: "notice", payload: { sessionId: data.sessionId, title: "Compact", text: await compactThread(data.sessionId, controller.signal, typed?.name.toLowerCase() === "compact" ? typed.arg : "") } };
        }
        // The server decides what can be continued, not the browser
        const continued = data.continues ? await chat.taskOf(data.sessionId, data.continues) : undefined;
        if (data.continues && (!continued || (await chat.continuableTask(data.sessionId))?.n !== continued.n)) {
            return refuse("That task can't be continued.");
        }
        // Continuing runs the same command again, so an interrupted review or plan never turns into edits
        if (continued && data.command && data.command !== continued.command) {
            return refuse("That task can't be continued with a different command.");
        }
        // A slash command typed without `command` (an older tab) is resolved here too: one place decides
        const asked = continued ? continued.command : (data.command ?? typed?.name);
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
        let chain: Task[] | undefined;
        if (continued) {
            const links: Task[] = [continued];
            for (let t: Task | undefined = continued; t?.continues && links.length < 100; ) {
                t = await chat.taskOf(data.sessionId, t.continues);
                if (t) links.push(t);
            }
            chain = chainOf(links, continued);
        }
        const asks = chain && (await Promise.all(chain.map((t) => chat.messageById(data.sessionId, t.messageId))));
        const original = chain && originalPrompt(chain, asks!.filter((m) => !!m));
        const { integrations, skipped } = await resolveRun(workspace._id);
        const args = asked ? argOf(original?.prompt ?? data.message, asked) : "";
        // Known nowhere: no command, the text goes as typed
        const resolved = asked ? await resolveFor(adapter, workspace.path, integrations, asked, args) : null;
        if (resolved?.route === "refused") {
            await logCommand(dirsFor({ id: String(workspace._id), name: workspace.name }, data.sessionId).session, { provider: agent, name: resolved.name, route: "refused", sent: "", files: [] });
            return refuse(resolved.hint!);
        }
        const command = resolved?.name;
        // The server decides: whatever mode the browser sent, a plan or a review never edits
        const readOnly = !!resolved && readOnlyCommand(resolved.name, resolved.args);
        if (readOnly && !adapter.capabilities.modes.includes("plan")) {
            return refuse(`${adapter.name} can't run /${command}: it has no read-only mode.`);
        }
        const mode: EditMode = readOnly ? "plan" : (data.mode ?? "default");
        if (command === "plan" && !args) throw new Error("Give the plan a task: /plan <task>");
        if (command === "side") {
            if (!args) throw new Error("Ask something: /side <question>");
            if (!session.threads?.[agent]) return refuse(`There is nothing to ask about yet: ${adapter.name} has no thread in this session.`);
        }
        // What the user added to a continuation, besides the default "Continue": it goes with the command on every route
        const extra = continued ? [...original!.added, data.message === "Continue" ? "" : data.message].filter(Boolean).map((text) => `\n\nThe user added: ${text}`).join("") : "";
        const commandPrompt = resolved && resolved.send + extra;
        const signInNote = adapter.capabilities.integrations ? skippedNote(skipped) : "";
        // The reply shows the note; the plan file and the task's reason and checkpoint don't hold it
        const bare = (text: string) => (signInNote && text.startsWith(signInNote) ? text.slice(signInNote.length) : text);
        const settings = await getSettings();

        // A continued task keeps the first task's prompt, so lists don't show "Continue" over and over
        const message = {
            id: crypto.randomUUID(),
            role: "user" as const,
            payload: { message: data.message },
        };
        // The chat as it was before this message, for what the agent is told
        const tasks = await chat.tasksOf(data.sessionId, { last: 200 }); // part C replaces this
        const { messages: recent } = await chat.page(data.sessionId, {}, 20); // part C replaces this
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
                client.send({
                    type: "error",
                    payload: { message: text },
                }),
        });
        started.n = run.n;
        let sent: Awaited<ReturnType<typeof chat.addMessage>>;
        try {
            sent = await timed("message save", () => chat.addMessage(data.sessionId, message, run.n));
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
                    console.error(`Couldn't finish the task: ${errorKind(err)}`),
                );
            // The browser has to see the interrupted task
            await sendSessionState(client, data.sessionId, [run.n]);
            throw e;
        }
        startRun(data.sessionId, (m) => client.broadcast(m), controller);
        // Ack the user message now, so it shows before the agent's reply
        client.broadcast({
            type: "message-added",
            payload: { sessionId: data.sessionId, message: { ...message, seq: sent.seq, n: run.n, at: sent.at } },
        });
        await sendSessionState(client, data.sessionId, [run.n]);

        let reply: Message;
        let note: string | undefined;
        const adapterStarted: { value: boolean; thread?: string; total?: number; proof?: string; route?: "prompt"; delivered?: boolean } = { value: false };
        let planned: string | undefined;
        let followUp: (() => Promise<void>) | undefined;
        // The review result the context of this run carries (contextFor adds it); only a run that carried it clears it
        const review = (session.pendingReview ?? {}) as { agent?: string; text?: string };
        const carriedReview = review.agent === agent && typeof review.text === "string" ? review.text : undefined;
        try {
            // Built from the session as it was before this message's task was added
            const memoryDir = await realPath(run.dirs.memory);
            // Each provider is told once; see markDelivered
            const told = Array.isArray(session.noteSeenBy) ? session.noteSeenBy : [];
            note = session.pendingNote && !told.includes(agent) ? session.pendingNote : undefined;
            // A problem with the rules never fails the run: it runs without them
            const costBefore = (session.threads?.[agent] && (session.costTotals as Partial<Record<AgentId, number>> | undefined)?.[agent]) || 0;
            // 0 is what a crashed start reports, not the thread's total
            const saveTotal = (total: number) =>
                total > 0 && SessionModel.updateOne({ _id: data.sessionId }, { $set: { [`costTotals.${agent}`]: total } }).catch((e) => console.error(`Couldn't save the thread's cost: ${errorKind(e)}`));
            let rules: { before: string; notesDir: string } | undefined;
            try {
                const before = await ensureRules(run.dirs.session, session.lastTask, memoryDir);
                rules = { before, notesDir: await realPath(rulesDir(run.dirs.session)) };
            } catch (e) {
                console.error(`Session rules unavailable: ${errorKind(e)}`);
            }
            // A failure here (e.g. Ollama not running) is reported by the run itself
            const cap = await adapter.contextCap?.(data.model, controller.signal).catch(() => undefined);
            // part C replaces this
            const history = { tasks, conversation: recent as Message[], threads: session.threads, seen: session.seen, compacted: session.compacted, pendingReview: session.pendingReview };
            const context = await timed("context build", () => contextFor(history, agent, run.dirs, memoryDir, note, mode === "plan", rules?.before, chain, cap));
            record("send without the model", performance.now() - askedAt);
            reply = await runAgent(
                client,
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
                    effort: session.effort ?? undefined,
                    onGoal: (open) => SessionModel.updateOne({ _id: data.sessionId }, open ? { $set: { goalOpen: true } } : { $unset: { goalOpen: "" } }).then(() => {}),
                    // empty = every discovered skill (the agent's default)
                    skills: session.skills.length
                        ? session.skills
                        : undefined,
                    integrations: adapter.capabilities.integrations
                        ? integrations
                        : [],
                    note: signInNote,
                    limits: {
                        maxTurns: settings.limits.maxTurns ?? undefined,
                        maxBudgetUsd:
                            settings.limits.maxBudgetUsd ?? undefined,
                    },
                    context,
                    memoryDir,
                    notesDir: rules?.notesDir,
                    costBefore,
                    started: adapterStarted,
                    // /plan records the plan and stops; a review has no plan to keep
                    onPlan: command === "plan" ? (plan) => void (planned = plan.trim() || planned) : readOnly ? () => {} : undefined,
                    command: resolved && (resolved.route === "command" || resolved.route === "mode") ? { name: resolved.name, args: resolved.args, route: resolved.route, extra, ...(resolved.builtin && { builtin: true }), fallback: (Object.hasOwn(FALLBACKS, resolved.name) ? FALLBACKS[resolved.name]!(resolved.args) : resolved.send) + extra } : undefined,
                    review: command === "code-review" && readOnly,
                },
                controller,
            );
            if (adapterStarted.total !== undefined) await saveTotal(adapterStarted.total);
            if (command === "plan") reply = await savePlan(client, reply, planned, run, agent, signInNote);
            if (resolved && reply.role === "assistant") {
                // The provider couldn't run its own command: the prompt ran instead, and the record says so
                const fellBack = adapterStarted.route === "prompt" && resolved.route !== "prompt";
                const route: CommandRecord["route"] = fellBack ? "prompt" : (resolved.route as CommandRecord["route"]);
                const sent = fellBack ? (Object.hasOwn(FALLBACKS, resolved.name) ? FALLBACKS[resolved.name]!(resolved.args) : resolved.send) : resolved.send;
                // The proof is the provider's own signal; a prompt only proves it was sent
                const ok = reply.payload.type === "result";
                const proof = route === "prompt" ? undefined : adapterStarted.proof;
                const confirmed = isConfirmed(agent, resolved.name, route, proof);
                // From the project's snapshots, so a write by a shell command counts too. A plan or review that changed files says so
                const files = await run.changed().catch((e) => (console.error(`Couldn't compare the project's files: ${errorKind(e)}`), [] as string[]));
                if (readOnly && files.length) reply = { ...reply, payload: { ...reply.payload, message: `${reply.payload.message}\n\nFiles changed while this ran: ${files.slice(0, 20).join(", ")}${files.length > 20 ? ` and ${files.length - 20} more` : ""}` } };
                const commandRun: CommandRecord = { name: resolved.name, provider: agent, route, sent: sent.slice(0, 200), ...(confirmed !== undefined && { confirmed }), ...(proof && { proof }) };
                await chat.setTask(data.sessionId, run.n, { commandRun }).catch((e) => console.error(`Couldn't save the command record: ${errorKind(e)}`));
                await logCommand(run.dirs.session, { provider: agent, name: resolved.name, route, sent, confirmed, files });
                // Claude's review runs in a subagent: the main conversation doesn't know its result, so the next run is told (2,000 characters)
                if (agent === "claude" && command === "code-review" && ok) {
                    await SessionModel.updateOne({ _id: data.sessionId }, { $set: { pendingReview: { agent, text: reply.payload.message.slice(0, 2000) } } }).catch((e) => console.error(`Couldn't keep the review result: ${errorKind(e)}`));
                }
            }
            // The session still counts as running: the follow-up may take a while, and Stop ends it
            // Not after a side question or a command the provider answered itself (no model turn: a paid call for nothing)
            const answeredAlone = adapterStarted.proof === "answered" || (adapterStarted.proof === LOCAL_PROOF && !("usage" in reply.payload && reply.payload.usage?.numTurns));
            if (rules && command !== "side" && !answeredAlone) followUp = () => verifyRules(adapter, run, reply, { agent, prompt: data.message, cwd: workspace.path, thread: adapterStarted.thread ?? session.threads?.[agent] ?? undefined, model: data.model, before: rules.before, memoryDir, notesDir: rules.notesDir, readOnly: mode === "plan", costBefore: adapterStarted.total ?? costBefore, onTotal: saveTotal, maxBudgetUsd: settings.limits.maxBudgetUsd ?? undefined }, controller.signal);
        } catch (e) {
            // runAgent shouldn't throw; the task must still be closed if it does
            console.error(`runAgent failed: ${errorKind(e)}`);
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

        // The answer first: nothing after this may lose it
        answering(data.sessionId, reply.id);
        const saved = await saveAnswer(data.sessionId, run.dirs.session, reply, run.n);
        endRun(data.sessionId);
        if (saved.file) client.broadcast({ type: "error", payload: { message: `The answer couldn't be saved to the database. It is kept in ${saved.file} and saved at the next start.` } });
        try {
            await run.finish(
                {
                    type:
                        "type" in reply.payload
                            ? (reply.payload.type ?? "result")
                            : "result",
                    message: bare(reply.payload.message),
                },
                bare(reply.payload.message),
            );
        } catch (e) {
            console.error(`Couldn't finish the task: ${errorKind(e)}`);
        }
        // Delivered: the adapter really ran and ended with a result or a stop
        // An adapter that couldn't hand over the context (Codex's own review and compact) says so: nothing counts as told
        if (adapterStarted.value && adapterStarted.delivered !== false && "type" in reply.payload && reply.payload.type !== "error") {
            await markDelivered(data.sessionId, agent, run.n, note, carriedReview).catch((e) => console.error(`Couldn't record what the agent was told: ${errorKind(e)}`));
        }
        await followUp?.();
        await saveConversation(data.sessionId, run.dirs.session, run.n);
        await sendSessionState(client, data.sessionId, [run.n]);

        // Returned to this tab; every other tab gets it here
        const done: OutgoingMessageType = { type: "assistant-message", payload: { sessionId: data.sessionId, message: saved.message ?? reply } };
        client.broadcastOthers(done);
        return done;
    } catch (e) {
        // Tabs that saw the task start must see it end, whatever the reason
        if (started.n) {
            endRun(data.sessionId);
            await sendSessionState(client, data.sessionId, [started.n]);
            client.broadcastOthers({ type: "error", payload: { message: e instanceof Error ? e.message : String(e), sessionId: data.sessionId } });
        }
        throw e;
    } finally {
        endRun(data.sessionId);
        runningSessions.delete(data.sessionId);
    }
}
