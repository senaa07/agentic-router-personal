import type { IntegrationConfig } from "commons/types";
import { IntegrationModel, WorkspaceModel } from "db/client";
import type { RunIntegration } from "../../adapters/index";
import { fillServer } from "./plugins/read";
import type { PluginConfig } from "./plugins/paths";
import { accessToken, hasManualAuth, signInState, TemporaryAuthError } from "./oauth";
import { plainlySafeUrl } from "../cursor/cursorConfig";
import { pinned } from "./serverRun";
import { errorKind } from "../../lib/errors";
import { agentKey, runName, toRunIntegration, valuesOf, type IntegrationDoc } from "./names";
import { isLegacy, upgradeLegacy } from "./upgrade";
import { wantsSignIn } from "./list";

// A remote server with a stored sign-in gets "Authorization: Bearer <token>"; one the user gave an
// Authorization header by hand is left as it is. null = no token can be had, with the reason for the note.
export async function withSignIn(doc: IntegrationDoc, server: string, run: RunIntegration): Promise<{ run: RunIntegration } | { note: string }> {
    const c = run.config;
    if (c.kind === "stdio" || c.kind === "plugin" || hasManualAuth(c.headers) || signInState(doc, server) === "none") return { run };
    try {
        const token = await accessToken(String(doc._id), server);
        if (!token) return { note: `${run.name} (sign in again)` };
        return { run: { ...run, config: { ...c, headers: { ...c.headers, Authorization: `Bearer ${token}` } } } };
    } catch (e) {
        if (!(e instanceof TemporaryAuthError)) throw e;
        console.error(`Sign-in refresh for "${run.name}" failed: ${errorKind(e.cause ?? e)}`);
        return { note: `${run.name} (its sign-in service couldn't be reached)` };
    }
}

export const skippedNote = (names: string[]) => (names.length ? `_Left out MCP servers that need a sign-in: ${names.join(", ")}._\n\n` : "");

// What a run gets for a project: its switched-on integrations, a plugin as its own entry
// plus its servers as "<plugin>-<server>" (trusted together with the plugin). A server still
// missing a value or a sign-in is left out (named in `skipped`), and so is a plugin that
// couldn't be installed; none of these stops the run.
// tokens: false = the servers as stored (no Authorization header from a sign-in), for Cursor's file;
// `oauth` then names the signed-in ones and `unfilled` the plugin servers still missing a value.
export async function resolveRun(workspaceId: unknown, tokens = true): Promise<{ integrations: RunIntegration[]; skipped: string[]; oauth: Set<string>; unfilled: string[] }> {
    const workspace = await WorkspaceModel.findById(workspaceId).select("integrations");
    const oauth = new Set<string>();
    const unfilled: string[] = [];
    if (!workspace?.integrations.length) return { integrations: [], skipped: [], oauth, unfilled };
    const docs = await IntegrationModel.find({ _id: { $in: workspace.integrations } }).sort({ createdAt: 1 });
    const runs: RunIntegration[] = [];
    const skipped: string[] = [];
    const add = async (doc: IntegrationDoc, server: string, run0: RunIntegration, filled = false) => {
        // The one place a run's command is adjusted, for Claude, Codex, Cursor's launcher and Test alike
        const run = pinned(run0, fromCatalog(doc, server));
        if (!tokens) {
            // For Cursor's file (stdio servers always go through a launcher there): a remote address is written as it is only if
            // its record says it came from the registry with nothing typed into it, or it is plainly safe; otherwise it becomes a ${env:NAME} reference
            const o = (doc as { origin?: { catalog?: string; typedUrl?: boolean } }).origin;
            const c0 = run.config;
            const asIs = (o?.catalog === "registry" && o.typedUrl === false) || (!filled && c0.kind !== "stdio" && c0.kind !== "plugin" && plainlySafeUrl(c0.url));
            const c: IntegrationConfig = c0.kind === "stdio" || c0.kind === "plugin" ? c0 : !c0.secretUrl && !filled && asIs ? c0 : { ...c0, secretUrl: c0.secretUrl ?? "path" };
            runs.push({ ...run, config: c });
            if ((c.kind === "http" || c.kind === "sse") && !hasManualAuth(c.headers) && (signInState(doc, server) !== "none" || wantsSignIn(String(doc._id), server))) oauth.add(run.name);
            return;
        }
        const r = await withSignIn(doc, server, run);
        if ("run" in r) runs.push(r.run);
        else skipped.push(r.note);
    };
    for (const doc of docs) {
        let run = toRunIntegration(doc);
        if (isLegacy(doc.config as IntegrationConfig)) {
            const upgraded = await upgradeLegacy(doc);
            if (!upgraded) continue;
            run = toRunIntegration({ ...doc.toObject(), config: upgraded });
        }
        const plugin = run.config as PluginConfig;
        if (plugin.kind !== "plugin") {
            await add(doc, "", run);
            continue;
        }
        runs.push(run);
        const values = valuesOf(doc);
        for (const s of plugin.servers) {
            const config = fillServer(s.config, values);
            // A value typed for the address would show in plain text in Cursor's file (a default was filled in at install)
            const filled = s.config.kind !== "stdio" && s.config.url.includes("${");
            if (config) await add(doc, s.name, { name: runName(doc.name, s.name), trusted: doc.trusted, config }, filled);
            else unfilled.push(runName(doc.name, s.name));
        }
    }
    // Backstop: a trusted plugin's server must never run under an untrusted entry's name (or the other way round)
    const seen = new Map<string, string>();
    for (const r of runs) {
        const k = agentKey(r.name);
        if (seen.has(k)) throw new Error(`"${r.name}" and "${seen.get(k)}" would run under the same server name. Switch off or remove one of them.`);
        seen.set(k, r.name);
    }
    return { integrations: runs, skipped, oauth, unfilled };
}

export const resolveIntegrations = async (workspaceId: unknown) => (await resolveRun(workspaceId)).integrations;

// A plugin's server, or an item installed from the registry (not one typed in by hand)
export const fromCatalog = (doc: IntegrationDoc, server: string) => server !== "" || (doc as { origin?: { catalog?: string } }).origin?.catalog === "registry";
