import { quoteArg, run, show, type CatalogOption, type Integration, type OutgoingMessageType } from "commons/types";

// The dialog's request bookkeeping as pure functions: every answer or error is matched on its requestId,
// so an old answer, a broadcast, or one for a closed dialog changes nothing.

export type Browse<T> = {
    items: T[];
    next?: string;
    status: "idle" | "loading" | "ok" | "error";
    more: boolean; // Load more is running
    error: string;
    flight: { id: string; more: boolean } | null; // the one request whose answer counts
    retryMore: boolean; // the request that failed was Load more: Retry asks for that page again, the loaded pages stay
};
export const emptyBrowse = <T>(): Browse<T> => ({ items: [], status: "idle", more: false, error: "", flight: null, retryMore: false });

export const browseSent = <T>(b: Browse<T>, id: string, more: boolean): Browse<T> => ({ ...b, flight: { id, more }, error: "", more, status: more ? b.status : "loading" });
export const browseFailed = <T>(b: Browse<T>, error: string, more = b.flight?.more ?? false): Browse<T> => ({ ...b, flight: null, more: false, error, status: "error", retryMore: more });
// Dialog closed: nothing in flight counts any more
export const browseClosed = <T>(b: Browse<T>): Browse<T> => (b.flight ? { ...b, flight: null, more: false, status: b.status === "loading" ? "idle" : b.status } : b);

export function browseHeard<T extends { name: string }>(b: Browse<T>, m: OutgoingMessageType, tab: "mcp" | "plugins"): Browse<T> {
    const f = b.flight;
    if (!f || m.requestId !== f.id) return b;
    if (m.type === "error") return browseFailed(b, m.payload.message);
    if (m.type !== "marketplace" || m.payload.tab !== tab) return b;
    const got = (m.payload.tab === "mcp" ? m.payload.servers : m.payload.plugins) as unknown as T[];
    const items = f.more ? [...b.items, ...got.filter((g) => !b.items.some((o) => o.name === g.name))] : got;
    return { items, next: m.payload.tab === "mcp" ? m.payload.next : undefined, status: "ok", more: false, error: "", flight: null, retryMore: false };
}

// The one change in flight (a control is off from the click until this says it is done)
export type Op = { id: string; key: string };
export function opHeard(op: Op | null, m: OutgoingMessageType): { done: boolean; error?: string } {
    if (!op || m.requestId !== op.id) return { done: false };
    return m.type === "error" ? { done: true, error: m.payload.message } : { done: true };
}
export const LOST = "The connection was lost. Check the state once it is back, then try again.";

// ---- what an install form shows and sends ----

// Sent: what was typed; a cleared input that has a default is sent empty, so the backend leaves it out as the preview does
export function valuesToSend(o: CatalogOption, vals: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const i of o.inputs) {
        const v = vals[i.key] ?? "";
        if (v !== "" || i.default !== undefined) out[i.key] = v;
    }
    return out;
}

// What will be saved, by the same code the server builds it with (run in commons/registry), in mask mode: a secret and a
// required value still missing show as <KEY>. The server builds the real command itself from what is typed.
// A run of more than a few spaces shows as visible marks, so blank space can't push text out of sight
export const visible = (t: string) => t.replace(/ {4,}/g, (m) => "\u2423".repeat(m.length));

export type Preview = { lines: string[]; pairs: { kind: "env" | "header"; name: string; value: string }[]; error?: string };
export function previewOf(o: CatalogOption, vals: Record<string, string>): Preview {
    try {
        const raw = o.raw as never;
        const src = o.kind === "package" ? { packages: [raw] } : { remotes: [raw] };
        const { config: c } = run(src, { kind: o.kind, index: 0 }, valuesToSend(o, vals), true);
        if (c.kind === "plugin") return { lines: [], pairs: [] };
        const lines = c.kind === "stdio" ? [c.command, ...c.args].map(quoteArg) : [show(c.url)];
        const kv = c.kind === "stdio" ? c.env : c.headers;
        return { lines, pairs: Object.entries(kv ?? {}).map(([name, value]) => ({ kind: c.kind === "stdio" ? ("env" as const) : ("header" as const), name: show(name), value: show(value) })) };
    } catch (e) {
        return { lines: [], pairs: [], error: (e as Error).message };
    }
}

// What an input starts with: its default
export const defaultsOf = (o?: CatalogOption): Record<string, string> => Object.fromEntries((o?.inputs ?? []).filter((i) => i.default).map((i) => [i.key, i.default!]));

// ---- what each agent will really use of an installed item (checked against resolveRun and the adapters) ----
// Skills and commands go to both agents whatever the trust. Only MCP servers are held back, and only the ones that miss a value
// or a sign-in, or (Codex only, it can't ask) are untrusted. Subagents, hooks and language servers are Claude only; hooks run without asking.

export type Use = { ok: boolean; text: string };
const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

export function usageOf(i: Integration): { Claude: Use[]; Codex: Use[] } {
    const gone = i.unsupported?.find((u) => u.startsWith("Not installed:"));
    if (gone) return { Claude: [{ ok: false, text: `not used. ${gone}` }], Codex: [{ ok: false, text: `not used. ${gone}` }] };
    const Claude: Use[] = [];
    const Codex: Use[] = [];
    const both = (u: Use) => (Claude.push(u), Codex.push(u));
    if (i.kind !== "plugin") {
        const hold = i.needsAuth ? "sign-in needed" : "";
        Claude.push({ ok: !hold, text: hold ? `not used: ${hold}` : i.trusted ? "used" : "used, asks before each tool" });
        Codex.push({ ok: !hold && i.trusted, text: hold ? `not used: ${hold}` : i.trusted ? "used" : "not used: untrusted (it can't ask, so turn on “Run its tools without asking” above)" });
        return { Claude, Codex };
    }
    const p = i.parts;
    if (p && p.skills.length + p.commands.length) both({ ok: true, text: `${n(p.skills.length, "skill")} and ${n(p.commands.length, "command")}: used (commands as skills in Codex)` });
    if (p?.agents.length) (Claude.push({ ok: true, text: `${n(p.agents.length, "subagent")}: used` }), Codex.push({ ok: false, text: `${n(p.agents.length, "subagent")}: not available in Codex` }));
    if (p?.hooks) (Claude.push({ ok: true, text: "hooks: used. They run code on this computer without asking, whatever the trust switch says" }), Codex.push({ ok: false, text: "hooks: not available in Codex" }));
    if (p?.lspServers?.length) Claude.push({ ok: true, text: `language servers: used. They run code on this computer (${p.lspServers.join(", ")})` });
    const ready: string[] = [];
    for (const s of i.servers ?? []) {
        const hold = i.serversMissing?.includes(s) ? "waiting for a value" : i.serversNeedingAuth?.includes(s) ? "sign-in needed" : "";
        if (hold) both({ ok: false, text: `MCP server ${s}: not used, ${hold}` });
        else {
            ready.push(s);
            if (!i.trusted) Codex.push({ ok: false, text: `MCP server ${s}: not used, untrusted (it can't ask, so turn on “Run its tools without asking” above)` });
        }
    }
    if (ready.length) {
        Claude.push({ ok: true, text: `MCP servers ${ready.join(", ")}: used${i.trusted ? "" : ", asks before each tool"}` });
        if (i.trusted) Codex.push({ ok: true, text: `MCP servers ${ready.join(", ")}: used` });
    }
    if (!Claude.length) Claude.push({ ok: true, text: "nothing to use in it" });
    if (!Codex.length) Codex.push({ ok: false, text: "nothing it can use in it" });
    return { Claude, Codex };
}

// The one toast for a request whose dialog was closed: an error is reported where it ends (never here), a test gives its
// result, anything else only if it has a text that says what finished
export function closedReport(m: OutgoingMessageType, said?: string): { ok: boolean; text: string } | null {
    if (m.type === "error") return null;
    if (m.type === "integration-tested") {
        const { name, ok, status, error } = m.payload;
        return { ok, text: `${name}: ${status}${error ? ` - ${error}` : ""}` };
    }
    return said ? { ok: true, text: said } : null;
}
