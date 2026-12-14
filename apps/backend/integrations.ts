import { resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import {
    BrowseMarketplaceSchema,
    CreateIntegrationSchema,
    InstallPluginSchema,
    InstallServerSchema,
    IntegrationIdSchema,
    integrationName,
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
import { getAdapter, type RunIntegration } from "./adapters";
import { buildConfig, fetchServer, listPlugins, runtimeOf, searchPlugins, searchServers, sourceOf } from "./catalog";
import { fillServer, installPlugin, placeholders, pluginName, removePlugin, type PluginConfig } from "./plugins";
import { accessToken, cancelSignIn, hasManualAuth, remoteOf, signInState, signOut, startSignIn, TemporaryAuthError } from "./oauth";
import { plainlySafeUrl, projectKey, removeStrayCursorDirs, syncCursor } from "./cursorConfig";
import { quoteArg, show } from "./registryConfig";
import { mask } from "./mask";
import { neutralFolder, pinned, testStdio, type TestResult } from "./serverRun";
import { busyWorkspaces, errorKind, invalid, runningSessions } from "./shared";

type IntegrationDoc = {
    _id: unknown;
    auth?: unknown; // sign-in state, never sent to the browser
    name: string;
    trusted: boolean;
    config: unknown;
    values?: unknown; // [name, value] pairs a plugin's servers asked for
};

// Pairs, not an object: a name may hold a "." that Mongo doesn't allow in a key
const valuesOf = (doc: IntegrationDoc): Record<string, string> =>
    Object.fromEntries(Array.isArray(doc.values) ? (doc.values as [string, string][]) : []);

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
        unsupported: c.unsupported ?? [],
    };
};

const toRunIntegration = (i: IntegrationDoc): RunIntegration => ({
    name: i.name,
    trusted: i.trusted,
    config: withDefaults(i.config),
});

// A server name as the agents tell them apart: Claude turns other characters into "_" in tool
// names, and a name that differs only by case or punctuation would be confusing at best
const agentKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "_");

// A plugin's servers run as "<plugin>-<server>"; Claude's tool names are mcp__<server>__<tool>, so no "__"
const runName = (plugin: string, server: string) => {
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

// A plugin stored before the marketplace holds only its folder. It is installed the same way as any
// other (a copy in .AgenticRouter, servers taken out) on first use or at startup; if the folder is gone
// that is recorded on it and shown, and the run goes on without it.
const isLegacy = (c: IntegrationConfig) => c.kind === "plugin" && (c as { version?: string }).version === undefined;

async function upgradeLegacy(doc: IntegrationDoc & { _id: unknown }): Promise<PluginConfig | null> {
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

// A remote server with a stored sign-in gets "Authorization: Bearer <token>"; one the user gave an
// Authorization header by hand is left as it is. null = no token can be had, with the reason for the note.
async function withSignIn(doc: IntegrationDoc, server: string, run: RunIntegration): Promise<{ run: RunIntegration } | { note: string }> {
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

// A URL with a secret in it shows its origin only, or nothing if the secret is in the host part
function remoteSummary(c: Extract<IntegrationConfig, { kind: "http" | "sse" }>) {
    if (!c.secretUrl) return show(c.url);
    if (c.secretUrl === "host") return "(hidden: the address holds a secret)";
    try {
        return `${new URL(c.url).origin}/ (the rest of the address is hidden)`;
    } catch {
        return "(hidden: the address holds a secret)";
    }
}

// Name check and create happen one at a time, so two installs of the same (or a case-variant) name can't both pass
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
    const r = queue.then(fn);
    queue = r.catch(() => {});
    return r;
}

// Whether each remote server's last connection test said it wants a sign-in ("needs-auth" or a 401)
// ponytail: in-memory, so it only works with a single backend process and is empty after a restart
// Keyed by integration and server ("" = the integration itself)
const lastTest = new Map<string, boolean>();
const testKey = (id: string, server: string) => `${id}\0${server}`;
const wantsSignIn = (id: string, server: string) => lastTest.get(testKey(id, server)) === true;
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

// Runs fn with these projects held: no run, undo or other change can start in them meanwhile.
// `which` is read twice: after the claim it must not name a project that wasn't claimed.
// Claim and running check have no await between, as in holdWorkspace in User.ts.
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

// A plugin's server, or an item installed from the registry (not one typed in by hand)
const fromCatalog = (doc: IntegrationDoc, server: string) => server !== "" || (doc as { origin?: { catalog?: string } }).origin?.catalog === "registry";

// The folder a run in the project it is switched on in would use, else a neutral one
async function testFolder(doc: IntegrationDoc) {
    const [path] = (await WorkspaceModel.distinct("path", { integrations: String(doc._id) })) as string[];
    const ok = path && (await stat(path).then((s) => s.isDirectory(), () => false));
    return ok ? path : neutralFolder();
}

// Tests one server with the stored sign-in; a remote server's result is kept for needsAuth. What a failed server
// says is shown with its secrets masked.
async function testServer(doc: IntegrationDoc, server: string, run0: RunIntegration): Promise<TestResult> {
    const run = pinned(run0, fromCatalog(doc, server));
    const typed = Object.values(valuesOf(doc));
    const cwd = await testFolder(doc);
    if (run.config.kind === "stdio") return testStdio(run.config, cwd, typed);
    const r = await withSignIn(doc, server, run);
    const result: TestResult = "run" in r ? await getAdapter("claude").test(r.run, cwd) : { ok: false, status: "needs-auth", error: "The stored sign-in can't be used. Sign in again." };
    const wantsAuth = result.status === "needs-auth" || /\b401\b/.test(result.error ?? "");
    lastTest.set(testKey(String(doc._id), server), wantsAuth);
    if (!result.error || !("run" in r)) return result;
    return { ...result, error: mask(result.error, r.run.config, typed, 900) ?? "It couldn't be reached. The reason isn't shown, because it may hold a key or a password." };
}

// A connection test. A plugin is fine if its folder and every server that has its values are; the failures are named.
// remoteOnly: the test after an install, which starts no program
async function testIntegration(doc: IntegrationDoc & { name: string }, remoteOnly = false): Promise<TestResult> {
    const run = toRunIntegration(doc);
    if (run.config.kind !== "plugin") return testServer(doc, "", run);
    const result = await getAdapter("claude").test(run);
    const values = valuesOf(doc);
    const tests = run.config.servers.map(async (s) => {
        const config = remoteOnly && s.config.kind === "stdio" ? null : fillServer(s.config, values);
        const t = config && (await testServer(doc, s.name, { name: runName(doc.name, s.name), trusted: doc.trusted, config }));
        return t && !t.ok ? [`${s.name}: ${t.error ?? t.status}`] : [];
    });
    const failed = (await Promise.all(tests)).flat();
    if (!failed.length) return result;
    return { ok: false, status: "failed", error: [result.error, ...failed].filter(Boolean).join("\n") };
}

// A remote server added without a key is tried once, so the screen can offer "Sign in" if it answers 401
function testInBackground(id: unknown, announce: (m: OutgoingMessageType) => void) {
    void (async () => {
        const doc = await IntegrationModel.findById(id);
        const c = doc && withDefaults(doc.config);
        if (!doc || !c || c.kind === "stdio") return;
        if (c.kind === "plugin" ? !c.servers.some((s) => s.config.kind !== "stdio") : Object.keys(c.headers ?? {}).length) return;
        await testIntegration(doc, true);
        announce({ type: "integrations", payload: { integrations: await listIntegrations() } });
    })().catch((e) => console.error(`Background test failed: ${errorKind(e)}`));
}

// ---- Cursor's file ----

type Announce = (m: OutgoingMessageType) => void;
type CursorStatus = Extract<OutgoingMessageType, { type: "cursor-status" }>;
// Disk calls get a time limit: a stuck folder must not hold anything else
const realPath = (p: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((res) => (timer = setTimeout(() => res(resolve(p)), 5_000)));
    return Promise.race([realpath(p).catch(() => resolve(p)), late]).finally(() => clearTimeout(timer));
};

// What each project's tabs were last told, for tabs that connect later
const lastCursor = new Map<string, CursorStatus>();
export const cursorStatuses = () => [...lastCursor.values()];

// Projects on the same folder share one Cursor file, so they are synced together with whatever any of them
// has switched on. `leaving`: this project is being deleted and no longer counts. If any project of the folder
// can't be read, the file is left alone and that is reported (nothing is removed on a guess).
async function syncCursorOnce(me: { path: string }, id: string, real: string, announce: Announce, leaving: boolean) {
    const all = await WorkspaceModel.find().select("path cursorServers");
    if (leaving) lastCursor.delete(id); // a deleted project keeps no status
    const group: typeof all = [];
    for (const w of all) if ((await realPath(w.path)) === real) group.push(w);
    const live = group.filter((w) => !(leaving && String(w._id) === id));
    const send = (list: typeof group, r: Omit<CursorStatus["payload"], "workspaceId">) =>
        list.forEach((w) => {
            const m: CursorStatus = { type: "cursor-status", payload: { workspaceId: String(w._id), ...r } };
            if (!(leaving && String(w._id) === id)) lastCursor.set(String(w._id), m);
            announce(m);
        });
    const servers = new Map<string, RunIntegration>();
    const oauth = new Set<string>();
    const extra: CursorStatus["payload"]["problems"] = [];
    const before = [...new Set(group.flatMap((w) => w.cursorServers))];
    for (const w of live) {
        try {
            const r = await resolveRun(w._id, false);
            for (const s of r.integrations) if (!servers.has(s.name)) servers.set(s.name, s);
            r.oauth.forEach((n) => oauth.add(n));
            r.unfilled.forEach((n) => extra.push({ server: n, text: "It still needs values, so it wasn't written to Cursor." }));
        } catch (e) {
            console.error(`Cursor sync: a project's servers couldn't be read: ${errorKind(e)}`);
            return send(live, { written: before, problems: [{ text: "A project on this folder couldn't be read, so Cursor's file was left as it is." }], envVars: [] });
        }
    }
    const setAll = (names: string[]) => WorkspaceModel.updateMany({ _id: { $in: live.map((w) => w._id) } }, { cursorServers: names });
    // The names go on record before the file is touched, so a crash in between leaves entries the app still knows as its own
    await setAll([...new Set([...before, ...[...servers.values()].filter((r) => r.config.kind !== "plugin").map((r) => r.name)])]);
    const r = await syncCursor({ id: projectKey(real), path: me.path, cursorServers: before }, [...servers.values()], oauth, { extra, drop: !live.length, paths: live.map((w) => w.path) });
    await setAll(r.written);
    send(leaving && r.problems.length ? group : live, r);
}

// One queue per real folder, so a stuck folder stops only its own projects, and a call made for a project
// meanwhile makes it go round again with the latest state. Never throws: a Cursor problem must not fail an
// install, a switch or a run. Callers that hold a project don't wait for it, so a slow disk never keeps one busy.
const cursorChains = new Map<string, Promise<unknown>>();
async function cursorTurn(id: string, announce: Announce, leaving: boolean) {
    const me = await WorkspaceModel.findById(id).select("path");
    if (!me) return;
    const real = await realPath(me.path);
    // A sync queued for a project that has been deleted since ends at once when its turn comes
    const run = (cursorChains.get(real) ?? Promise.resolve()).then(() => (!leaving && deletedProjects.has(id) ? undefined : syncCursorOnce(me, id, real, announce, leaving)));
    const tail = run.catch(() => {});
    cursorChains.set(real, tail);
    void tail.then(() => cursorChains.get(real) === tail && cursorChains.delete(real));
    await run;
}
const cursorJobs = new Map<string, { again: boolean; leaving: boolean; done: Promise<void> }>();
export function syncCursorFor(workspaceId: unknown, announce: Announce, leaving = false): Promise<void> {
    const id = String(workspaceId);
    const running = cursorJobs.get(id);
    if (running) {
        running.again = true;
        running.leaving ||= leaving;
        return running.done;
    }
    const job = { again: false, leaving, done: Promise.resolve() };
    cursorJobs.set(id, job);
    job.done = (async () => {
        do {
            job.again = false;
            await cursorTurn(id, announce, job.leaving).catch((e) => console.error(`Cursor sync failed: ${errorKind(e)}`));
        } while (job.again);
        cursorJobs.delete(id);
    })();
    return job.done;
}
export const cursorIdle = async () => {
    while (cursorJobs.size) await Promise.all([...cursorJobs.values()].map((j) => j.done));
};

// Before a project is deleted: its entries and env files go too (what can't be removed is reported)
const deletedProjects = new Set<string>();
export const dropCursor = (w: { _id: unknown }, announce: Announce = () => {}) => {
    const id = String(w._id);
    deletedProjects.add(id);
    return syncCursorFor(id, announce, true).finally(() => deletedProjects.delete(id));
};

// At startup (not waited for): repairs what a crash left half-done, and removes folders no project owns
export async function syncAllCursor(announce: Announce) {
    const all = await WorkspaceModel.find().select("path cursorServers integrations");
    const keep = new Set<string>();
    for (const w of all) keep.add(projectKey(await realPath(w.path)));
    await Promise.all(all.filter((w) => w.cursorServers.length || w.integrations.length).map((w) => syncCursorFor(w._id, announce)));
    await removeStrayCursorDirs(keep, new Set(all.map((w) => w.path)));
}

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
