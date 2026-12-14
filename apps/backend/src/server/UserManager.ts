import { uuid } from "uuidv4";
import WebSocket from "ws";
import { pendingRequests, User } from "./User";
import { cursorStatuses, listIntegrations } from "../services/marketplace/integrations";
import { databaseReady } from "../lib/database";
import { errorKind } from "../lib/errors";
import { SessionModel, WorkspaceModel } from "db/client";
import type { AgentId, Message, OutgoingMessageType, Workspace } from "commons/types";
import { getAdapter, listAgents } from "../adapters/index";
import { getSettings, toClientSettings } from "../services/settings/settings";
import { clientTasks, type StoredTask } from "../services/runs/tasks";

export class UserManager {
    private users: User[];
    private constructor() {
        this.users = [];
    }
    private static instance: UserManager;

    static getInstance(): UserManager {
        if (!UserManager.instance) {
            UserManager.instance = new UserManager();
        }
        return UserManager.instance;
    }

    // To every open tab
    broadcast(m: OutgoingMessageType): void {
        for (const u of this.users) void u.sendMessage(m);
    }

    async addUser(socket: WebSocket): Promise<void> {
        const user = new User(socket);
        this.users.push(user);

        // Register handlers before any await so early client messages aren't dropped
        socket.on("message", async (msg) => {
            let parsedMessage: any;
            try {
                parsedMessage = JSON.parse(msg.toString());
            } catch {
                user.sendMessage({
                    type: "error",
                    payload: { message: "Request wasn't valid JSON." },
                });
                return;
            }
            // Optional: the answer and any error for this message carry it back
            const requestId = typeof parsedMessage?.requestId === "string" ? parsedMessage.requestId.slice(0, 60) : undefined;
            try {
                await databaseReady;
                const responsePayload =
                    await user.handleIncomingMessage(parsedMessage);

                user.sendMessage(requestId ? { ...responsePayload, requestId } : responsePayload);
            } catch (e) {
                // Not the message or the error text: they can hold API keys and tokens
                console.error(`Failed to handle ${typeof parsedMessage?.type === "string" ? parsedMessage.type.slice(0, 40) : "a message"}: ${errorKind(e)}`);
                // sessionId lets the UI clear that session's "Working..." state
                const sessionId = parsedMessage?.payload?.sessionId;
                user.sendMessage({
                    type: "error",
                    payload: {
                        message: e instanceof Error ? e.message : String(e),
                        sessionId:
                            typeof sessionId === "string"
                                ? sessionId
                                : undefined,
                    },
                    ...(requestId && { requestId }),
                });
            }
        });

        socket.on("close", () => {
            user.close();
            this.removeUser(user.id);
        });

        try {
            await databaseReady;
            const workspaces = await WorkspaceModel.find();
            const sessions = await SessionModel.find();

            const response: Workspace[] = workspaces.map((w) => ({
                id: w._id.toString(),
                name: w.name,
                path: w.path,
                integrations: w.integrations.map(String),
                sessions: sessions
                    .filter((s) => s.workspace.equals(w._id))
                    .map((s) => ({
                        id: s._id.toString(),
                        agent: s.agent as AgentId,
                        name: s.name ?? undefined,
                        messages: s.conversation as Message[],
                        skills: s.skills,
                        tasks: clientTasks(s.tasks as StoredTask[]),
                        canRedo: !!s.redo,
                    })),
            }));

            user.release({ type: "init", workspaces: response });
            // A run may be waiting for an answer this tab never saw
            for (const m of pendingRequests()) user.sendMessage(m);
            user.sendMessage({
                type: "integrations",
                payload: { integrations: await listIntegrations() },
            });
            for (const m of cursorStatuses()) user.sendMessage(m); // the badges are right after a reload too
            user.sendMessage({
                type: "settings",
                payload: { settings: toClientSettings(await getSettings()) },
            });
            const agents = await listAgents();
            user.sendMessage({ type: "agents", payload: { agents } });
            // After init, so a slow model lookup (~1s, first time only) doesn't delay the page
            for (const agent of agents.filter((a) => a.available)) {
                getAdapter(agent.id)
                    .listModels()
                    .then(
                        (models) =>
                            user.sendMessage({
                                type: "models",
                                payload: { agent: agent.id, models },
                            }),
                        (e) => {
                            console.error(
                                `Failed to load ${agent.name} models:`,
                                e,
                            );
                            user.sendMessage({
                                type: "error",
                                payload: {
                                    message: `Couldn't load ${agent.name}'s model list; its default model will be used.`,
                                },
                            });
                        },
                    );
            }
        } catch (e) {
            // e.g. MongoDB is down; without this the rejection goes unhandled
            console.error("Failed to load workspaces:", errorKind(e));
            user.release();
            user.sendMessage({
                type: "error",
                payload: {
                    message:
                        "Couldn't load your workspaces. Check the database connection and restart the backend.",
                },
            });
        }
    }

    removeUser(id: string): void {
        this.users = this.users.filter((user) => user.id !== id);
    }
}
