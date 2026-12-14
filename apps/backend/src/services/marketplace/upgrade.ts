import type { IntegrationConfig } from "commons/types";
import { IntegrationModel } from "db/client";
import { installPlugin } from "./plugins/install";
import type { PluginConfig } from "./plugins/paths";
import { errorKind } from "../../lib/errors";
import { oneAtATime, type IntegrationDoc } from "./names";

// A plugin stored before the marketplace holds only its folder. It is installed the same way as any
// other (a copy in .AgenticRouter, servers taken out) on first use or at startup; if the folder is gone
// that is recorded on it and shown, and the run goes on without it.
export const isLegacy = (c: IntegrationConfig) => c.kind === "plugin" && (c as { version?: string }).version === undefined;

export async function upgradeLegacy(doc: IntegrationDoc & { _id: unknown }): Promise<PluginConfig | null> {
    try {
        return await oneAtATime(async () => {
            // Read again inside the queue: another caller may have done it, or the entry may be gone
            const now = await IntegrationModel.findById(doc._id).select("config");
            if (!now) throw new Error("The integration was removed.");
            if (!isLegacy(now.config as IntegrationConfig)) return now.config as PluginConfig;
            const config = await installPlugin({ path: (now.config as PluginConfig).path }, doc.name, { existing: true });
            await IntegrationModel.updateOne({ _id: doc._id }, { config });
            return config;
        });
    } catch (e) {
        console.error(`Plugin "${doc.name}" couldn't be brought up to date: ${errorKind(e)}`);
        const note = e instanceof Error ? e.message : "it couldn't be installed";
        const old = (await IntegrationModel.findById(doc._id).select("config"))?.config as PluginConfig | undefined;
        if (old && isLegacy(old)) await IntegrationModel.updateOne({ _id: doc._id }, { config: { ...old, unsupported: [`Not installed: ${note}`] } });
        return null;
    }
}

export async function upgradePlugins() {
    for (const doc of await IntegrationModel.find()) if (isLegacy(doc.config as IntegrationConfig)) await upgradeLegacy(doc);
}
