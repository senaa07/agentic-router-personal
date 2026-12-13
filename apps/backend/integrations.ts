import { resolve } from "node:path";
import { stat } from "node:fs/promises";
import {
    CreateIntegrationSchema,
    IntegrationIdSchema,
    SetIntegrationSchema,
    TrustIntegrationSchema,
    type Integration,
    type IncomingMessgageType,
    type IntegrationConfig,
    type OutgoingMessageType,
} from "commons/types";
import { IntegrationModel, SessionModel, WorkspaceModel } from "db/client";
import { getAdapter, type RunIntegration } from "./adapters";
import { invalid, runningSessions, toClientWorkspace } from "./shared";

type IntegrationDoc = {
    _id: unknown;
    name: string;
    trusted: boolean;
    config: unknown;
};

type PluginConfig = Extract<IntegrationConfig, { kind: "plugin" }>;

// Plugins stored before the marketplace hold only { kind, path }
const withDefaults = (config: unknown): IntegrationConfig => {
    const c = config as IntegrationConfig;
    if (c.kind !== "plugin") return c;
    return {
        ...c,
        version: c.version ?? "",
        source: c.source ?? "",
        servers: c.servers ?? [],
        parts: c.parts ?? { skills: [], commands: [], agents: [], hooks: false },
        missing: c.missing ?? [],
    };
};

export const toRunIntegration = (i: IntegrationDoc): RunIntegration => ({
    name: i.name,
    trusted: i.trusted,
    config: withDefaults(i.config),
});

// What a run gets for a project: its switched-on integrations, a plugin as its own entry
// plus its servers as "<plugin>-<server>" (trusted together with the plugin)
export async function resolveIntegrations(workspaceId: unknown): Promise<RunIntegration[]> {
    const workspace = await WorkspaceModel.findById(workspaceId).select("integrations");
    if (!workspace?.integrations.length) return [];
    const docs = await IntegrationModel.find({ _id: { $in: workspace.integrations } }).sort({ createdAt: 1 });
    return docs.flatMap((doc) => {
        const run = toRunIntegration(doc);
        const plugin = run.config as PluginConfig;
        if (plugin.kind !== "plugin") return [run];
        return [
            run,
            ...plugin.servers.map((s) => ({ name: `${doc.name}-${s.name}`, trusted: doc.trusted, config: s.config })),
        ];
    });
}

// What the browser sees: never the env/header values, which are usually API keys
export function toClientIntegration(i: IntegrationDoc): Integration {
    const c = withDefaults(i.config);
    const base = { id: String(i._id), name: i.name, kind: c.kind, trusted: i.trusted };
    if (c.kind === "plugin") {
        return {
            ...base,
            summary: c.path,
            secretKeys: [],
            parts: c.parts,
            missing: c.missing,
            servers: c.servers.map((s) => s.name),
        };
    }
    return {
        ...base,
        summary: c.kind === "stdio" ? (c.secretArgs ? c.command : [c.command, ...c.args].join(" ")) : c.url,
        // ?? {}: records saved before the schema kept empty objects have no env/headers
        secretKeys: Object.keys((c.kind === "stdio" ? c.env : c.headers) ?? {}),
    };
}

export async function listIntegrations(): Promise<Integration[]> {
    const all = await IntegrationModel.find().sort({ createdAt: 1 });
    return all.map(toClientIntegration);
}

// Throws if a task runs in any of these projects: its integrations must not change mid-run
async function refuseWhileRunning(workspaceIds: any[], what: string) {
    if (!workspaceIds.length) return;
    const ids = (await SessionModel.distinct("_id", { workspace: { $in: workspaceIds } })).map(String);
    if (ids.some((id) => runningSessions.has(id))) {
        throw new Error(`Wait for the running task to finish before ${what}.`);
    }
}

async function clientWorkspace(id: unknown) {
    const workspace = await WorkspaceModel.findById(id);
    if (!workspace) return null;
    return toClientWorkspace(workspace, await SessionModel.find({ workspace: workspace._id } as Record<string, unknown>));
}

const NOT_FOUND = "Integration not found. It may have been deleted.";

// The integration messages. null = not one of them. `announce` sends to every open tab,
// including the one that asked; the returned message is that tab's answer (others get it too, see SHARED).
export async function handleIntegration(
    msg: IncomingMessgageType,
    announce: (m: OutgoingMessageType) => void = () => {},
): Promise<OutgoingMessageType | null> {
    const list = async (): Promise<OutgoingMessageType> => ({
        type: "integrations",
        payload: { integrations: await listIntegrations() },
    });

    if (msg.type === "create-integration") {
        const { success, data, error } = CreateIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        let config: IntegrationConfig;
        if (data.config.kind === "plugin") {
            const path = resolve(data.config.path);
            const info = await stat(path).catch(() => null);
            if (!info?.isDirectory()) throw new Error(`Plugin folder not found: ${path}`);
            // A folder added by hand: Claude loads it as it is; the marketplace fills in the rest
            config = withDefaults({ kind: "plugin", path });
        } else {
            config = data.config;
        }
        if (await IntegrationModel.exists({ name: data.name })) {
            throw new Error(`An integration named "${data.name}" already exists.`);
        }
        await IntegrationModel.create({ name: data.name, trusted: data.trusted, config, createdAt: new Date() });
        return list();
    }

    if (msg.type === "delete-integration") {
        const { success, data, error } = IntegrationIdSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        const affected = await WorkspaceModel.distinct("_id", { integrations: data.id });
        await refuseWhileRunning(affected, "removing it");
        const result = await IntegrationModel.deleteOne({ _id: data.id });
        if (result.deletedCount === 0) throw new Error(NOT_FOUND);
        await WorkspaceModel.updateMany({ _id: { $in: affected } }, { $pull: { integrations: data.id } });
        for (const id of affected) {
            const w = await clientWorkspace(id);
            if (w) announce({ type: "workspace-updated", payload: w });
        }
        return list();
    }

    if (msg.type === "set-integration") {
        const { success, data, error } = SetIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        if (!(await WorkspaceModel.exists({ _id: data.workspaceId }))) {
            throw new Error("This project no longer exists.");
        }
        if (data.enabled && !(await IntegrationModel.exists({ _id: data.id }))) throw new Error(NOT_FOUND);
        await refuseWhileRunning([data.workspaceId], "changing this project's integrations");
        await WorkspaceModel.updateOne(
            { _id: data.workspaceId },
            data.enabled ? { $addToSet: { integrations: data.id } } : { $pull: { integrations: data.id } },
        );
        const w = await clientWorkspace(data.workspaceId);
        if (!w) throw new Error("This project no longer exists.");
        return { type: "workspace-updated", payload: w };
    }

    if (msg.type === "trust-integration") {
        const { success, data, error } = TrustIntegrationSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        const affected = await WorkspaceModel.distinct("_id", { integrations: data.id });
        await refuseWhileRunning(affected, "changing trust");
        const result = await IntegrationModel.updateOne({ _id: data.id }, { trusted: data.trusted });
        if (result.matchedCount === 0) throw new Error(NOT_FOUND);
        return list();
    }

    if (msg.type === "test-integration") {
        const { success, data, error } = IntegrationIdSchema.safeParse(msg.payload);
        if (!success) throw invalid(msg.type, error);

        const integration = await IntegrationModel.findById(data.id);
        if (!integration) throw new Error(NOT_FOUND);
        // Tested with Claude, the agent that supports integrations today; a per-agent test
        // can use getAdapter(id).test() the same way
        const result = await getAdapter("claude").test(toRunIntegration(integration));
        return { type: "integration-tested", payload: { id: data.id, name: integration.name, ...result } };
    }

    return null;
}
