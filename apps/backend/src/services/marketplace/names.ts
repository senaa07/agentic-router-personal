import { integrationName, type IntegrationConfig } from "commons/types";
import { IntegrationModel } from "db/client";
import type { RunIntegration } from "../../adapters/index";

export type IntegrationDoc = {
    _id: unknown;
    auth?: unknown; // sign-in state, never sent to the browser
    name: string;
    trusted: boolean;
    config: unknown;
    values?: unknown; // [name, value] pairs a plugin's servers asked for
};

// Pairs, not an object: a name may hold a "." that Mongo doesn't allow in a key
export const valuesOf = (doc: IntegrationDoc): Record<string, string> =>
    Object.fromEntries(Array.isArray(doc.values) ? (doc.values as [string, string][]) : []);

// Plugins stored before the marketplace hold only { kind, path }
export const withDefaults = (config: unknown): IntegrationConfig => {
    const c = config as IntegrationConfig;
    if (c.kind !== "plugin") return c;
    return {
        ...c,
        version: c.version ?? "",
        source: c.source ?? "",
        servers: c.servers ?? [],
        parts: c.parts ?? { skills: [], commands: [], agents: [], hooks: false },
        missing: c.missing ?? [],
        unsupported: c.unsupported ?? [],
    };
};

export const toRunIntegration = (i: IntegrationDoc): RunIntegration => ({
    name: i.name,
    trusted: i.trusted,
    config: withDefaults(i.config),
});

// A server name as the agents tell them apart: Claude turns other characters into "_" in tool
// names, and a name that differs only by case or punctuation would be confusing at best
export const agentKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "_");

// A plugin's servers run as "<plugin>-<server>"; Claude's tool names are mcp__<server>__<tool>, so no "__"
export const runName = (plugin: string, server: string) => {
    if (!integrationName.safeParse(server).success) {
        throw new Error(`Plugin "${plugin}" has a server named "${server}". Server names are letters, numbers and dashes (max 40).`);
    }
    return `${plugin}-${server}`;
};

// Every name the agents will see among all stored integrations, plugin servers included
async function usedNames(): Promise<string[]> {
    const docs = await IntegrationModel.find().select("name config");
    return docs.flatMap((d) => {
        const c = withDefaults(d.config);
        return [d.name, ...(c.kind === "plugin" ? c.servers.map((s) => runName(d.name, s.name)) : [])];
    });
}

// Throws if any of these names would be seen as an existing one (installing a plugin passes all of its server names too)
export async function assertNamesFree(names: string[]) {
    const used = new Set((await usedNames()).map(agentKey));
    const seen = new Set<string>();
    for (const n of names) {
        const k = agentKey(n);
        if (used.has(k) || seen.has(k)) throw new Error(`The name "${n}" is already used by another integration or plugin server.`);
        seen.add(k);
    }
}

// Name check and create happen one at a time, so two installs of the same (or a case-variant) name can't both pass
let queue: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
    const r = queue.then(fn);
    queue = r.catch(() => {});
    return r;
}
