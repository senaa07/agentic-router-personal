import type { CatalogOption, IncomingMessgageType, Integration, Workspace } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { ExternalLink, Loader2, Trash2 } from "lucide-react";
import { useState } from "react";
import { usageOf, type Use } from "./marketplaceFlow";

export type Tab = "mcp" | "plugins" | "installed";
export const NAME_OK = /^[a-zA-Z0-9-]{1,40}$/;

// Registry and plugin text is untrusted: React shows it as plain text; this drops control characters (C0, C1),
// direction marks and overrides, zero-width characters and the byte-order mark, limits the length and the blank lines
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
export const clean = (s?: string, max = 2000) => {
    const t = (s ?? "").replace(UNSAFE, "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n");
    return t.length > max ? `${t.slice(0, max)}...` : t;
};
// A link only if it is https (no user name or password in it)
export const httpsUrl = (s?: string) => {
    try {
        const u = new URL(s ?? "");
        return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
    } catch {
        return null;
    }
};
// The sign-in page: https, or http on this computer
export const signInUrl = (s: string) => {
    try {
        const u = new URL(s);
        const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
        return !u.username && !u.password && (u.protocol === "https:" || (u.protocol === "http:" && local)) ? u : null;
    } catch {
        return null;
    }
};
export const labelFor = (name: string) =>
    (name.split("/").pop() ?? name).replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
export const typeOf = (o: CatalogOption) => {
    const l = o.label.toLowerCase();
    return o.kind === "remote" ? "Remote" : l.includes("pypi") || l.includes("python") ? "Python" : l.includes("oci") || l.includes("docker") ? "Docker" : "npm";
};

export function Link({ href, children }: { href?: string; children: React.ReactNode }) {
    const h = httpsUrl(href);
    return h ? (
        <a href={h} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 break-all text-primary underline underline-offset-2">
            {children} <ExternalLink className="size-3" aria-hidden />
        </a>
    ) : null;
}

export const Problem = ({ children, id }: { children?: React.ReactNode; id?: string }) =>
    children ? (
        <p id={id} role="alert" className="break-words text-sm text-destructive">
            {children}
        </p>
    ) : null;

// The switch that decides whether Codex may use a server (it can't ask)
export function TrustSwitch({ checked, onChange, disabled, name }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; name: string }) {
    return (
        <label className="flex items-start gap-2 text-sm">
            <input
                type="checkbox"
                role="switch"
                className="mt-1 accent-primary focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Run ${name}'s tools without asking (needed for Codex)`}
                checked={checked}
                disabled={disabled}
                onChange={(e) => onChange(e.target.checked)}
            />
            <span>
                Run its tools without asking (needed for Codex)
                <span className="block text-xs text-muted-foreground">Claude asks first for an untrusted server, and Codex can't ask, so it skips the server.</span>
            </span>
        </label>
    );
}

// Values a plugin's servers still ask for (${NAME} in their config)
export function MissingValues({ i, busy, saving, error, onSave }: { i: Integration; busy: boolean; saving: boolean; error?: string; onSave: (v: Record<string, string>, done: () => void) => void }) {
    const [vals, setVals] = useState<Record<string, string>>({});
    if (!i.missing?.length) return null;
    return (
        <form
            className="space-y-2 rounded-md border p-2"
            onSubmit={(e) => {
                e.preventDefault();
                onSave(Object.fromEntries(Object.entries(vals).filter(([, v]) => v !== "")), () => setVals({})); // typed values are cleared once saved
            }}
        >
            <p className="text-sm font-medium">Values to fill in for {i.name}</p>
            {i.missing.map((k) => (
                <div key={k} className="space-y-1">
                    <label htmlFor={`mv-${i.id}-${k}`} className="break-all text-xs">
                        {clean(k)}
                    </label>
                    <Input id={`mv-${i.id}-${k}`} type="password" autoComplete="new-password" className="font-mono" disabled={saving} value={vals[k] ?? ""} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} />
                </div>
            ))}
            <Problem>{error}</Problem>
            <Button type="submit" size="sm" disabled={busy || !Object.values(vals).some(Boolean)}>
                {saving ? <Loader2 className="animate-spin" /> : null} {saving ? "Saving..." : "Save values"}
            </Button>
        </form>
    );
}

// What was really found after the install
export function Found({ i, busy, saving, error, onSave }: { i: Integration; busy: boolean; saving: boolean; error?: string; onSave: (v: Record<string, string>, done: () => void) => void }) {
    const p = i.parts;
    const list = (what: string, names: string[]) => `${names.length} ${what}${names.length === 1 ? "" : "s"}`;
    return (
        <div role="status" className="space-y-2 rounded-md border border-green-600/50 bg-green-600/10 p-3 text-sm">
            <p className="font-medium">Installed as {i.name}</p>
            {p && (
                <ul className="list-disc pl-5 break-words">
                    <li>{list("skill", p.skills)}{p.skills.length ? `: ${p.skills.map((x) => clean(x)).join(", ")}` : ""}</li>
                    <li>{list("command", p.commands)}{p.commands.length ? `: ${p.commands.map((x) => clean(x)).join(", ")}` : ""}</li>
                    <li>{list("subagent", p.agents)} (Claude only)</li>
                    <li>{p.hooks ? "Has hooks (Claude only, they run code on this computer)" : "No hooks"}</li>
                    <li>{p.lspServers?.length ? `Language servers (Claude only, they run code on this computer): ${p.lspServers.map((x) => clean(x, 60)).join(", ")}` : "No language servers"}</li>
                    <li>{i.servers?.length ? `MCP servers: ${i.servers.map((x) => clean(x)).join(", ")}` : "No MCP servers"}</li>
                </ul>
            )}
            {i.unsupported?.map((u) => (
                <p key={u} className="break-words text-amber-700 dark:text-amber-400">
                    Not used: {clean(u)}
                </p>
            ))}
            <MissingValues i={i} busy={busy} saving={saving} error={error} onSave={onSave} />
        </div>
    );
}

export type SignIn = { url: string; host: string; warning?: string; finished?: { ok: boolean; message?: string }; lost?: boolean };
export type CursorStatus = { written: string[]; problems: { server?: string; text: string }[]; envVars: { server: string; name: string }[] };
export type Test = { ok: boolean; status: string; error?: string };
// What the installed list needs from the dialog
export type Ctx = {
    project?: Omit<Workspace, "sessions">;
    busy: string | null; // key of the change in flight: every control is off meanwhile
    errors: Record<string, string>; // by key, "<action>:<id>[:<server>]"
    tests: Record<string, Test>;
    signIns: Record<string, SignIn>;
    cursor: Record<string, CursorStatus>;
    run: (key: string, msg: IncomingMessgageType, then?: () => string | void) => void;
    forget: (id: string, server: string) => void; // drop a sign-in link
};

export function InstalledCard({ i, c, onUninstall }: { i: Integration; c: Ctx; onUninstall: () => void }) {
    const p = c.project;
    const on = !!p?.integrations.includes(i.id);
    const hold = !!c.busy;
    const here = c.busy?.split(":")[1] === i.id;
    const remote = i.kind === "http" || i.kind === "sse";
    const signs = i.kind === "plugin" ? (i.serversNeedingAuth ?? []) : remote && i.needsAuth ? [""] : [];
    const cs = p && c.cursor[p.id];
    const names = i.kind === "plugin" ? (i.servers ?? []).map((s) => `${i.name}-${s}`) : [i.name];
    const test = c.tests[i.id];
    const mine = Object.entries(c.errors).filter(([k]) => k.split(":")[1] === i.id);
    const use = usageOf(i);
    const gone = i.unsupported?.some((u) => u.startsWith("Not installed:"));
    // Cursor, per server: what its file says, with the reason when a server is not in it
    const cursorLines: Use[] = gone
        ? []
        : names.map((n) => {
              const sv = i.kind === "plugin" ? n.slice(i.name.length + 1) : "";
              const why = [...(cs?.problems.filter((x) => x.server === n || !x.server).map((x) => clean(x.text, 300)) ?? []), ...(i.serversMissing?.includes(sv) ? ["waiting for a value"] : [])];
              const vars = cs?.envVars.filter((v) => v.server === n).map((v) => clean(v.name, 80)) ?? [];
              const set = vars.length ? ` Set before starting Cursor: ${vars.join(", ")}.` : "";
              return cs?.written.includes(n) ? { ok: true, text: `${clean(n, 80)}: written to .cursor/mcp.json.${set}` } : { ok: false, text: `${clean(n, 80)}: not written${why.length ? `. ${why.join("; ")}` : ""}.${set}` };
          });
    return (
        <li className="space-y-2 rounded-md border bg-card p-3" data-row={i.name}>
            <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-medium">{clean(i.name, 100)}</span>
                <Badge variant="outline">{i.kind === "plugin" ? "Plugin" : `MCP ${i.kind}`}</Badge>
                {here && <Loader2 className="size-4 animate-spin" aria-hidden />}
            </div>
            <code className="block break-all text-xs text-muted-foreground">{clean(i.summary, 500)}</code>
            {i.kind === "plugin" && <Contents i={i} />}
            {i.secretKeys.length > 0 && <p className="break-all text-xs text-muted-foreground">{i.kind === "stdio" ? "env" : "headers"}: {i.secretKeys.map((k) => clean(k, 80)).join(", ")}</p>}
            <div className="flex flex-wrap gap-x-6 gap-y-2">
                <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" role="switch" className="accent-primary" checked={on} disabled={!p || hold} onChange={(e) => p && c.run(`set:${i.id}`, { type: "set-integration", payload: { workspaceId: p.id, id: i.id, enabled: e.target.checked } })} />
                    {p ? `Use in ${p.name}` : "Pick a project to switch it on"}
                </label>
                <TrustSwitch name={i.name} checked={i.trusted} disabled={hold} onChange={(trusted) => c.run(`trust:${i.id}`, { type: "trust-integration", payload: { id: i.id, trusted } })} />
            </div>
            {p && on ? (
                <ul className="space-y-1 text-xs">
                    {([["Claude", use.Claude], ["Codex", use.Codex], ["Cursor", cursorLines]] as const).map(([a, lines]) =>
                        lines.length ? (
                            <li key={a} className="break-words">
                                <Badge variant={lines.every((l) => l.ok) ? "secondary" : "destructive"}>{a}</Badge>
                                {lines.map((l, n) => (
                                    <span key={n} className={cn("ml-1 block", !l.ok && "text-destructive")}>
                                        {l.text}
                                    </span>
                                ))}
                            </li>
                        ) : null,
                    )}
                </ul>
            ) : (
                p && <p className="text-xs text-muted-foreground">Off in {p.name}.</p>
            )}
            <MissingValues i={i} busy={hold} saving={c.busy === `values:${i.id}`} error={c.errors[`values:${i.id}`]} onSave={(values, done) => c.run(`values:${i.id}`, { type: "set-plugin-values", payload: { id: i.id, values } }, done)} />
            {test && (
                <p className={cn("break-words text-xs", test.ok ? "text-green-700 dark:text-green-400" : "text-destructive")}>
                    Test: {clean(test.status)}
                    {test.error ? ` - ${clean(test.error)}` : ""}
                </p>
            )}
            {(i.kind === "plugin" ? i.servers ?? [] : [""]).map((s) => {
                const si = c.signIns[`${i.id}\0${s}`];
                const u = si && signInUrl(si.url);
                return si && !i.signedIn?.includes(s) ? (
                    <div key={s} className="space-y-1 text-xs break-words">
                        {si.warning && <p role="alert" className="rounded-md border-2 border-amber-500 bg-amber-500/10 p-2 font-medium">{clean(si.warning)}</p>}
                        {u ? (
                            <a href={u.href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 break-all text-primary underline underline-offset-2">
                                Open the sign-in page at {clean(si.host) || u.host} <ExternalLink className="size-3" aria-hidden />
                            </a>
                        ) : (
                            <span className="text-destructive">The sign-in address wasn't a safe link, so it isn't shown.</span>
                        )}
                        <p role="status" className="text-muted-foreground">
                            {si.finished
                                ? si.finished.ok
                                    ? "Signed in. Updating the list..."
                                    : `Sign-in failed${si.finished.message ? `: ${clean(si.finished.message, 300)}` : "."}`
                                : si.lost
                                  ? "The connection was lost. If you finish signing in in the browser, this shows as signed in once the list is updated. Otherwise start the sign-in again."
                                  : "Waiting for you to finish signing in..."}
                        </p>
                    </div>
                ) : null;
            })}
            <Problem>{mine.map(([, e]) => e).filter((e) => e !== c.errors[`values:${i.id}`]).join(" ")}</Problem>
            <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={hold} onClick={() => c.run(`test:${i.id}`, { type: "test-integration", payload: { id: i.id } })}>
                    {c.busy === `test:${i.id}` ? "Testing..." : "Test"}
                </Button>
                {signs.map((s) => (
                    <Button key={s} size="sm" variant="outline" disabled={hold} onClick={() => c.run(`signin:${i.id}:${s}`, { type: "sign-in", payload: { id: i.id, ...(s && { server: s }) } })}>
                        Sign in{s ? ` (${clean(s)})` : ""}
                    </Button>
                ))}
                {(i.signedIn ?? []).map((s) => (
                    <Button key={s} size="sm" variant="outline" disabled={hold} onClick={() => c.run(`signout:${i.id}:${s}`, { type: "sign-out", payload: { id: i.id, ...(s && { server: s }) } }, () => c.forget(i.id, s))}>
                        Sign out{s ? ` (${clean(s)})` : ""}
                    </Button>
                ))}
                <Button size="sm" variant="ghost" disabled={hold} onClick={onUninstall} aria-label={`Uninstall ${i.name}`}>
                    <Trash2 /> Uninstall
                </Button>
            </div>
        </li>
    );
}

// "KEY=value" / "Key: value" lines -> record (splits at the first separator)
export function parsePairs(text: string, sep: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split("\n")) {
        const at = line.indexOf(sep);
        if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return out;
}

// The manual form: a command, a URL or a local plugin folder
export function AddByHand({ c, onAdded }: { c: Ctx; onAdded: () => void }) {
    const [f, setF] = useState({ name: "", kind: "stdio", command: "", args: "", env: "", url: "", headers: "", path: "", trusted: false });
    const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
    const submit = () => {
        const config =
            f.kind === "stdio"
                ? { kind: "stdio" as const, command: f.command.trim(), args: f.args.split("\n").map((a) => a.trim()).filter(Boolean), env: parsePairs(f.env, "=") }
                : f.kind === "plugin"
                  ? { kind: "plugin" as const, path: f.path.trim() }
                  : { kind: f.kind as "http" | "sse", url: f.url.trim(), headers: parsePairs(f.headers, ":") };
        const name = f.name.trim();
        c.run("add:", { type: "create-integration", payload: { name, trusted: f.trusted, config } }, onAdded);
    };
    const adding = c.busy === "add:";
    const field = (id: string, label: string, el: React.ReactNode) => (
        <div className="space-y-1">
            <label htmlFor={id} className="text-sm font-medium">
                {label}
            </label>
            {el}
        </div>
    );
    return (
        <form className="space-y-2 rounded-md border p-3" onSubmit={(e) => (e.preventDefault(), submit())}>
            <h3 className="font-medium">Add by hand</h3>
            {field("hand-name", "Name (letters, numbers, dashes)", <Input id="hand-name" value={f.name} disabled={adding} onChange={set("name")} />)}
            <div className="space-y-1">
                <label id="hand-kind" className="text-sm font-medium">
                    Type
                </label>
                <Select value={f.kind} onValueChange={(kind) => setF({ ...f, kind })} disabled={adding}>
                    <SelectTrigger aria-labelledby="hand-kind" className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="stdio">MCP server (command)</SelectItem>
                        <SelectItem value="http">MCP server (HTTP URL)</SelectItem>
                        <SelectItem value="sse">MCP server (SSE URL)</SelectItem>
                        <SelectItem value="plugin">Plugin (local folder)</SelectItem>
                    </SelectContent>
                </Select>
            </div>
            {f.kind === "stdio" && (
                <>
                    {field("hand-cmd", "Command, e.g. npx", <Input id="hand-cmd" className="font-mono" value={f.command} disabled={adding} onChange={set("command")} />)}
                    {field("hand-args", "Arguments, one per line", <Textarea id="hand-args" className="min-h-16 font-mono text-sm" value={f.args} disabled={adding} onChange={set("args")} />)}
                    {field("hand-env", "Environment, KEY=value per line", <Textarea id="hand-env" className="min-h-16 font-mono text-sm" value={f.env} disabled={adding} onChange={set("env")} />)}
                </>
            )}
            {(f.kind === "http" || f.kind === "sse") && (
                <>
                    {field("hand-url", "URL, e.g. https://example.com/mcp", <Input id="hand-url" className="font-mono" value={f.url} disabled={adding} onChange={set("url")} />)}
                    {field("hand-headers", "Headers, Key: value per line", <Textarea id="hand-headers" className="min-h-16 font-mono text-sm" value={f.headers} disabled={adding} onChange={set("headers")} />)}
                </>
            )}
            {f.kind === "plugin" && field("hand-path", "Plugin folder (has .claude-plugin/plugin.json)", <Input id="hand-path" className="font-mono" value={f.path} disabled={adding} onChange={set("path")} />)}
            <TrustSwitch name={f.name || "it"} checked={f.trusted} disabled={adding} onChange={(trusted) => setF({ ...f, trusted })} />
            <Problem>{c.errors["add:"]}</Problem>
            <Button type="submit" disabled={!!c.busy || !f.name.trim()}>
                {adding ? "Adding..." : "Add"}
            </Button>
        </form>
    );
}


// What a plugin contains, and what could not be used
function Contents({ i }: { i: Integration }) {
    const p = i.parts;
    const names = (xs: string[]) => (xs.length ? ` (${xs.slice(0, 8).map((x) => clean(x, 60)).join(", ")}${xs.length > 8 ? ", ..." : ""})` : "");
    const parts = p
        ? [
              p.skills.length && `${p.skills.length} skill(s)${names(p.skills)}`,
              p.commands.length && `${p.commands.length} command(s)${names(p.commands)}`,
              p.agents.length && `${p.agents.length} subagent(s)${names(p.agents)}`,
              p.hooks && "hooks",
              p.lspServers?.length && `language servers${names(p.lspServers)}`,
              i.servers?.length && `MCP servers${names(i.servers)}`,
          ].filter(Boolean)
        : [];
    return (
        <div className="space-y-1 text-xs break-words">
            <p>Contains: {parts.length ? parts.join("; ") : "nothing that can be used"}.</p>
            {i.unsupported?.map((u) => (
                <p key={u} className="text-amber-700 dark:text-amber-400">
                    {clean(u, 300)}
                </p>
            ))}
        </div>
    );
}
