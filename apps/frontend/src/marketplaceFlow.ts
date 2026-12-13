import type { CatalogOption, Integration, OutgoingMessageType } from "commons/types";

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

const quote = (a: string) => (/^[A-Za-z0-9_@%+=:,./<>#~-]+$/.test(a) ? a : JSON.stringify(a));
const holes = (t: string) => [...t.matchAll(/<([^<>]+)>/g)].map((m) => m[1]!);

// One entry per input in a text: typed ones as typed (a repeated one once per line), secrets stay <KEY>, empty ones make the text disappear
function fillText(t: string, o: CatalogOption, vals: Record<string, string>): string[] | null {
    let out = [t];
    for (const k of new Set(holes(t))) {
        const input = o.inputs.find((i) => i.key === k);
        if (!input) continue;
        const v = vals[k] ?? "";
        const lines = (input.repeated ? v.split("\n") : [v]).map((x) => x.trim()).filter(Boolean);
        if (!lines.length) return null;
        out = out.flatMap((x) => (input.secret ? [x] : lines.map((l) => x.split(`<${k}>`).join(l))));
    }
    return out;
}

// The command and each argument on its own line, as it will be saved; a remote's address is one line
export function previewLines(o: CatalogOption, vals: Record<string, string>): string[] {
    if (!o.argv) return fillText(o.preview, o, vals) ?? [o.preview.replace(/<[^<>]+>/g, "")];
    const out: string[] = [];
    for (const a of o.argv) {
        const filled = fillText(a, o, vals);
        if (filled) out.push(...filled.map(quote));
        else if (/^<[^<>]+>$/.test(a) && out.at(-1)?.startsWith("-") && !out.at(-1)!.includes("=")) out.pop(); // its flag goes with it
    }
    return out;
}

// env and header pairs as they will be saved: one whose value waits for an empty input is left out
export function pairsToShow(o: CatalogOption, vals: Record<string, string>) {
    return o.pairs.flatMap((p) => {
        const v = fillText(p.value, o, vals);
        return v ? [{ ...p, value: v.join(" ") }] : [];
    });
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
        Codex.push({ ok: !hold && i.trusted, text: hold ? `not used: ${hold}` : i.trusted ? "used" : "not used: untrusted (it can't ask, so turn on the switch below)" });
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
            if (!i.trusted) Codex.push({ ok: false, text: `MCP server ${s}: not used, untrusted (it can't ask, so turn on the switch below)` });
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
