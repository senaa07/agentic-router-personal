import { resolve } from "node:path";
import {
    BrowseMarketplaceSchema,
    CreateIntegrationSchema,
    InstallPluginSchema,
    InstallServerSchema,
    IntegrationIdSchema,
    SetIntegrationSchema,
    SignInSchema,
    SetPluginValuesSchema,
    TrustIntegrationSchema,
    type Integration,
    type IncomingMessgageType,
    type IntegrationConfig,
    type OutgoingMessageType,
} from "commons/types";
import { IntegrationModel, SessionModel, WorkspaceModel } from "db/client";
import { buildConfig, fetchServer, listPlugins, runtimeOf, searchPlugins, searchServers, sourceOf } from "../services/marketplace/catalog";
import { installPlugin, removePlugin } from "../services/marketplace/plugins/install";
import { placeholders } from "../services/marketplace/plugins/read";
import { pluginName } from "../services/marketplace/plugins/paths";
import { cancelSignIn, signOut, startSignIn } from "../services/marketplace/oauth";
import { syncCursorFor } from "../services/cursor/sync";
import { busyWorkspaces, runningSessions } from "../lib/running";
import { errorKind } from "../lib/errors";
import { invalid } from "../middleware/validate";
import { assertNamesFree, oneAtATime, valuesOf, withDefaults } from "../services/marketplace/names";
import { lastTest, listIntegrations, testKey } from "../services/marketplace/list";
import { testInBackground, testIntegration } from "../services/marketplace/testing";

// Runs fn with these projects held: no run, undo or other change can start in them meanwhile.
// `which` is read twice: after the claim it must not name a project that wasn't claimed.
// Claim and running check have no await between, as in holdWorkspace in middleware/hold.ts.
async function holdProjects<T>(which: () => Promise<unknown[]>, what: string, fn: () => Promise<T>): Promise<T> {
    const ids = (await which()).map(String);
    if (ids.some((id) => busyWorkspaces.has(id))) throw new Error("This project is busy (an undo or another change is in progress). Try again in a moment.");
    for (const id of ids) busyWorkspaces.add(id);
    try {
        if ((await which()).some((id) => !ids.includes(String(id)))) throw new Error("The integrations changed meanwhile. Try again.");
        // A run that claimed runningSessions earlier belongs to a session that exists now
        const sessionIds = (await SessionModel.distinct("_id", { workspace: { $in: ids } })).map(String);
        if (sessionIds.some((id) => runningSessions.has(id))) {
            throw new Error(`Wait for the running task to finish before ${what}.`);
        }
        return await fn();
    } finally {
        for (const id of ids) busyWorkspaces.delete(id);
    }
}

const switchedOn = (id: string) => WorkspaceModel.distinct("_id", { integrations: id });

async function integrationsOf(workspaceId: unknown): Promise<OutgoingMessageType> {
    const w = await WorkspaceModel.findById(workspaceId).select("integrations");
    if (!w) throw new Error("This project no longer exists.");
    return { type: "workspace-updated", payload: { id: String(w._id), integrations: w.integrations.map(String) } };
}

// Installs a plugin and stores it, one at a time with other name checks. If storing fails, the files go too.
function storePlugin(entry: Parameters<typeof installPlugin>[0], name: string, trusted: boolean, origin?: Integration["origin"]) {
    return oneAtATime(async () => {
        const config = await installPlugin(entry, name);
        try {
            return await IntegrationModel.create({ name, trusted, config, ...(origin && { origin }), createdAt: new Date() });
        } catch (e) {
            await removePlugin(name).catch((r) => console.error(`plugin cleanup failed: ${errorKind(r)}`));
            throw e;
        }
    });
}

const NOT_FOUND = "Integration not found. It may have been deleted.";

// The integration messages. null = not one of them. `announce` sends to every open tab,
// including the one that asked; the returned message is that tab's answer (others get it too, see SHARED).
export async function handleIntegration(
    msg: IncomingMessgageType,
    announce: (m: OutgoingMessageType) => void,
    reply: (m: OutgoingMessageType) => void = announce, // to the tab that asked
): Promise<OutgoingMessageType | null> {
    const list = async (): Promise<OutgoingMessageType> => ({
        type: "integrations",
        payload: { integrations: await listIntegrations() },
    });

    if (msg.type === "create-integration") {
        const { success, data, error } = CreateIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        if (data.config.kind === "plugin") {
            // A folder added by hand is installed like a catalogue plugin: a copy, with its servers taken out
            await storePlugin({ path: resolve(data.config.path) }, data.name, data.trusted);
            return list();
        }
        const config: IntegrationConfig = data.config;
        await oneAtATime(async () => {
            await assertNamesFree([data.name]);
            await IntegrationModel.create({ name: data.name, trusted: data.trusted, config, createdAt: new Date() });
        });
        return list();
    }

    if (msg.type === "delete-integration") {
        const { success, data, error } = IntegrationIdSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        return holdProjects(() => switchedOn(data.id), "removing it", async () => {
            // Switches first, then the document, so a retry after a failure still finds everything
            const affected = await switchedOn(data.id);
            await WorkspaceModel.updateMany({ _id: { $in: affected } }, { $pull: { integrations: data.id } });
            for (const id of affected) void syncCursorFor(id, announce); // after the switch is off: the sync reads nothing of the uninstalled data
            const doc = await IntegrationModel.findById(data.id).select("name config");
            // Entry and files go in the same turn of the queue: an install waiting ahead of this
            // can't have its files removed by this uninstall (and the reverse). Entry first, then
            // the files, so a failure leaves files, never an entry without them.
            const isPlugin = (doc?.config as IntegrationConfig | undefined)?.kind === "plugin";
            await oneAtATime(async () => {
                const result = await IntegrationModel.deleteOne({ _id: data.id });
                if (result.deletedCount === 0) throw new Error(NOT_FOUND);
                if (isPlugin) await removePlugin(doc!.name);
            });
            for (const id of affected) announce(await integrationsOf(id));
            await cancelSignIn(data.id, "The integration was removed, so the sign-in was cancelled.");
            return list();
        });
    }

    if (msg.type === "set-integration") {
        const { success, data, error } = SetIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        if (!(await WorkspaceModel.exists({ _id: data.workspaceId }))) {
            throw new Error("This project no longer exists.");
        }
        if (data.enabled && !(await IntegrationModel.exists({ _id: data.id }))) throw new Error(NOT_FOUND);
        return holdProjects(async () => [data.workspaceId], "changing this project's integrations", async () => {
            await WorkspaceModel.updateOne(
                { _id: data.workspaceId },
                data.enabled ? { $addToSet: { integrations: data.id } } : { $pull: { integrations: data.id } },
            );
            if (data.enabled) testInBackground(data.id, announce);
            void syncCursorFor(data.workspaceId, announce);
            return integrationsOf(data.workspaceId);
        });
    }

    if (msg.type === "trust-integration") {
        const { success, data, error } = TrustIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        return holdProjects(() => switchedOn(data.id), "changing trust", async () => {
            const result = await IntegrationModel.updateOne({ _id: data.id }, { trusted: data.trusted });
            if (result.matchedCount === 0) throw new Error(NOT_FOUND);
            return list();
        });
    }

    if (msg.type === "sign-in" || msg.type === "sign-out") {
        const { success, data, error } = SignInSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);
        const server = data.server ?? "";
        if (!(await IntegrationModel.exists({ _id: data.id }))) throw new Error(NOT_FOUND);
        if (msg.type === "sign-out") {
            await signOut(data.id, server);
            lastTest.delete(testKey(data.id, server));
            for (const id of await switchedOn(data.id)) void syncCursorFor(id, announce);
            return list();
        }
        const { url, host, warning } = await startSignIn(data.id, server, (r) => {
            reply({ type: "sign-in-finished", payload: { id: data.id, server, ok: r.ok, message: r.message } });
            list().then(announce, (e) => console.error(`Couldn't send the integrations: ${errorKind(e)}`));
            switchedOn(data.id).then((ids) => ids.forEach((id) => void syncCursorFor(id, announce)), (e) => console.error(`Cursor sync failed: ${errorKind(e)}`));
        });
        return { type: "sign-in-url", payload: { id: data.id, server, url, host, warning } };
    }

    if (msg.type === "test-integration") {
        const { success, data, error } = IntegrationIdSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        const integration = await IntegrationModel.findById(data.id);
        if (!integration) throw new Error(NOT_FOUND);
        // A stdio server is started by the app itself, a remote one is tested with Claude
        const result = await testIntegration(integration);
        return { type: "integration-tested", payload: { id: data.id, name: integration.name, ...result } };
    }

    if (msg.type === "browse-marketplace") {
        const { success, data, error } = BrowseMarketplaceSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        if (data.tab === "plugins") return { type: "marketplace", payload: { tab: "plugins", plugins: searchPlugins(await listPlugins(), data.search) } };
        const { items, next } = await searchServers(data.search, data.cursor);
        return { type: "marketplace", payload: { tab: "mcp", servers: items, next } };
    }

    if (msg.type === "install-server") {
        const { success, data, error } = InstallServerSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        // The entry is fetched again here: the browser only says which one and what was typed
        const registryEntry = await fetchServer(data.name, data.version);
        const config = buildConfig(registryEntry, data.choice, data.values);
        // typedUrl: something was typed into the remote's address (a flag, never the value); the browser never sees it
        const origin = { catalog: "registry" as const, name: registryEntry.name, version: registryEntry.version, typedUrl: data.choice.kind === "remote" && !!registryEntry.remotes?.[data.choice.index]?.url.includes("{") };
        const program = runtimeOf(config);
        if (program && !Bun.which(program)) throw new Error(`"${program}" isn't installed on this computer, and this server needs it. Install it and try again.`);
        if (data.workspaceId && !(await WorkspaceModel.exists({ _id: data.workspaceId }))) throw new Error("This project no longer exists.");
        const create = () =>
            oneAtATime(async () => {
                await assertNamesFree([data.label]);
                return IntegrationModel.create({ name: data.label, trusted: data.trusted, config, origin, createdAt: new Date() });
            });
        const workspaceId = data.workspaceId;
        if (!workspaceId) {
            testInBackground((await create())._id, announce);
            return list();
        }
        return holdProjects(async () => [workspaceId], "installing a server", async () => {
            const doc = await create();
            try {
                await WorkspaceModel.updateOne({ _id: workspaceId }, { $addToSet: { integrations: String(doc._id) } });
                announce(await integrationsOf(workspaceId));
                testInBackground(doc._id, announce);
                void syncCursorFor(workspaceId, announce);
            } catch (e) {
                // No half-done install: no entry, no switch. Each step on its own, and the original error is the one reported
                const undo = [
                    IntegrationModel.deleteOne({ _id: doc._id }),
                    WorkspaceModel.updateOne({ _id: workspaceId }, { $pull: { integrations: String(doc._id) } }),
                ];
                for (const r of await Promise.allSettled(undo)) if (r.status === "rejected") console.error(`install-server rollback failed: ${errorKind(r.reason)}`);
                throw e;
            }
            return list();
        });
    }

    if (msg.type === "install-plugin") {
        const { success, data, error } = InstallPluginSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        const entry = (await listPlugins()).find((p) => p.name === data.name);
        if (!entry) throw new Error("This plugin isn't in the catalogue.");
        if (entry.unsupported) throw new Error(entry.unsupported);
        // Before anything is downloaded: what was confirmed on the screen must be what would be fetched
        if (data.shown) {
            const now = sourceOf(entry.source);
            if (now?.url !== data.shown.url || now?.commit !== data.shown.commit || now?.ref !== data.shown.ref || now?.path !== data.shown.path) {
                throw new Error("The catalogue's source for this plugin has changed since you looked at it. Open the plugin again, check the repository and commit, and confirm again.");
            }
        }
        const label = data.label ?? pluginName(data.name);
        const workspaceId = data.workspaceId;
        if (workspaceId && !(await WorkspaceModel.exists({ _id: workspaceId }))) throw new Error("This project no longer exists.");
        if (!workspaceId) {
            testInBackground((await storePlugin(entry, label, data.trusted, { catalog: "plugins", name: entry.name, ...(entry.version && { version: entry.version }) }))._id, announce);
            return list();
        }
        // Held for the whole install, so a busy project refuses it before anything is fetched
        return holdProjects(async () => [workspaceId], "installing a plugin", async () => {
            const doc = await storePlugin(entry, label, data.trusted, { catalog: "plugins", name: entry.name, ...(entry.version && { version: entry.version }) });
            try {
                await WorkspaceModel.updateOne({ _id: workspaceId }, { $addToSet: { integrations: String(doc._id) } });
                announce(await integrationsOf(workspaceId));
                void syncCursorFor(workspaceId, announce);
                testInBackground(doc._id, announce);
            } catch (e) {
                // No half-done install: no entry, no switch, no files
                const undo = [
                    WorkspaceModel.updateOne({ _id: workspaceId }, { $pull: { integrations: String(doc._id) } }),
                    oneAtATime(async () => {
                        await IntegrationModel.deleteOne({ _id: doc._id });
                        await removePlugin(label);
                    }),
                ];
                for (const r of await Promise.allSettled(undo)) if (r.status === "rejected") console.error(`install-plugin rollback failed: ${errorKind(r.reason)}`);
                throw e;
            }
            return list();
        });
    }

    if (msg.type === "set-plugin-values") {
        const { success, data, error } = SetPluginValuesSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        return holdProjects(() => switchedOn(data.id), "changing a plugin's values", async () => {
            const doc = await IntegrationModel.findById(data.id);
            const config = doc && withDefaults(doc.config);
            if (!doc || config?.kind !== "plugin") throw new Error(NOT_FOUND);
            const asked = new Set(config.servers.flatMap((s) => placeholders(s.config)));
            if (Object.values(data.values).some((v) => v.includes("${"))) throw new Error("A value can't contain \"${\".");
            const unknown = Object.keys(data.values).find((k) => !asked.has(k));
            if (unknown) throw new Error(`This plugin doesn't ask for a value named "${unknown.slice(0, 60)}".`);
            const values = { ...valuesOf(doc), ...data.values };
            const missing = [...asked].filter((k) => !Object.hasOwn(values, k));
            await IntegrationModel.updateOne({ _id: data.id }, { values: Object.entries(values), "config.missing": missing });
            for (const id of await switchedOn(data.id)) void syncCursorFor(id, announce);
            return list();
        });
    }

    return null;
}
