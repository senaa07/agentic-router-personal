import { AppContext } from "./context/AppContext";
import type { CatalogServer, IncomingMessgageType, Integration, MarketplacePlugin, OutgoingMessageType, Workspace } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { Loader2, Store } from "lucide-react";
import { toast } from "sonner";
import { useContext, useEffect, useRef, useState } from "react";
import { AddByHand, Found, InstalledCard, Problem, clean, labelFor, typeOf } from "./MarketplaceParts";
import type { Ctx, CursorStatus, SignIn, Tab, Test } from "./MarketplaceParts";
import { McpDetail, PluginDetail, type Draft } from "./MarketplaceDetails";
import { closedReport, browseClosed, browseFailed, browseHeard, browseSent, defaultsOf, emptyBrowse, LOST, opHeard, type Browse } from "./marketplaceFlow";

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

    // Once the socket is open again, a failed request is asked again by itself
    const [live, setLive] = useState(socket?.readyState === WebSocket.OPEN);
    const request = (more: boolean) => {
        if (socket?.readyState !== WebSocket.OPEN) return setB((x) => browseFailed(x, "Not connected to the server. It will ask again once the connection is back.", more));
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
    }, [applied, on]);
    useEffect(() => {
        setLive(socket?.readyState === WebSocket.OPEN);
        if (!socket) return;
        const up = () => setLive(true);
        socket.addEventListener("open", up);
        return () => socket.removeEventListener("open", up);
    }, [socket]);
    useEffect(() => {
        if (live && on && b.status === "error" && !b.flight) request(b.retryMore);
    }, [live]);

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
        const onClose = () => {
            setLive(false);
            setB((x) => (x.flight ? browseFailed(x, "The connection was lost. It will ask again once it is back.") : x));
        };
        socket.addEventListener("message", onMsg);
        socket.addEventListener("close", onClose);
        return () => {
            socket.removeEventListener("message", onMsg);
            socket.removeEventListener("close", onClose);
        };
    }, [socket]);

    return { q, setQ, ...b, retry: () => request(b.retryMore), reload: () => request(false), loadMore: () => request(true) };
}

// Search box, the states of a catalogue list, and Load more
function Catalogue<T extends { name: string }>({ b, what, row, filter }: { b: ReturnType<typeof useBrowse<T>>; what: string; row: (t: T) => React.ReactNode; filter?: React.ReactNode }) {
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
            {b.status === "ok" && b.items.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">Nothing found{b.q ? ` for "${clean(b.q)}"` : ""}.</p>}
            {b.items.length > 0 && <ul className="space-y-2">{b.items.map(row)}</ul>}
            {b.next && b.status !== "error" && (
                <Button variant="outline" disabled={b.more || b.status === "loading"} onClick={b.loadMore}>
                    {b.more ? "Loading..." : "Load more"}
                </Button>
            )}
        </div>
    );
}

// One catalogue row: name, text, badges and the button that opens the detail (an install of this item shows as it runs)
const Row = ({ name, title, text, badges, label, installing, onOpen }: { name: string; title: string; text: string; badges: React.ReactNode; label: string; installing: boolean; onOpen: () => void }) => (
    <li data-row={name} className="flex items-start gap-3 rounded-md border bg-card p-3">
        <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-medium">{clean(title, 200)}</span>
                {badges}
                {installing && (
                    <Badge variant="secondary">
                        <Loader2 className="animate-spin" aria-hidden /> Installing...
                    </Badge>
                )}
            </div>
            <p className="line-clamp-2 break-words text-sm text-muted-foreground">{clean(text, 400)}</p>
        </div>
        <Button size="sm" variant="outline" aria-label={`${label} ${clean(title, 100)}`} onClick={onOpen}>
            {label === "Install" ? "Install" : "Details"}
        </Button>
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
    // Per item: what was typed, and the name of what an install just made. Dropped when the dialog closes (secrets) or the install worked.
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    const [justInstalled, setJustInstalled] = useState<Record<string, string>>({});
    const [confirm, setConfirm] = useState<Integration | null>(null);
    const [handKey, setHandKey] = useState(0);
    const op = useRef<{ id: string; key: string; then?: () => void; timer: number } | null>(null);
    const body = useRef<HTMLDivElement>(null);
    const openRef = useRef(false); // a change that ends after the dialog was closed is reported as a toast, once
    const back = useRef("");

    const mcp = useBrowse<CatalogServer>("mcp", open && seen.mcp, socket);
    const plugins = useBrowse<MarketplacePlugin>("plugins", open && seen.plugins, socket);
    const project = workspaces.find((w) => w.id === projectId);
    // Matched on where it came from, not on its name; what was added by hand has no origin
    const installsOf = (catalog: "registry" | "plugins", name: string) => integrations.filter((i) => i.origin?.catalog === catalog && i.origin.name === name);
    const itemKey = (d: Detail) => (d.kind === "mcp" ? `registry:${d.server.name}` : `plugins:${d.plugin.name}`);
    const draftFor = (d: Detail): Draft =>
        drafts[itemKey(d)] ??
        (d.kind === "mcp"
            ? (() => {
                  const idx = Math.max(0, d.server.options.findIndex((o) => !o.unsupported));
                  return { idx, vals: defaultsOf(d.server.options[idx]), label: labelFor(d.server.name), trusted: false };
              })()
            : { idx: 0, vals: {}, label: labelFor(d.plugin.name), trusted: false });
    const setDraft = (d: Detail) => (p: Partial<Draft>) => setDrafts((all) => ({ ...all, [itemKey(d)]: { ...draftFor(d), ...p } }));
    const projectNote = !projectId ? "No project is chosen: it is installed but switched on nowhere." : !project ? "The chosen project no longer exists: it is installed but switched on nowhere." : `It is switched on in ${project.name} only.`;

    const end = (err?: string) => {
        const o = op.current;
        if (!o) return;
        clearTimeout(o.timer);
        op.current = null;
        setBusy(null);
        if (err) {
            setErrors((e) => ({ ...e, [o.key]: err }));
            setSay(err);
            if (!openRef.current) toast.error(err);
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
            if (!r.error) {
                const said = o.then?.();
                // After the dialog was closed: one report per request, a test's result or a text that says what finished
                const rep = openRef.current ? null : closedReport(m, said || undefined);
                if (rep) (rep.ok ? toast.success : toast.error)(rep.text);
            }
        };
        const onClose = () => {
            if (op.current) end(LOST);
            // A sign-in that was waiting can't be finished on this connection
            setSignIns((all) => Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.finished ? v : { ...v, lost: true }])));
        };
        socket.addEventListener("message", onMsg);
        socket.addEventListener("close", onClose);
        return () => {
            socket.removeEventListener("message", onMsg);
            socket.removeEventListener("close", onClose);
        };
    }, [socket]);

    // "The source has changed": load the list again, and show the new source and commit in the open detail
    useEffect(() => {
        if (Object.values(errors).some((e) => e.includes("changed since you looked"))) plugins.reload();
    }, [errors]);
    useEffect(() => {
        if (detail?.kind !== "plugin") return;
        const fresh = plugins.items.find((p) => p.name === detail.plugin.name);
        if (fresh && JSON.stringify(fresh.source) !== JSON.stringify(detail.plugin.source)) setDetail({ kind: "plugin", plugin: fresh });
    }, [plugins.items]);
    // A sign-in that worked, or whose integration is gone, has nothing left to show
    useEffect(() => {
        setSignIns((all) => {
            const keep = Object.entries(all).filter(([k]) => {
                const [id, server] = k.split("\0");
                return integrations.some((i) => i.id === id && !i.signedIn?.includes(server ?? ""));
            });
            return keep.length === Object.keys(all).length ? all : Object.fromEntries(keep);
        });
    }, [integrations]);
    useEffect(() => {
        if (open && (tab === "mcp" || tab === "plugins")) setSeen((s) => (s[tab] ? s : { ...s, [tab]: true }));
    }, [open, tab]);
    // Back from a detail view: focus goes to the row that was opened
    useEffect(() => {
        if (!detail && back.current) body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(back.current)}"] button`)?.focus();
    }, [detail]);

    const ctx: Ctx = { project, busy, errors, tests, signIns, cursor, run, forget: (id, server) => setSignIns(({ [`${id}\0${server}`]: _, ...rest }) => rest) };
    // "Installed", or with the versions when they differ from the catalogue's (an item can be installed twice)
    const mark = (catalog: "registry" | "plugins", name: string, version?: string) => {
        const vs = installsOf(catalog, name).map((i) => i.origin?.version);
        if (!vs.length) return null;
        const other = vs.filter((v) => v && v !== version) as string[];
        return <Badge variant="secondary">{other.length || vs.length > 1 ? `Installed (version ${[...new Set(vs.map((v) => clean(v ?? "unknown", 40)))].join(", ")})` : "Installed"}</Badge>;
    };
    const openDetail = (d: Detail) => {
        back.current = d.kind === "mcp" ? d.server.name : d.plugin.name;
        setDetail(d);
    };
    const cs = project && cursor[project.id];
    const install = (d: Detail, label: string, msg: IncomingMessgageType) =>
        run(`install:${itemKey(d)}`, msg, () => {
            const said = `Installed ${label}${project ? ` and switched it on in ${project.name}` : ""}.`;
            setNotice(said);
            setSay(said);
            setDrafts(({ [itemKey(d)]: _, ...rest }) => rest); // typed values (secrets too) are not kept
            if (d.kind === "plugin") setJustInstalled((j) => ({ ...j, [itemKey(d)]: label }));
            else setDetail((cur) => (cur && itemKey(cur) === itemKey(d) ? null : cur));
            return said;
        });
    const found = detail?.kind === "plugin" ? integrations.find((i) => i.name === justInstalled[itemKey(detail)]) : undefined;
    const cats = [...new Set(plugins.items.map((p) => p.category).filter((x): x is string => !!x))].sort();
    const cat = cats.includes(category) ? category : "__all"; // a category the results don't have is not applied

    return (
        <Dialog
            open={open}
            onOpenChange={(o) => {
                setOpen(o);
                openRef.current = o;
                if (!o) {
                    setDrafts({}); // typed values (secrets too) are dropped; a change still running is reported when it ends

                    setJustInstalled({});
                }
                if (o) {
                    setProjectId(workspace?.id ?? "");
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
                    <Select value={project ? projectId : ""} onValueChange={setProjectId} disabled={!!busy || workspaces.length === 0}>
                        <SelectTrigger aria-labelledby="mp-project" className="w-56 max-w-full">
                            <SelectValue placeholder={workspaces.length ? "Choose a project" : "No projects"} />
                        </SelectTrigger>
                        <SelectContent>
                            {workspaces.map((w) => (
                                <SelectItem key={w.id} value={w.id}>
                                    {clean(w.name)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <span className="text-xs text-muted-foreground">{projectNote}</span>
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
                        // Laid over the list, not in it: when it goes, nothing under the mouse moves
                        <div className="sticky top-0 z-10 h-0">
                            <p role="status" className="rounded-md border border-green-600/50 bg-green-50 p-2 text-sm break-words shadow dark:bg-green-950">
                                {notice}
                            </p>
                        </div>
                    )}
                    {tab === "mcp" &&
                        (detail?.kind === "mcp" ? (
                            <McpDetail
                                server={detail.server}
                                draft={draftFor(detail)}
                                set={setDraft(detail)}
                                busy={!!busy}
                                installing={busy === `install:${itemKey(detail)}`}
                                error={errors[`install:${itemKey(detail)}`]}
                                note={projectNote}
                                versions={installsOf("registry", detail.server.name).map((i) => i.origin?.version ?? "unknown")}
                                onBack={() => setDetail(null)}
                                onInstall={(o, values) =>
                                    install(detail, draftFor(detail).label, { type: "install-server", payload: { name: detail.server.name, version: detail.server.version, choice: { kind: o.kind, index: o.index }, values, label: draftFor(detail).label, trusted: draftFor(detail).trusted, ...(project && { workspaceId: project.id }) } })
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
                                            label={installsOf("registry", s.name).length ? "Details of" : "Install"}
                                            installing={busy === `install:registry:${s.name}`}
                                            onOpen={() => openDetail({ kind: "mcp", server: s })}
                                        />
                                    );
                                }}
                            />
                        ))}
                    {tab === "plugins" &&
                        (detail?.kind === "plugin" ? (
                            <PluginDetail
                                plugin={detail.plugin}
                                draft={draftFor(detail)}
                                set={setDraft(detail)}
                                busy={!!busy}
                                installing={busy === `install:${itemKey(detail)}`}
                                error={errors[`install:${itemKey(detail)}`]}
                                note={projectNote}
                                installed={!!found}
                                onBack={() => setDetail(null)}
                                onInstall={() =>
                                    install(detail, draftFor(detail).label, { type: "install-plugin", payload: { name: detail.plugin.name, label: draftFor(detail).label, trusted: draftFor(detail).trusted, shown: detail.plugin.source, ...(project && { workspaceId: project.id }) } })
                                }
                            >
                                {found && <Found i={found} busy={!!busy} saving={busy === `values:${found.id}`} error={errors[`values:${found.id}`]} onSave={(values, done) => run(`values:${found.id}`, { type: "set-plugin-values", payload: { id: found.id, values } }, done)} />}
                            </PluginDetail>
                        ) : (
                            <Catalogue
                                b={{ ...plugins, items: plugins.items.filter((p) => cat === "__all" || p.category === cat) }}
                                what="plugins"
                                filter={
                                    <Select value={cat} onValueChange={setCategory}>
                                        <SelectTrigger aria-label="Category" className="w-44">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="__all">All categories</SelectItem>
                                            {cats.map((c) => (
                                                <SelectItem key={c} value={c}>
                                                    {clean(c, 100)}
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
                                                {p.category && <Badge variant="outline">{clean(p.category, 100)}</Badge>}
                                                {p.unsupported && <Badge variant="outline">Not supported yet</Badge>}
                                                {mark("plugins", p.name, p.version)}
                                            </>
                                        }
                                        label={installsOf("plugins", p.name).length ? "Details of" : "Install"}
                                        installing={busy === `install:plugins:${p.name}`}
                                        onOpen={() => openDetail({ kind: "plugin", plugin: p })}
                                    />
                                )}
                            />
                        ))}
                    {tab === "installed" && (
                        <>
                            {cs && (cs.problems.length > 0 || cs.envVars.length > 0) && (
                                <div className="space-y-1 rounded-md border p-2 text-sm break-words">
                                    {cs.problems.map((p, n) => (
                                        <p key={n}>
                                            Cursor{p.server ? ` (${clean(p.server, 80)})` : ""}: {clean(p.text, 300)}
                                        </p>
                                    ))}
                                    {cs.envVars.length > 0 && <p>For Cursor, set these environment variables before starting it: {cs.envVars.map((v) => `${clean(v.name, 80)} (${clean(v.server, 80)})`).join(", ")}</p>}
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
                            <AlertDialogAction onClick={() => confirm && run(`del:${confirm.id}`, { type: "delete-integration", payload: { id: confirm.id } }, () => { const said = `Uninstalled ${confirm.name}.`; setSay(said); return said; })}>Uninstall</AlertDialogAction>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
            </DialogContent>
        </Dialog>
    );
}
