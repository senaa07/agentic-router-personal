import {
    auth,
    discoverOAuthServerInfo,
    refreshAuthorization,
    type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { IntegrationConfig } from "commons/types";
import { IntegrationModel } from "db/client";

// Sign-in for remote MCP servers. What is stored never leaves the backend: not to the browser, not to the log.

// What is kept per server, in the integration's `auth` field under the server's name
// ("" = the integration is itself the server)
export type StoredAuth = {
    url: string; // the server these belong to; a changed URL voids them
    client?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    expiresAt?: number; // ms; absent = the server gave no lifetime
};
type AuthMap = Record<string, StoredAuth>;

// Adjustable so a script can test the time limit and the port
export const signInSettings = { port: 41789, timeoutMs: 5 * 60_000, fetchTimeoutMs: 15_000 };
const redirectUrl = () => `http://127.0.0.1:${signInSettings.port}/callback`;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
// https, or http on this computer
export function safeUrl(u: string | URL): boolean {
    try {
        const url = new URL(u);
        return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
    } catch {
        return false;
    }
}

// Every request the SDK makes (discovery, registration, token) goes through here: same rule for
// the address and for redirects, and a time limit. Only GET follows redirects.
async function safeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    let url = new URL(input instanceof Request ? input.url : String(input));
    for (let hops = 0; hops < 5; hops++) {
        if (!safeUrl(url)) throw new Error("The server pointed to an address that isn't https (or on this computer), so it wasn't used.");
        const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(signInSettings.fetchTimeoutMs) });
        const next = res.headers.get("location");
        if (res.status < 300 || res.status >= 400 || !next) return res;
        if ((init?.method ?? "GET") !== "GET") throw new Error("The sign-in server redirected a request that can't be redirected.");
        url = new URL(next, url);
    }
    throw new Error("Too many redirects from the sign-in server.");
}

// ---- Storage ---------------------------------------------------------------------------

type Doc = { name: string; config: unknown; auth?: unknown };

// The server's address: the integration's own URL, or the named server of a plugin
export function serverUrl(doc: Doc, server: string): string | null {
    const c = doc.config as IntegrationConfig;
    if (c.kind === "http" || c.kind === "sse") return server === "" ? c.url : null;
    if (c.kind === "plugin") {
        const s = (c.servers ?? []).find((s) => s.name === server)?.config;
        return s && s.kind !== "stdio" ? s.url : null;
    }
    return null;
}

export const hasManualAuth = (headers?: Record<string, string>) => Object.keys(headers ?? {}).some((k) => k.toLowerCase() === "authorization");

const authOf = (doc: Doc): AuthMap => (doc.auth && typeof doc.auth === "object" ? (doc.auth as AuthMap) : {});

// A sign-in is stored for this server, and for the address it has now
export function signedIn(doc: Doc, server: string): boolean {
    const e = authOf(doc)[server];
    const url = serverUrl(doc, server);
    return !!e?.tokens && !!url && e.url === url && (!e.expiresAt || e.expiresAt > Date.now() || !!e.tokens.refresh_token);
}

// Changes to the stored map happen one at a time and never recreate a deleted integration.
// Returns false if the integration (or its server) is gone or its address changed.
let writes: Promise<unknown> = Promise.resolve();
function update(id: string, server: string, fn: (e: StoredAuth | undefined, url: string) => StoredAuth | undefined): Promise<boolean> {
    const run = writes.then(async () => {
        const doc = await IntegrationModel.findById(id).select("name config auth");
        const url = doc && serverUrl(doc, server);
        if (!doc || !url) return false;
        const map = { ...authOf(doc) };
        const old = map[server]?.url === url ? map[server] : undefined;
        const next = fn(old, url);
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
const refused = (e: unknown) =>
    e instanceof OAuthError && !(e instanceof ServerError || e instanceof TemporarilyUnavailableError || e instanceof TooManyRequestsError);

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

async function tokenFor(id: string, server: string): Promise<string | null> {
    const doc = await IntegrationModel.findById(id).select("name config auth");
    const url = doc && serverUrl(doc, server);
    const e = doc ? authOf(doc)[server] : undefined;
    if (!doc || !url || !e?.tokens || e.url !== url) return null;
    if (!e.expiresAt || e.expiresAt - Date.now() > 60_000) return e.tokens.access_token;
    if (!e.tokens.refresh_token || !e.client) return null;
    let fresh: OAuthTokens;
    try {
        const info = await discoverOAuthServerInfo(url, { fetchFn: safeFetch });
        const resource = info.resourceMetadata?.resource;
        fresh = await refreshAuthorization(info.authorizationServerUrl, {
            metadata: info.authorizationServerMetadata,
            clientInformation: e.client,
            refreshToken: e.tokens.refresh_token,
            resource: resource ? new URL(resource) : undefined,
            fetchFn: safeFetch,
        });
    } catch (err) {
        if (!refused(err)) throw new TemporaryAuthError("The sign-in service couldn't be reached.", { cause: err });
        await update(id, server, (old) => (old ? { ...old, tokens: undefined, expiresAt: undefined } : old));
        return null;
    }
    // The rotated refresh token is saved before the access token is handed out
    const saved = await update(id, server, (old, u) => (old ? { ...old, url: u, ...withExpiry(fresh) } : old));
    return saved ? fresh.access_token : null;
}

// Deletes the stored sign-in; the server is asked to revoke the token if it offers that
export async function signOut(id: string, server: string): Promise<void> {
    const doc = await IntegrationModel.findById(id).select("name config auth");
    const e = doc ? authOf(doc)[server] : undefined;
    await update(id, server, () => undefined);
    const token = e?.tokens?.refresh_token ?? e?.tokens?.access_token;
    if (!e || !token || !e.client) return;
    try {
        const info = await discoverOAuthServerInfo(e.url, { fetchFn: safeFetch });
        const endpoint = (info.authorizationServerMetadata as { revocation_endpoint?: string } | undefined)?.revocation_endpoint;
        if (!endpoint) return;
        const body = new URLSearchParams({ token, client_id: e.client.client_id });
        if (e.client.client_secret) body.set("client_secret", e.client.client_secret);
        await safeFetch(endpoint, { method: "POST", body });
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

const NO_REGISTRATION =
    "This server doesn't let apps sign in by themselves (no dynamic client registration). Add an Authorization header with a token for it instead.";

// Ends a running sign-in for this integration (it was uninstalled, or a newer one replaces it)
export const cancelSignIn = (id: string, message = "The sign-in was cancelled.") => (current?.id === id ? current.end(message) : Promise.resolve());

// Opens the callback port and returns the page to sign in on. `finish` is called once, when it
// ends: signed in, refused, failed, cancelled or timed out. The port is closed before that.
export async function startSignIn(id: string, server: string, finish: Finish): Promise<{ url: string }> {
    const doc = await IntegrationModel.findById(id).select("name config auth");
    const url = doc && serverUrl(doc, server);
    if (!doc || !url) throw new Error("Integration not found. It may have been deleted.");
    const c = doc.config as IntegrationConfig;
    if (c.kind !== "plugin" && hasManualAuth(c.kind === "stdio" ? undefined : c.headers)) throw new Error("This server has an Authorization header set by hand, which is used instead of signing in.");
    if (!safeUrl(url)) throw new Error("Signing in needs an https address (or one on this computer).");
    if (current) await current.end("Another sign-in was started, so this one was cancelled.");

    const stored = authOf(doc)[server];
    let state: string | null = crypto.randomUUID() + crypto.randomUUID();
    let verifier = "";
    let client = stored?.url === url ? stored.client : undefined;
    let tokens: OAuthTokens | undefined;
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
        const code = u.searchParams.get("code");
        try {
            if (!code) throw new Error("The server didn't send a sign-in code.");
            await auth(provider, { serverUrl: url, authorizationCode: code, fetchFn: safeFetch });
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
        const result = await auth(provider, { serverUrl: url, fetchFn: safeFetch });
        if (result === "AUTHORIZED") throw new Error("The server didn't ask for a sign-in.");
    } catch (e) {
        await end(e instanceof Error ? e.message : "Couldn't start the sign-in.");
        const m = e instanceof Error ? e.message : "";
        throw new Error(/dynamic client registration/i.test(m) || (e instanceof OAuthError && !client) ? NO_REGISTRATION : m || "Couldn't start the sign-in.");
    }
    return { url: await authorizeUrl };
}
