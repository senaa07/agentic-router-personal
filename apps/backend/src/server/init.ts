import type { ProjectInfo } from "commons/types";
import { WorkspaceModel } from "db/client";
import { databaseReady } from "../lib/database";
import { errorKind } from "../lib/errors";
import { getAdapter, listAgents } from "../adapters/index";
import { cursorStatuses } from "../services/cursor/sync";
import { listIntegrations } from "../services/marketplace/list";
import { getSettings, toClientSettings } from "../services/settings/settings";
import { listSessions } from "../services/chat/info";
import { pendingRequests } from "../services/runs/approvals";
import type { Tab } from "./connection";

// The opening state of a new tab
export async function sendInit(tab: Tab): Promise<void> {
    try {
        await databaseReady;
        const workspaces = await WorkspaceModel.find();
        const response: ProjectInfo[] = await Promise.all(
            workspaces.map(async (w) => ({
                id: w._id.toString(),
                name: w.name,
                path: w.path,
                integrations: w.integrations.map(String),
                ...(await listSessions(w._id.toString())),
            })),
        );

        tab.release({ type: "init", workspaces: response });
        // A run may be waiting for an answer this tab never saw
        for (const m of pendingRequests()) tab.send(m);
        tab.send({
            type: "integrations",
            payload: { integrations: await listIntegrations() },
        });
        for (const m of cursorStatuses()) tab.send(m); // the badges are right after a reload too
        tab.send({
            type: "settings",
            payload: { settings: toClientSettings(await getSettings()) },
        });
        const agents = await listAgents();
        tab.send({ type: "agents", payload: { agents } });
        // After init, so a slow model lookup (~1s, first time only) doesn't delay the page
        for (const agent of agents.filter((a) => a.available)) {
            getAdapter(agent.id)
                .listModels()
                .then(
                    (models) =>
                        tab.send({
                            type: "models",
                            payload: { agent: agent.id, models },
                        }),
                    (e) => {
                        console.error(
                            `Failed to load ${agent.name} models:`,
                            e,
                        );
                        tab.send({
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
        tab.release();
        tab.send({
            type: "error",
            payload: {
                message:
                    "Couldn't load your workspaces. Check the database connection and restart the backend.",
            },
        });
    }
}
