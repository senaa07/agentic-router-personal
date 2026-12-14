import type { Integration, IntegrationConfig } from "commons/types";
import { IntegrationModel } from "db/client";
import { fillServer } from "./plugins/read";
import { hasManualAuth, remoteOf, signInState } from "./oauth";
import { show, quoteArg } from "./registryConfig";
import { valuesOf, withDefaults, type IntegrationDoc } from "./names";

// A URL with a secret in it shows its origin only
function remoteSummary(c: Extract<IntegrationConfig, { kind: "http" | "sse" }>) {
    if (!c.secretUrl) return show(c.url);
    try {
        return `${new URL(c.url).origin}/ (the rest of the address is hidden)`;
    } catch {
        return "(hidden: the address holds a secret)";
    }
}

// Whether each remote server's last connection test said it wants a sign-in ("needs-auth" or a 401)
// ponytail: in-memory, so it only works with a single backend process and is empty after a restart
// Keyed by integration and server ("" = the integration itself)
export const lastTest = new Map<string, boolean>();
export const testKey = (id: string, server: string) => `${id}\0${server}`;
export const wantsSignIn = (id: string, server: string) => lastTest.get(testKey(id, server)) === true;
// The screen offers "Sign in": the last test wanted it and no valid sign-in is stored, or the stored one is dead.
// The dead state is in the database, so this holds after a restart too.
const needsSignIn = (doc: IntegrationDoc, server: string) => {
    const remote = remoteOf(doc, server);
    if (!remote || hasManualAuth(remote.headers)) return false;
    const state = signInState(doc, server);
    return state === "dead" || (state === "none" && wantsSignIn(String(doc._id), server));
};

// Where it was installed from; nothing for what was added by hand
const originOf = (i: IntegrationDoc): { origin?: Integration["origin"] } => {
    const o = (i as { origin?: Integration["origin"] }).origin;
    return o && (o.catalog === "registry" || o.catalog === "plugins") && typeof o.name === "string" ? { origin: { catalog: o.catalog, name: o.name, ...(typeof o.version === "string" && { version: o.version }) } } : {};
};

// What the browser sees: never the env/header values, which are usually API keys
function toClientIntegration(i: IntegrationDoc): Integration {
    const c = withDefaults(i.config);
    const base = { id: String(i._id), name: i.name, kind: c.kind, trusted: i.trusted };
    if (c.kind === "plugin") {
        return {
            ...base,
            summary: c.source || c.path,
            secretKeys: [],
            parts: c.parts,
            missing: c.missing,
            unsupported: c.unsupported,
            servers: c.servers.map((s) => s.name),
            serversMissing: c.servers.filter((s) => !fillServer(s.config, valuesOf(i))).map((s) => s.name),
            serversNeedingAuth: c.servers.map((s) => s.name).filter((n) => needsSignIn(i, n)),
            signedIn: c.servers.map((s) => s.name).filter((n) => signInState(i, n) === "ok"),
            ...originOf(i),
        };
    }
    return {
        ...base,
        summary: c.kind === "stdio" ? (c.secretArgs ? show(c.command) : [c.command, ...c.args].map(quoteArg).join(" ")) : remoteSummary(c),
        // ?? {}: records saved before the schema kept empty objects have no env/headers
        secretKeys: Object.keys((c.kind === "stdio" ? c.env : c.headers) ?? {}),
        ...(c.kind === "stdio" ? {} : { needsAuth: needsSignIn(i, ""), signedIn: signInState(i, "") === "ok" ? [""] : [] }),
        ...originOf(i),
    };
}

export async function listIntegrations(): Promise<Integration[]> {
    const all = await IntegrationModel.find().sort({ createdAt: 1 });
    return all.map(toClientIntegration);
}
