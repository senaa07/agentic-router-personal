import { homedir } from "node:os";
import { join, sep } from "node:path";
import { type IntegrationConfig, integrationName } from "commons/types";
import { ROOT } from "../../../lib/paths";

export type PluginConfig = Extract<IntegrationConfig, { kind: "plugin" }>;

// Where things live; the env names let tests keep everything in a temp folder
const appRoot = () => process.env.AGENTICROUTER_ROOT ?? ROOT;
export const pluginsDir = () => join(appRoot(), "plugins");
export const dataDir = (name: string) => join(appRoot(), "plugins-data", name);
export const codexHome = () => process.env.CODEX_HOME ?? join(homedir(), ".codex");
export const codexCacheDir = (name: string) => join(codexHome(), "plugins", "cache", "agenticrouter", name);
export const codexPluginKey = (name: string) => `${name}@agenticrouter`;

export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

// The catalogue's name in the form the app allows (letters, numbers, dashes, max 40)
export function pluginName(catalogName: string): string {
    const n = catalogName.slice(0, 200).replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
    if (!integrationName.safeParse(n).success) throw new Error(`The plugin name "${catalogName.slice(0, 60)}" can't be turned into a valid name.`);
    return n;
}

// The version ends up in a path
export const safeVersion = (v: string) => v.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 40) || "local";

export const asList = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
