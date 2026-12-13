import { AppContext } from "./context/AppContext";
import type {
    CatalogOption,
    CatalogServer,
    IncomingMessgageType,
    Integration,
    MarketplacePlugin,
    OutgoingMessageType,
    Workspace,
} from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { ArrowLeft, ExternalLink, Loader2, Plus, Store, Trash2, TriangleAlert } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { browseClosed, browseFailed, browseHeard, browseSent, emptyBrowse, LOST, opHeard, type Browse } from "./marketplaceFlow";

import { AddByHand, Found, InstalledCard, Link, NAME_OK, Problem, TrustSwitch, clean, httpsUrl, labelFor, typeOf, MissingValues } from "./MarketplaceParts";
import type { Ctx, CursorStatus, SignIn, Tab, Test } from "./MarketplaceParts";

// A request id per message: the answer and any error come back with it, so an old or foreign one is simply not matched
let counter = 0;
export const newRequestId = () => `mp${Date.now().toString(36)}-${++counter}`;

// One catalogue tab: search (300 ms), Load more. Only the answer to the latest request is used.
function useBrowse<T extends { name: string }>(tab: "mcp" | "plugins", on: boolean, socket: WebSocket | null) {
    const [q, setQ] = useState("");
    const [applied, setApplied] = useState("");
    const [b, setB] = useState<Browse<T>>(emptyBrowse);
    const latest = useRef({ applied, next: b.next });
    latest.current = { applied, next: b.next };

    const request = (more: boolean) => {
        if (socket?.readyState !== WebSocket.OPEN) return setB((x) => browseFailed(x, "Not connected to the server. Try again once it reconnects."));
        const id = newRequestId();
        setB((x) => browseSent(x, id, more));
        const { applied: search, next } = latest.current;
        const msg: IncomingMessgageType = { type: "browse-marketplace", requestId: id, payload: { tab, search, ...(more && next ? { cursor: next } : {}) } };
        socket.send(JSON.stringify(msg));
    };

    useEffect(() => {
        const t = setTimeout(() => setApplied(q), q === applied ? 0 : 300);
        return () => clearTimeout(t);
    }, [q]);
    // Closing the dialog drops what is in flight; opening it (or a new search) asks again
    useEffect(() => {
        if (!on) setB(browseClosed);
        else request(false);
    }, [applied, on, socket]);

    useEffect(() => {
        if (!socket) return;
        const onMsg = (e: MessageEvent) => {
            try {
                const m: OutgoingMessageType = JSON.parse(e.data);
                setB((x) => browseHeard(x, m, tab));
            } catch {
                /* not JSON: App reports it */
            }
        };
        const onClose = () => setB((x) => (x.flight ? browseFailed(x, "The connection was lost. Retry once it is back.") : x));
        socket.addEventListener("message", onMsg);
        socket.addEventListener("close", onClose);
        return () => {
            socket.removeEventListener("message", onMsg);
            socket.removeEventListener("close", onClose);
        };
    }, [socket]);

    return { q, setQ, ...b, retry: () => request(false), loadMore: () => request(true) };
}

// Typed values show as typed, secret ones stay <KEY>; the backend built the rest
function shown(text: string, o: CatalogOption, vals: Record<string, string>) {
    return text.replace(/<([^<>]+)>/g, (m, k: string) => {
        const input = o.inputs.find((i) => i.key === k);
        const v = vals[k]?.split("\n").filter(Boolean).join(" ");
        return input && !input.secret && v ? v : m;
    });
}

function McpDetail({ server, busy, error, installing, onBack, onInstall }: {
    server: CatalogServer;
    busy: boolean;
    error?: string;
    installing: boolean;
    onBack: () => void;
    onInstall: (o: CatalogOption, values: Record<string, string>, label: string, trusted: boolean) => void;
}) {
    const [idx, setIdx] = useState(Math.max(0, server.options.findIndex((o) => !o.unsupported)));
    const o = server.options[idx];
    const [vals, setVals] = useState<Record<string, string>>({});
    const [label, setLabel] = useState(labelFor(server.name));
    const [trusted, setTrusted] = useState(false);
    const head = useRef<HTMLHeadingElement>(null);
    useEffect(() => head.current?.focus(), []);
    useEffect(() => setVals(Object.fromEntries((o?.inputs ?? []).filter((i) => i.default).map((i) => [i.key, i.default!]))), [idx]);
    const missing = (o?.inputs ?? []).filter((i) => i.required && !vals[i.key]?.trim());
    const blocked = !o || !!o.unsupported || !!server.unsupported;
    const ready = !blocked && !missing.length && NAME_OK.test(label);
    return (
        <div className="space-y-4">
            <Button variant="ghost" size="sm" onClick={onBack} disabled={installing}>
                <ArrowLeft /> Back to the list
            </Button>
            <div>
                <h3 ref={head} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
                    {clean(server.title) || clean(server.name)}
                </h3>
                <p className="break-all text-xs text-muted-foreground">
                    {clean(server.name)} · {clean(server.version)}
                </p>
                <p className="mt-2 whitespace-pre-line break-words text-sm">{clean(server.description)}</p>
                <p className="mt-1 text-sm">
                    <Link href={server.websiteUrl}>Website</Link>
                </p>
            </div>
            {(server.unsupported || o?.unsupported) && (
                <p role="note" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm break-words">
                    Can't be installed: {clean(server.unsupported ?? o?.unsupported)}
                </p>
            )}
            {server.options.length > 1 && (
                <div className="space-y-1">
                    <label className="text-sm font-medium" id="opt-label">
                        Option
                    </label>
                    <Select value={String(idx)} onValueChange={(v) => setIdx(Number(v))} disabled={installing}>
                        <SelectTrigger aria-labelledby="opt-label" className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {server.options.map((x, n) => (
                                <SelectItem key={x.index + x.kind} value={String(n)}>
                                    {clean(x.label)}
                                    {x.unsupported ? " (not supported yet)" : ""}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            )}
            {o && !blocked && (
                <>
                    {(o.warnings?.length ?? 0) > 0 && (
                        <div role="alert" className="space-y-1 rounded-md border-2 border-amber-500 bg-amber-500/10 p-3 text-sm">
                            <p className="flex items-center gap-1 font-semibold">
                                <TriangleAlert className="size-4" aria-hidden /> This container gets more access than usual
                            </p>
                            {o.warnings!.map((w) => (
                                <p key={w} className="break-words">
                                    {clean(w)}
                                </p>
                            ))}
                        </div>
                    )}
                    {o.inputs.map((i) => {
                        const id = `in-${idx}-${i.key}`;
                        const set = (v: string) => setVals((all) => ({ ...all, [i.key]: v }));
                        return (
                            <div key={i.key} className="space-y-1">
                                <label htmlFor={id} className="text-sm font-medium break-words">
                                    {clean(i.key)}
                                    {i.required ? <span className="text-destructive"> * required</span> : null}
                                </label>
                                {i.description && <p className="line-clamp-3 break-words text-xs text-muted-foreground">{clean(i.description)}</p>}
                                {i.choices?.length ? (
                                    <Select value={vals[i.key] || "__none"} onValueChange={(v) => set(v === "__none" ? "" : v)} disabled={installing}>
                                        <SelectTrigger id={id} className="w-full" aria-required={i.required}>
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {!i.required && <SelectItem value="__none">(none)</SelectItem>}
                                            {i.choices.map((c) => (
                                                <SelectItem key={c} value={c}>
                                                    {clean(c)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                ) : i.repeated ? (
                                    <Textarea id={id} className="min-h-16 font-mono text-sm" placeholder="One per line" aria-required={i.required} disabled={installing} value={vals[i.key] ?? ""} onChange={(e) => set(e.target.value)} />
                                ) : (
                                    <Input id={id} className="font-mono" type={i.secret ? "password" : "text"} autoComplete="off" aria-required={i.required} disabled={installing} value={vals[i.key] ?? ""} onChange={(e) => set(e.target.value)} />
                                )}
                            </div>
                        );
                    })}
                    <div className="space-y-1">
                        <p className="text-sm font-medium">This will be saved</p>
                        <code className="block break-all rounded-md bg-muted p-2 text-xs">{clean(shown(o.preview, o, vals))}</code>
                        {o.pairs.length > 0 && (
                            <ul className="space-y-0.5 text-xs">
                                {o.pairs.map((p, n) => (
                                    <li key={n} className="break-all">
                                        <span className="text-muted-foreground">{p.kind === "env" ? "env" : "header"}</span> <code>{clean(p.name)}</code> = <code>{clean(shown(p.value, o, vals))}</code>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="text-xs text-muted-foreground">Secret values stay on this computer and are never shown again.</p>
                    </div>
                    <div className="space-y-1">
                        <label htmlFor="save-as" className="text-sm font-medium">
                            Save as
                        </label>
                        <Input id="save-as" value={label} disabled={installing} aria-invalid={!NAME_OK.test(label)} onChange={(e) => setLabel(e.target.value)} />
                        {!NAME_OK.test(label) && <p className="text-xs text-destructive">Letters, numbers and dashes, up to 40.</p>}
                    </div>
                    <TrustSwitch name={label} checked={trusted} onChange={setTrusted} disabled={installing} />
                </>
            )}
            <Problem>{error}</Problem>
            {missing.length > 0 && !blocked && <p className="text-xs text-muted-foreground">Fill in: {missing.map((m) => clean(m.key)).join(", ")}</p>}
            <Button
                disabled={busy || !ready}
                onClick={() => {
                    const values = Object.fromEntries(Object.entries(vals).filter(([, v]) => v !== ""));
                    onInstall(o!, values, label, trusted);
                }}
            >
                {installing ? <Loader2 className="animate-spin" /> : <Plus />} {installing ? "Installing..." : "Install"}
            </Button>
        </div>
    );
}

function PluginDetail({ plugin, busy, installing, error, found, onBack, onInstall, children }: {
    plugin: MarketplacePlugin;
    busy: boolean;
    installing: boolean;
    error?: string;
    found?: boolean;
    onBack: () => void;
    onInstall: (label: string, trusted: boolean) => void;
    children?: React.ReactNode;
}) {
    const [label, setLabel] = useState(labelFor(plugin.name));
    const [trusted, setTrusted] = useState(false);
    const head = useRef<HTMLHeadingElement>(null);
    useEffect(() => head.current?.focus(), []);
    return (
        <div className="space-y-4">
            <Button variant="ghost" size="sm" onClick={onBack} disabled={installing}>
                <ArrowLeft /> Back to the list
            </Button>
            <div>
                <h3 ref={head} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
                    {clean(plugin.name)}
                </h3>
                <p className="text-xs text-muted-foreground break-words">
                    {[plugin.category, plugin.author && `by ${plugin.author}`, plugin.version && `version ${plugin.version}`].filter(Boolean).map(clean).join(" · ")}
                </p>
                <p className="mt-2 whitespace-pre-line break-words text-sm">{clean(plugin.description)}</p>
                <div className="mt-2 space-y-1 rounded-md border p-2 text-sm break-words">
                    <p>
                        Source repository: {plugin.source ? <Link href={plugin.source.url}>{clean(plugin.source.url)}</Link> : <span className="text-muted-foreground">not given</span>}
                        {plugin.source?.path ? <span className="text-muted-foreground"> (folder {clean(plugin.source.path)})</span> : null}
                    </p>
                    <p>
                        Commit:{" "}
                        {plugin.source?.commit ? <code className="break-all">{clean(plugin.source.commit)}</code> : <span className="text-muted-foreground">none pinned: the repository's current version is fetched</span>}
                    </p>
                    <p>
                        Installing downloads this code to this computer. Hooks and servers in it can run code here. Install only if you trust it.
                        {httpsUrl(plugin.homepage) && plugin.homepage !== plugin.source?.url && (
                            <>
                                {" "}
                                <Link href={plugin.homepage}>Homepage</Link>
                            </>
                        )}
                    </p>
                </div>
                {plugin.declares && (
                    <p className="mt-2 text-sm break-words">
                        The catalogue lists:{" "}
                        {[
                            plugin.declares.skills && `${plugin.declares.skills} skill(s)`,
                            plugin.declares.commands && `${plugin.declares.commands} command(s)`,
                            plugin.declares.agents && `${plugin.declares.agents} subagent(s)`,
                            plugin.declares.hooks && "hooks",
                            plugin.declares.mcpServers && `MCP servers ${plugin.declares.mcpServers.map(clean).join(", ")}`,
                            plugin.declares.lspServers && `language servers ${plugin.declares.lspServers.map(clean).join(", ")}`,
                        ]
                            .filter(Boolean)
                            .join("; ")}
                        .
                    </p>
                )}
            </div>
            <p role="note" className="rounded-md border p-2 text-sm">
                Skills, commands and MCP servers work in both Claude and Codex. Hooks, subagents and language servers work only in Claude, and hooks and language servers run code on this computer.
                What it really contains is shown once it is installed, from the files that were found.
            </p>
            {plugin.unsupported && <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm break-words">Can't be installed: {clean(plugin.unsupported)}</p>}
            {!found && !plugin.unsupported && (
                <>
                    <div className="space-y-1">
                        <label htmlFor="save-as" className="text-sm font-medium">
                            Save as
                        </label>
                        <Input id="save-as" value={label} disabled={installing} aria-invalid={!NAME_OK.test(label)} onChange={(e) => setLabel(e.target.value)} />
                        {!NAME_OK.test(label) && <p className="text-xs text-destructive">Letters, numbers and dashes, up to 40.</p>}
                    </div>
                    <TrustSwitch name={label} checked={trusted} onChange={setTrusted} disabled={installing} />
                    <Problem>{error}</Problem>
                    <Button disabled={busy || !NAME_OK.test(label)} onClick={() => onInstall(label, trusted)}>
                        {installing ? <Loader2 className="animate-spin" /> : <Plus />} {installing ? "Installing..." : "Install"}
                    </Button>
                </>
            )}
            {children}
        </div>
    );
}

// Search box, the states of a catalogue list, and Load more
function Catalogue<T extends { name: string }>({ b, what, row, filter }: { b: ReturnType<typeof useBrowse<T>>; what: string; row: (t: T) => React.ReactNode; filter?: React.ReactNode }) {
    const shownItems = b.items;
    return (
        <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
                <Input type="search" aria-label={`Search ${what}`} placeholder={`Search ${what}`} className="min-w-48 flex-1" value={b.q} onChange={(e) => b.setQ(e.target.value)} />
                {filter}
            </div>
            {b.status === "error" && (
                <div className="space-y-2">
                    <Problem>{b.error}</Problem>
                    <Button variant="outline" size="sm" onClick={b.retry}>
                        Retry
                    </Button>
                </div>
            )}
            {b.status === "loading" && (
                <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden /> Loading...
                </p>
            )}
            {b.status === "ok" && shownItems.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Nothing found{b.q ? ` for "${clean(b.q)}"` : ""}.</p>}
            {shownItems.length > 0 && <ul className="space-y-2">{shownItems.map(row)}</ul>}
            {b.next && b.status !== "error" && (
                <Button variant="outline" disabled={b.more || b.status === "loading"} onClick={b.loadMore}>
                    {b.more ? "Loading..." : "Load more"}
                </Button>
            )}
        </div>
    );
}

const Row = ({ name, title, text, badges, action }: { name: string; title: string; text: string; badges: React.ReactNode; action: React.ReactNode }) => (
    <li data-row={name} className="flex items-start gap-3 rounded-md border bg-card p-3">
        <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-medium">{clean(title)}</span>
                {badges}
            </div>
            <p className="line-clamp-2 break-words text-sm text-muted-foreground">{clean(text)}</p>
        </div>
        {action}
    </li>
);

type Detail = { kind: "mcp"; server: CatalogServer } | { kind: "plugin"; plugin: MarketplacePlugin };

// Top bar: find and install MCP servers and plugins, then switch them on per project
export function Marketplace({ workspace }: { workspace?: Workspace }) {
    const { socket, workspaces, integrations } = useContext(AppContext);
    const [open, setOpen] = useState(false);
    const [tab, setTab] = useState<Tab>("mcp");
    const [projectId, setProjectId] = useState("");
    const [detail, setDetail] = useState<Detail | null>(null);
    const [seen, setSeen] = useState({ mcp: false, plugins: false });
    const [category, setCategory] = useState("__all");
    const [busy, setBusy] = useState<string | null>(null);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [tests, setTests] = useState<Record<string, Test>>({});
    const [signIns, setSignIns] = useState<Record<string, SignIn>>({});
    const [cursor, setCursor] = useState<Record<string, CursorStatus>>({});
    const [say, setSay] = useState("");
    const [notice, setNotice] = useState("");
    const [justInstalled, setJustInstalled] = useState("");
    const [confirm, setConfirm] = useState<Integration | null>(null);
    const [handKey, setHandKey] = useState(0);
    const op = useRef<{ id: string; key: string; then?: () => void; timer: number } | null>(null);
    const body = useRef<HTMLDivElement>(null);
    const back = useRef("");

    const mcp = useBrowse<CatalogServer>("mcp", open && seen.mcp, socket);
    const plugins = useBrowse<MarketplacePlugin>("plugins", open && seen.plugins, socket);
    const project = workspaces.find((w) => w.id === projectId);
    // Matched on where it came from, not on its name; what was added by hand has no origin
    const installedOf = (catalog: "registry" | "plugins", name: string) => integrations.find((i) => i.origin?.catalog === catalog && i.origin.name === name);

    const end = (err?: string) => {
        const o = op.current;
        if (!o) return;
        clearTimeout(o.timer);
        op.current = null;
        setBusy(null);
        if (err) {
            setErrors((e) => ({ ...e, [o.key]: err }));
            setSay(err);
        }
    };
    const run: Ctx["run"] = (key, msg, then) => {
        if (op.current) return;
        setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== key)));
        if (socket?.readyState !== WebSocket.OPEN) {
            setErrors((e) => ({ ...e, [key]: "Not connected to the server. Try again once it reconnects." }));
            return;
        }
        const id = newRequestId();
        socket.send(JSON.stringify({ ...msg, requestId: id }));
        op.current = { id, key, then, timer: window.setTimeout(() => end("The server didn't answer. Check the state and try again."), 180_000) };
        setBusy(key);
        setNotice("");
    };

    useEffect(() => {
        if (!socket) return;
        const onMsg = (e: MessageEvent) => {
            let m: OutgoingMessageType;
            try {
                m = JSON.parse(e.data);
            } catch {
                return;
            }
            if (m.type === "cursor-status") setCursor((c) => ({ ...c, [m.payload.workspaceId]: m.payload }));
            if (m.type === "integration-tested") {
                const { id, name, ...t } = m.payload;
                setTests((all) => ({ ...all, [id]: t }));
                setSay(`${name}: ${t.status}`);
            }
            if (m.type === "sign-in-url") {
                const { id, server, url, host, warning } = m.payload;
                setSignIns((all) => ({ ...all, [`${id}\0${server}`]: { url, host, warning } }));
                setSay("The sign-in link is ready.");
            }
            if (m.type === "sign-in-finished") {
                const { id, server, ok, message } = m.payload;
                setSignIns((all) => (all[`${id}\0${server}`] ? { ...all, [`${id}\0${server}`]: { ...all[`${id}\0${server}`]!, finished: { ok, message } } } : all));
                setSay(ok ? "Signed in." : `Sign-in failed. ${message ?? ""}`);
            }
            // Only the answer (or error) to the change in flight counts; broadcasts and old answers carry no matching id
            const o = op.current;
            const r = opHeard(o, m);
            if (!o || !r.done) return;
            end(r.error);
            if (!r.error) o.then?.();
        };
        const onClose = () => op.current && end(LOST);
        socket.addEventListener("message", onMsg);
        socket.addEventListener("close", onClose);
        return () => {
            socket.removeEventListener("message", onMsg);
            socket.removeEventListener("close", onClose);
        };
    }, [socket]);

    useEffect(() => {
        if (open && (tab === "mcp" || tab === "plugins")) setSeen((s) => (s[tab] ? s : { ...s, [tab]: true }));
    }, [open, tab]);
    // Back from a detail view: focus goes to the row that was opened
    useEffect(() => {
        if (!detail && back.current) body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(back.current)}"] button`)?.focus();
    }, [detail]);

    const ctx: Ctx = { project, busy, errors, tests, signIns, cursor, run };
    const mark = (catalog: "registry" | "plugins", name: string, version?: string) => {
        const o = installedOf(catalog, name)?.origin;
        if (!o) return null;
        return <Badge variant="secondary">{o.version && version && o.version !== version ? `Installed (version ${clean(o.version)})` : "Installed"}</Badge>;
    };
    const openDetail = (d: Detail) => {
        back.current = d.kind === "mcp" ? d.server.name : d.plugin.name;
        setJustInstalled("");
        setDetail(d);
    };
    const found = integrations.find((i) => i.name === justInstalled);
    const cs = project && cursor[project.id];
    const cats = [...new Set(plugins.items.map((p) => p.category).filter((x): x is string => !!x))].sort();

    return (
        <Dialog
            open={open}
            onOpenChange={(o) => {
                setOpen(o);
                if (!o) end(); // an answer that comes later is ignored
                if (o) {
                    setProjectId(workspace?.id ?? workspaces[0]?.id ?? "");
                    setDetail(null);
                    setNotice("");
                }
            }}
        >
            <DialogTrigger asChild>
                <Button variant="ghost" size="sm">
                    <Store /> Marketplace
                </Button>
            </DialogTrigger>
            <DialogContent
                aria-describedby={undefined}
                className="top-0 left-0 flex h-dvh max-w-none translate-x-0 translate-y-0 flex-col rounded-none sm:top-[50%] sm:left-[50%] sm:h-[85vh] sm:max-w-4xl sm:translate-x-[-50%] sm:translate-y-[-50%] sm:rounded-lg"
            >
                <DialogHeader>
                    <DialogTitle>Marketplace</DialogTitle>
                </DialogHeader>
                <div aria-live="polite" role="status" className="sr-only">
                    {say}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <label id="mp-project" className="text-sm font-medium">
                        Project
                    </label>
                    <Select value={projectId} onValueChange={setProjectId} disabled={!!busy || workspaces.length === 0}>
                        <SelectTrigger aria-labelledby="mp-project" className="w-56 max-w-full">
                            <SelectValue placeholder="No projects" />
                        </SelectTrigger>
                        <SelectContent>
                            {workspaces.map((w) => (
                                <SelectItem key={w.id} value={w.id}>
                                    {clean(w.name)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <span className="text-xs text-muted-foreground">{project ? "Installing switches it on here only." : "Without a project, it is installed but switched on nowhere."}</span>
                </div>
                <div
                    role="tablist"
                    aria-label="Marketplace sections"
                    className="flex gap-1 border-b"
                    onKeyDown={(e) => {
                        const tabs: Tab[] = ["mcp", "plugins", "installed"];
                        const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                        if (!d) return;
                        const n = tabs[(tabs.indexOf(tab) + d + 3) % 3]!;
                        setTab(n);
                        setDetail(null);
                        requestAnimationFrame(() => document.getElementById(`mp-tab-${n}`)?.focus());
                    }}
                >
                    {(["mcp", "plugins", "installed"] as Tab[]).map((t) => (
                        <button
                            key={t}
                            id={`mp-tab-${t}`}
                            role="tab"
                            aria-selected={tab === t}
                            aria-controls="mp-panel"
                            tabIndex={tab === t ? 0 : -1}
                            className={cn("border-b-2 px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", tab === t ? "border-primary font-medium" : "border-transparent text-muted-foreground")}
                            onClick={() => (setTab(t), setDetail(null))}
                        >
                            {t === "mcp" ? "MCP servers" : t === "plugins" ? "Plugins" : `Installed (${integrations.length})`}
                        </button>
                    ))}
                </div>
                <div ref={body} id="mp-panel" role="tabpanel" aria-labelledby={`mp-tab-${tab}`} className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
                    {notice && (
                        <p role="status" className="rounded-md border border-green-600/50 bg-green-600/10 p-2 text-sm break-words">
                            {notice}
                        </p>
                    )}
                    {tab === "mcp" &&
                        (detail?.kind === "mcp" ? (
                            <McpDetail
                                server={detail.server}
                                busy={!!busy}
                                installing={busy === "install"}
                                error={errors.install}
                                onBack={() => setDetail(null)}
                                onInstall={(o, values, label, trusted) =>
                                    run(
                                        "install",
                                        { type: "install-server", payload: { name: detail.server.name, version: detail.server.version, choice: { kind: o.kind, index: o.index }, values, label, trusted, ...(project && { workspaceId: project.id }) } },
                                        () => {
                                            setNotice(`Installed ${label}${project ? ` and switched it on in ${project.name}` : ""}. Test it from the Installed tab.`);
                                            setSay(`Installed ${label}.`);
                                            setDetail(null);
                                        },
                                    )
                                }
                            />
                        ) : (
                            <Catalogue
                                b={mcp}
                                what="MCP servers"
                                row={(s) => {
                                    const kinds = [...new Set(s.options.filter((o) => !o.unsupported).map(typeOf))];
                                    return (
                                        <Row
                                            key={s.name}
                                            name={s.name}
                                            title={s.title || s.name}
                                            text={s.description}
                                            badges={
                                                <>
                                                    {kinds.map((k) => (
                                                        <Badge key={k} variant="outline">
                                                            {k}
                                                        </Badge>
                                                    ))}
                                                    {!kinds.length && <Badge variant="outline">Not supported yet</Badge>}
                                                    {mark("registry", s.name, s.version)}
                                                </>
                                            }
                                            action={
                                                <Button size="sm" variant="outline" aria-label={`${installedOf("registry", s.name) ? "Details of" : "Install"} ${clean(s.title || s.name)}`} onClick={() => openDetail({ kind: "mcp", server: s })}>
                                                    {installedOf("registry", s.name) ? "Details" : "Install"}
                                                </Button>
                                            }
                                        />
                                    );
                                }}
                            />
                        ))}
                    {tab === "plugins" &&
                        (detail?.kind === "plugin" ? (
                            <PluginDetail
                                plugin={detail.plugin}
                                busy={!!busy}
                                installing={busy === "install"}
                                error={errors.install}
                                found={!!found}
                                onBack={() => setDetail(null)}
                                onInstall={(label, trusted) =>
                                    run(
                                        "install",
                                        { type: "install-plugin", payload: { name: detail.plugin.name, label, trusted, ...(project && { workspaceId: project.id }) } },
                                        () => (setJustInstalled(label), setSay(`Installed ${label}.`)),
                                    )
                                }
                            >
                                {found && <Found i={found} busy={!!busy} saving={!!busy?.startsWith("values:")} error={errors[`values:${found.id}`]} onSave={(values) => run(`values:${found.id}`, { type: "set-plugin-values", payload: { id: found.id, values } })} />}
                            </PluginDetail>
                        ) : (
                            <Catalogue
                                b={{ ...plugins, items: plugins.items.filter((p) => category === "__all" || p.category === category) }}
                                what="plugins"
                                filter={
                                    <Select value={category} onValueChange={setCategory}>
                                        <SelectTrigger aria-label="Category" className="w-44">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="__all">All categories</SelectItem>
                                            {cats.map((c) => (
                                                <SelectItem key={c} value={c}>
                                                    {clean(c)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                }
                                row={(p) => (
                                    <Row
                                        key={p.name}
                                        name={p.name}
                                        title={p.name}
                                        text={p.description}
                                        badges={
                                            <>
                                                {p.category && <Badge variant="outline">{clean(p.category)}</Badge>}
                                                {p.unsupported && <Badge variant="outline">Not supported yet</Badge>}
                                                {mark("plugins", p.name, p.version)}
                                            </>
                                        }
                                        action={
                                            <Button size="sm" variant="outline" aria-label={`${installedOf("plugins", p.name) ? "Details of" : "Install"} ${clean(p.name)}`} onClick={() => openDetail({ kind: "plugin", plugin: p })}>
                                                {installedOf("plugins", p.name) ? "Details" : "Install"}
                                            </Button>
                                        }
                                    />
                                )}
                            />
                        ))}
                    {tab === "installed" && (
                        <>
                            {cs && (cs.problems.length > 0 || cs.envVars.length > 0) && (
                                <div className="space-y-1 rounded-md border p-2 text-sm break-words">
                                    {cs.problems.map((p, n) => (
                                        <p key={n}>Cursor: {clean(p.text)}</p>
                                    ))}
                                    {cs.envVars.length > 0 && <p>For Cursor, set these environment variables before starting it: {cs.envVars.map((v) => clean(v.name)).join(", ")}</p>}
                                </div>
                            )}
                            {integrations.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Nothing installed yet.</p>}
                            <ul className="space-y-2">
                                {integrations.map((i) => (
                                    <InstalledCard key={i.id} i={i} c={ctx} onUninstall={() => setConfirm(i)} />
                                ))}
                            </ul>
                            <AddByHand key={handKey} c={ctx} onAdded={() => (setHandKey((n) => n + 1), setSay("Added."))} />
                        </>
                    )}
                </div>
                <AlertDialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
                    <AlertDialogContent>
                        <AlertDialogHeader>
                            <AlertDialogTitle>Uninstall {confirm?.name}?</AlertDialogTitle>
                            <AlertDialogDescription>
                                {(() => {
                                    const users = workspaces.filter((w) => confirm && w.integrations.includes(confirm.id)).map((w) => w.name);
                                    return users.length ? `It is switched on in: ${users.join(", ")}. It is removed from all of them, with its files and stored values.` : "It isn't switched on in any project. Its files and stored values are removed.";
                                })()}
                            </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                            <AlertDialogCancel>Cancel</AlertDialogCancel>
                            <AlertDialogAction onClick={() => confirm && run(`del:${confirm.id}`, { type: "delete-integration", payload: { id: confirm.id } }, () => setSay(`Uninstalled ${confirm.name}.`))}>Uninstall</AlertDialogAction>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
            </DialogContent>
        </Dialog>
    );
}
