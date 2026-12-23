import {
    auth,
    discoverAuthorizationServerMetadata,
    discoverOAuthProtectedResourceMetadata,
    discoverOAuthServerInfo,
    refreshAuthorization,
    type OAuthClientProvider,
    type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { InvalidClientError, InvalidGrantError, OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError, UnauthorizedClientError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { lookup } from "node:dns/promises";
import type { IntegrationConfig } from "commons/types";
import { IntegrationModel } from "db/client";
import { fillServer } from "./plugins/read";

// Sign-in for remote MCP servers. What is stored never leaves the backend: not to the browser, not to the log.

// What is kept per server, in the integration's `auth` field under the server's name
// ("" = the integration is itself the server)
export type StoredAuth = {
    url: string; // the server these belong to; a changed URL voids them
    client?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    expiresAt?: number; // ms; absent = the server gave no lifetime
    // tokens.issuer is the authorization server the sign-in was made with; refresh tokens go only there
};
type AuthMap = Record<string, StoredAuth>;

// Adjustable so a script can test the time limit and the port
export const signInSettings = { port: 41789, timeoutMs: 5 * 60_000, fetchTimeoutMs: 15_000 };
const redirectUrl = () => `http://127.0.0.1:${signInSettings.port}/callback`;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_BODY = 1_000_000;

// https, or http on this computer; no user name or password in the address
export function safeUrl(u: string | URL): boolean {
    try {
        const url = new URL(u);
        if (url.username || url.password) return false;
        return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
    } catch {
        return false;
    }
}

// This computer or its network: loopback, private, link-local and unspecified addresses
export function isLocalHost(host: string): boolean {
    const h = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
    if (h.includes(":")) return h === "::" || h === "::1" || /^(fc|fd|fe[89ab])/.test(h) || h.startsWith("::ffff:");
    const p = h.split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !(n >= 0 && n < 256))) return false;
    const [a, b] = p as [number, number, number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
}

// A host name that resolves to a local address. `all`: every address must be local (a name that also
// has a public address is not "on this network"); otherwise one is enough (a target is refused if
// any of its addresses is local). A name that changes its answer between this check and the request isn't caught.
async function resolvesLocal(host: string, all = false): Promise<boolean> {
    if (/^[\d.]+$|:/.test(host)) return false; // an address, already judged by isLocalHost
    const found = await lookup(host, { all: true }).catch(() => []);
    return found.length > 0 && (all ? found.every((a) => isLocalHost(a.address)) : found.some((a) => isLocalHost(a.address)));
}

// The rule for what a sign-in may fetch, given the MCP server's own address: a server on this
// computer may use local services; any other server only reaches public https addresses.
async function mayFetch(url: URL, server: URL): Promise<boolean> {
    if (url.username || url.password) return false;
    const serverLoopback = LOOPBACK.has(server.hostname);
    if (url.protocol === "http:") return serverLoopback && LOOPBACK.has(url.hostname);
    if (url.protocol !== "https:") return false;
    // A server on this network (its own name may resolve to a private address) may use local services too
    if (isLocalHost(server.hostname) || (await resolvesLocal(server.hostname, true))) return true;
    return !isLocalHost(url.hostname) && !(await resolvesLocal(url.hostname));
}

// The body is read here, with the same time limit as the request and a size limit
async function readCapped(res: Response, signal: AbortSignal): Promise<Response> {
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BODY) throw new Error("The sign-in server's answer is too large.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    while (reader) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BODY) {
            void reader.cancel();
            throw new Error("The sign-in server's answer is too large.");
        }
        chunks.push(value);
    }
    return new Response(new Blob(chunks), { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Every request the SDK makes (discovery, registration, token) goes through here: the same rule
// for the address and for each redirect, a time limit, a size limit. Only GET follows redirects.
export const fetcherFor = (serverAddress: string) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const server = new URL(serverAddress);
    let url = new URL(input instanceof Request ? input.url : String(input));
    const signal = AbortSignal.timeout(signInSettings.fetchTimeoutMs);
    for (let hops = 0; hops < 5; hops++) {
        if (!(await mayFetch(url, server))) throw new Error("The server pointed to an address that isn't allowed (not https, or a service on this computer or network), so it wasn't used.");
        const res = await fetch(url, { ...init, redirect: "manual", signal });
        const next = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && next) {
            void res.body?.cancel();
            if ((init?.method ?? "GET") !== "GET") throw new Error("The sign-in server redirected a request that can't be redirected.");
            url = new URL(next, url);
            continue;
        }
        return readCapped(res, signal);
    }
    throw new Error("Too many redirects from the sign-in server.");
};

// ---- Storage ---------------------------------------------------------------------------

type Doc = { name: string; config: unknown; auth?: unknown; values?: unknown };

// The server as it runs: the integration's own address, or the named server of a plugin with its
// values filled in (a sign-in belongs to that address, not to the template). null = not remote or incomplete.
export function remoteOf(doc: Doc, server: string): { url: string; headers: Record<string, string> } | null {
    const c = doc.config as IntegrationConfig;
    if (c.kind === "http" || c.kind === "sse") return server === "" ? { url: c.url, headers: c.headers ?? {} } : null;
    if (c.kind !== "plugin") return null;
    const s = (c.servers ?? []).find((s) => s.name === server)?.config;
    if (!s || s.kind === "stdio") return null;
    const values = Object.fromEntries(Array.isArray(doc.values) ? (doc.values as [string, string][]) : []);
    const filled = fillServer(s, values);
    return filled && filled.kind !== "stdio" ? { url: filled.url, headers: filled.headers ?? {} } : null;
}
export const serverUrl = (doc: Doc, server: string) => remoteOf(doc, server)?.url ?? null;

export const hasManualAuth = (headers?: Record<string, string>) => Object.keys(headers ?? {}).some((k) => k.toLowerCase() === "authorization");

const authOf = (doc: Doc): AuthMap => (doc.auth && typeof doc.auth === "object" ? (doc.auth as AuthMap) : {});

// "ok": a token that is valid or can be refreshed. "dead": a sign-in was made for this address but
// can't be used any more (refused, or expired with nothing to refresh it): sign in again.
// "none": never signed in here, or for another address.
export function signInState(doc: Doc, server: string): "none" | "ok" | "dead" {
    const e = authOf(doc)[server];
    const url = serverUrl(doc, server);
    if (!e || !url || e.url !== url) return "none";
    const usable = !!e.tokens && (!e.expiresAt || e.expiresAt > Date.now() || !!e.tokens.refresh_token);
    return usable ? "ok" : "dead";
}
export const signedIn = (doc: Doc, server: string) => signInState(doc, server) === "ok";

// Changes to the stored map happen one at a time and never recreate a deleted integration.
// fn gets what is stored for the current address and returns the new entry, undefined to delete
// it, or KEEP to change nothing. Returns whether something was written.
export const KEEP = Symbol("keep");
let writes: Promise<unknown> = Promise.resolve();
function update(id: string, server: string, fn: (e: StoredAuth | undefined, url: string) => StoredAuth | undefined | typeof KEEP): Promise<boolean> {
    const run = writes.then(async () => {
        const doc = await IntegrationModel.findById(id).select("name config auth values");
        const url = doc && serverUrl(doc, server);
        if (!doc || !url) return false;
        const map = { ...authOf(doc) };
        const old = map[server]?.url === url ? map[server] : undefined;
        const next = fn(old, url);
        if (next === KEEP) return false;
        if (next) map[server] = next;
        else delete map[server];
        const r = await IntegrationModel.updateOne({ _id: id }, { auth: map });
        return r.matchedCount > 0;
    });
    writes = run.catch(() => {});
    return run;
}

const withExpiry = (tokens: OAuthTokens): { tokens: OAuthTokens; expiresAt?: number } => ({
    tokens,
    expiresAt: typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : undefined,
});

// ---- Tokens ----------------------------------------------------------------------------

export class TemporaryAuthError extends Error {}

// Refused for good (bad or revoked refresh token, unknown client) as opposed to "try again later"
// Only these three errors on a 4xx answer count; access_denied, a firewall's 403 and any 5xx are temporary
const refused = (e: unknown, status: number) =>
    (e instanceof InvalidGrantError || e instanceof InvalidClientError || e instanceof UnauthorizedClientError) && status >= 400 && status < 500;

const sameServer = (a: string | URL, b: string | URL) => new URL(a).href === new URL(b).href;

// A refresh token may be used once, so callers for the same server share one refresh
const refreshing = new Map<string, Promise<string | null>>();

// A token valid for at least 60 more seconds, refreshed if needed. null = sign in again.
// Throws TemporaryAuthError when the sign-in service couldn't be reached: the stored sign-in stays.
export function accessToken(id: string, server: string): Promise<string | null> {
    const key = `${id}\0${server}`;
    let p = refreshing.get(key);
    if (!p) {
        p = tokenFor(id, server).finally(() => refreshing.delete(key));
        refreshing.set(key, p);
    }
    return p;
}

async function tokenFor(id: string, server: string, retried = false): Promise<string | null> {
    const doc = await IntegrationModel.findById(id).select("name config auth values");
    const remote = doc && remoteOf(doc, server);
    const e = doc ? authOf(doc)[server] : undefined;
    if (!remote || !e?.tokens || e.url !== remote.url) return null;
    if (!e.expiresAt || e.expiresAt - Date.now() > 60_000) return e.tokens.access_token;
    if (!e.tokens.refresh_token || !e.client) return null;
    const sent = e.tokens.refresh_token;
    const issuer = e.tokens.issuer ?? e.client.issuer; // tokens saved without an issuer: the client's says where it was registered
    // Nothing is written unless the stored refresh token is still the one that was sent: a newer
    // sign-in or refresh must not be overwritten by this one finishing late
    const again = (applied: boolean) => (applied || retried ? null : tokenFor(id, server, true));
    let fresh: OAuthTokens;
    let status = 0; // of the last answer
    try {
        const base = fetcherFor(remote.url);
        const fetchFn: typeof base = async (...a) => {
            const res = await base(...a);
            status = res.status;
            return res;
        };
        // The server's own metadata is read first: if it names another sign-in service, that service is not contacted at all
        const named = await discoverOAuthProtectedResourceMetadata(remote.url, undefined, fetchFn).then((m) => m.authorization_servers ?? [], () => []);
        if (issuer && named.length && !named.some((x) => sameServer(x, issuer))) {
            const applied = await update(id, server, (old) => (old?.tokens?.refresh_token === sent ? { ...old, tokens: undefined, expiresAt: undefined } : KEEP));
            return again(applied);
        }
        const info = await discoverOAuthServerInfo(remote.url, { fetchFn });
        // The server may list several sign-in services; ours is used if it is among them
        let asUrl = info.authorizationServerUrl;
        let asMeta = info.authorizationServerMetadata;
        if (issuer && !sameServer(asUrl, issuer) && named.some((x) => sameServer(x, issuer))) {
            asUrl = issuer;
            asMeta = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
        }
        // The refresh token goes only to the authorization server that issued it. A server that
        // answered the metadata request with an error makes the SDK fall back to another address.
        if (!issuer || !sameServer(asUrl, issuer)) {
            // The server's own metadata loaded and names another sign-in service: this sign-in is no longer
            // valid and the user signs in again. Without that metadata the SDK only guessed an address: try again later.
            if (!info.resourceMetadata) throw new TemporaryAuthError("The sign-in service isn't the one this sign-in was made with.");
            const applied = await update(id, server, (old) => (old?.tokens?.refresh_token === sent ? { ...old, tokens: undefined, expiresAt: undefined } : KEEP));
            return again(applied);
        }
        const resource = info.resourceMetadata?.resource;
        fresh = await refreshAuthorization(asUrl, {
            metadata: asMeta,
            clientInformation: e.client,
            refreshToken: sent,
            resource: resource ? new URL(resource) : undefined,
            fetchFn,
        });
    } catch (err) {
        if (err instanceof TemporaryAuthError) throw err;
        if (!refused(err, status)) throw new TemporaryAuthError("The sign-in service couldn't be reached.", { cause: err });
        // Marked as dead, not forgotten: the screen keeps offering "Sign in" and runs keep naming the server
        const applied = await update(id, server, (old) => (old?.tokens?.refresh_token === sent ? { ...old, tokens: undefined, expiresAt: undefined } : KEEP));
        return again(applied);
    }
    // The rotated refresh token is saved before the access token is handed out
    const applied = await update(id, server, (old, u) => (old?.tokens?.refresh_token === sent ? { ...old, url: u, ...withExpiry({ ...fresh, issuer }) } : KEEP));
    return applied ? fresh.access_token : again(applied);
}

// Cancels a running sign-in and deletes the stored one; the server is asked to revoke the token
// if it offers that and is the one that issued it
export async function signOut(id: string, server: string): Promise<void> {
    await cancelSignIn(id, "You signed out, so the sign-in was cancelled.", server);
    const doc = await IntegrationModel.findById(id).select("name config auth values");
    const e = doc ? authOf(doc)[server] : undefined;
    await update(id, server, () => undefined);
    const token = e?.tokens?.refresh_token ?? e?.tokens?.access_token;
    if (!e || !token || !e.client || !e.tokens?.issuer) return;
    try {
        const fetchFn = fetcherFor(e.url);
        const info = await discoverOAuthServerInfo(e.url, { fetchFn });
        if (!sameServer(info.authorizationServerUrl, e.tokens.issuer)) return; // not the service that issued it: it gets nothing
        const endpoint = (info.authorizationServerMetadata as { revocation_endpoint?: string } | undefined)?.revocation_endpoint;
        if (!endpoint) return;
        const body = new URLSearchParams({ token, client_id: e.client.client_id });
        if (e.client.client_secret) body.set("client_secret", e.client.client_secret);
        await fetchFn(endpoint, { method: "POST", body });
    } catch {
        // Best effort: the stored sign-in is already gone, and a server that can't revoke has nothing more to do
    }
}

// ---- Signing in ------------------------------------------------------------------------

type Finish = (result: { ok: boolean; message?: string }) => void;
type SignIn = { id: string; server: string; end: (message?: string) => Promise<void> };
let current: SignIn | null = null;

const page = (text: string, status = 200) =>
    new Response(`<!doctype html><meta charset="utf-8"><title>AgenticRouter</title><body style="font-family:system-ui;padding:2rem"><p>${text}</p>`, {
        status,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" }, // no kept-open connection to a server that is about to stop
    });

// The answer to the browser goes out first; the listener is closed a moment later
const endSoon = (end: (m?: string) => Promise<void>, message?: string) => void setTimeout(() => void end(message), 100);

const sameUrl = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

// A claimed address that isn't a URL is shown as plain text (cleaned: it comes from the server)
const hostOf = (u: string) => {
    try {
        return new URL(u).host;
    } catch {
        return `"${String(u).replace(/[^\w.:/@-]/g, "?").slice(0, 60)}"`;
    }
};

// A note for the screen when the issuer (as discovered and as the metadata claims it), the authorization
// page and the token service are not all on the same host. Some real services do this, so it is a hint, not a block.
function sitesNote(d?: OAuthDiscoveryState): string | undefined {
    const m = d?.authorizationServerMetadata;
    if (!m) return undefined;
    const hosts = new Set([String(d.authorizationServerUrl), m.issuer, m.authorization_endpoint, m.token_endpoint].map(hostOf));
    return hosts.size > 1 ? `This server's sign-in uses more than one host: ${[...hosts].join(", ")}. Some services do that. Continue only if these belong to the service you are signing in to.` : undefined;
}

const NO_REGISTRATION =
    "This server doesn't let apps sign in by themselves (no dynamic client registration). Add an Authorization header with a token for it instead.";

// Ends a running sign-in for this integration (it was uninstalled, or a newer one replaces it)
export const cancelSignIn = (id: string, message = "The sign-in was cancelled.", server?: string) =>
    current?.id === id && (server === undefined || current.server === server) ? current.end(message) : Promise.resolve();

// Opens the callback port and returns the page to sign in on. `finish` is called once, when it
// ends: signed in, refused, failed, cancelled or timed out. The port is closed before that.
export async function startSignIn(id: string, server: string, finish: Finish): Promise<{ url: string; host: string; warning?: string }> {
    const doc = await IntegrationModel.findById(id).select("name config auth values");
    const remote = doc && remoteOf(doc, server);
    if (!doc || !remote) throw new Error("Integration not found, or a value it needs isn't filled in yet.");
    const url = remote.url;
    if (hasManualAuth(remote.headers)) throw new Error("This server has an Authorization header set by hand, which is used instead of signing in.");
    if (!safeUrl(url)) throw new Error("Signing in needs an https address (or one on this computer), without a user name or password in it.");
    const base = fetcherFor(url);
    let lastStatus = 0; // of the last answer: tells "try again later" from "refused" when registering
    const fetchFn: typeof base = async (...a) => {
        const res = await base(...a);
        lastStatus = res.status;
        return res;
    };
    if (current) await current.end("Another sign-in was started, so this one was cancelled.");

    const stored = authOf(doc)[server];
    let state: string | null = crypto.randomUUID() + crypto.randomUUID();
    let verifier = "";
    let client = stored?.url === url ? stored.client : undefined;
    let tokens: OAuthTokens | undefined;
    let found: OAuthDiscoveryState | undefined; // what discovery found: the issuer to check the callback against
    let ended = false;
    let urlSent = false;
    let timer: ReturnType<typeof setTimeout>;
    let listener: ReturnType<typeof Bun.serve> | undefined;
    let sent: (u: string) => void;
    let failed: (e: Error) => void;
    const authorizeUrl = new Promise<string>((res, rej) => ((sent = res), (failed = rej)));
    authorizeUrl.catch(() => {}); // the caller awaits it; an end before that is reported by the throw below

    const end = async (message?: string) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        if (current === me) current = null;
        await listener?.stop(true);
        failed(new Error(message ?? "The sign-in ended."));
        // Before the page was handed out, the caller gets the error as the answer to its request
        if (urlSent) finish(message ? { ok: false, message } : { ok: true });
    };
    const me: SignIn = { id, server, end };

    const provider: OAuthClientProvider = {
        get redirectUrl() {
            return redirectUrl();
        },
        get clientMetadata() {
            return {
                client_name: "AgenticRouter",
                redirect_uris: [redirectUrl()],
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
            };
        },
        state: () => state!,
        clientInformation: () => client,
        saveClientInformation: (i) => void (client = i),
        // Always a fresh authorization: an older token would make the SDK refresh instead
        tokens: () => undefined,
        saveTokens: (t) => void (tokens = t),
        saveCodeVerifier: (v) => void (verifier = v),
        codeVerifier: () => verifier,
        invalidateCredentials: () => void (client = undefined),
        saveDiscoveryState: (d) => void (found = d),
        redirectToAuthorization: (u) => {
            if (!safeUrl(u)) throw new Error("The server's sign-in page isn't an https address, so it wasn't opened.");
            urlSent = true;
            sent(u.href);
        },
    };

    const callback = async (req: Request): Promise<Response> => {
        const u = new URL(req.url);
        if (req.method !== "GET" || u.pathname !== "/callback") return page("Nothing to see here.", 404);
        // Exact comparison, and the value works once
        const got = u.searchParams.get("state");
        if (!state || got === null || got.length !== state.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(state))) {
            return page("This sign-in link doesn't match the one the app started. Go back to AgenticRouter and try again.", 400);
        }
        state = null;
        if (u.searchParams.has("error")) {
            const denied = u.searchParams.get("error") === "access_denied";
            endSoon(end, denied ? "The sign-in was declined on the server's page." : "The server refused the sign-in.");
            return page("The sign-in didn't go through. You can close this tab and go back to AgenticRouter.", 400);
        }
        // RFC 9207: the answer must come from the service that was asked (a mixed-up service is refused)
        const iss = u.searchParams.get("iss");
        const meta = found?.authorizationServerMetadata as { issuer?: string; authorization_response_iss_parameter_supported?: boolean } | undefined;
        const expected = String(meta?.issuer ?? found?.authorizationServerUrl ?? "");
        if ((iss !== null && !sameUrl(iss, expected)) || (iss === null && meta?.authorization_response_iss_parameter_supported)) {
            endSoon(end, "The answer came from a different service than the one the sign-in was started with, so it wasn't used.");
            return page("The sign-in didn't go through. You can close this tab and go back to AgenticRouter.", 400);
        }
        const code = u.searchParams.get("code");
        try {
            if (!code) throw new Error("The server didn't send a sign-in code.");
            await auth(provider, { serverUrl: url, authorizationCode: code, fetchFn });
            if (ended) return page("This sign-in was cancelled. Go back to AgenticRouter.", 400);
            const saved = await update(id, server, (_old, u2) => ({ url: u2, client, ...withExpiry(tokens!) }));
            if (!saved) throw new Error("The integration was removed or changed meanwhile.");
        } catch (e) {
            endSoon(end, e instanceof Error && !(e instanceof OAuthError) ? e.message : "The server didn't accept the sign-in.");
            return page("The sign-in didn't go through. You can close this tab and go back to AgenticRouter.", 400);
        }
        endSoon(end);
        return page("Signed in. You can close this tab and go back to AgenticRouter.");
    };

    try {
        listener = Bun.serve({ hostname: "127.0.0.1", port: signInSettings.port, fetch: callback });
    } catch {
        throw new Error(`Port ${signInSettings.port} on this computer is in use, so signing in can't start. Close what uses it and try again.`);
    }
    current = me;
    timer = setTimeout(() => void end("The sign-in took longer than 5 minutes, so it was cancelled."), signInSettings.timeoutMs);
    try {
        const result = await auth(provider, { serverUrl: url, fetchFn });
        if (result === "AUTHORIZED") throw new Error("The server didn't ask for a sign-in.");
    } catch (e) {
        await end(e instanceof Error ? e.message : "Couldn't start the sign-in.");
        const m = e instanceof Error ? e.message : "";
        if (/dynamic client registration/i.test(m)) throw new Error(NO_REGISTRATION);
        if (!client && !(e instanceof TemporaryAuthError)) {
            // Failed while registering (the only step that has no client yet): say what kind of failure it was
            const later = lastStatus >= 500 || lastStatus === 429 || e instanceof ServerError || e instanceof TemporarilyUnavailableError || e instanceof TooManyRequestsError;
            if (e instanceof OAuthError && !later) throw new Error("The server refused to register this app, so signing in isn't possible.");
            if (e instanceof OAuthError) throw new Error("The server couldn't register this app right now. Try again later.");
            if (!(e instanceof Error) || /abort|timed? ?out|fetch failed|connect/i.test(m)) throw new Error("The sign-in service couldn't be reached. Try again later.");
        }
        throw new Error(m || "Couldn't start the sign-in.");
    }
    // Whatever goes wrong from here to the answer closes the port
    try {
        const link = await authorizeUrl;
        return { url: link, host: new URL(link).host, warning: sitesNote(found) };
    } catch (e) {
        await end(e instanceof Error ? e.message : "Couldn't start the sign-in.");
        throw e;
    }
}
