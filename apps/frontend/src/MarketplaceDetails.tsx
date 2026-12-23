import type { CatalogOption, CatalogServer, MarketplacePlugin } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ArrowLeft, Loader2, Plus, TriangleAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link, NAME_OK, Problem, TrustSwitch, clean, httpsUrl } from "./MarketplaceParts";
import { defaultsOf, previewOf, valuesToSend, visible } from "./marketplaceFlow";

// What the user has typed for one item; kept while they look at another, dropped when the dialog closes or the install worked
export type Draft = { idx: number; vals: Record<string, string>; label: string; trusted: boolean };

const Back = ({ onBack, disabled }: { onBack: () => void; disabled?: boolean }) => (
    <Button variant="ghost" size="sm" onClick={onBack} disabled={disabled}>
        <ArrowLeft /> Back to the list
    </Button>
);

// Save as, the trust switch, what the trust means, the project note and Install: the same for a server and a plugin
function InstallBox({ draft, set, installing, busy, ready, error, note, above, onInstall }: {
    draft: Draft;
    set: (p: Partial<Draft>) => void;
    installing: boolean;
    busy: boolean;
    ready: boolean;
    error?: string;
    note: string;
    above?: React.ReactNode;
    onInstall: () => void;
}) {
    const ok = NAME_OK.test(draft.label);
    return (
        <div className="space-y-3">
            {above}
            <div className="space-y-1">
                <label htmlFor="save-as" className="text-sm font-medium">
                    Save as
                </label>
                <Input id="save-as" value={draft.label} disabled={installing} aria-invalid={!ok} onChange={(e) => set({ label: e.target.value })} />
                {!ok && <p className="text-xs text-destructive">Letters, numbers and dashes, up to 40.</p>}
            </div>
            <TrustSwitch name={draft.label} checked={draft.trusted} onChange={(trusted) => set({ trusted })} disabled={installing} />
            {draft.trusted && (
                <p role="note" className="rounded-md border-2 border-amber-500 bg-amber-500/10 p-2 text-sm">
                    Its tools will run without asking, in Claude and in Codex, also in "Ask before edits".
                </p>
            )}
            <p className="text-xs text-muted-foreground">{note}</p>
            <Problem>{error}</Problem>
            <Button disabled={busy || !ready || !ok} onClick={onInstall}>
                {installing ? <Loader2 className="animate-spin" /> : <Plus />} {installing ? "Installing..." : "Install"}
            </Button>
        </div>
    );
}

export function McpDetail({ server, draft, set, busy, installing, error, note, versions, onBack, onInstall }: {
    server: CatalogServer;
    draft: Draft;
    set: (p: Partial<Draft>) => void;
    busy: boolean;
    installing: boolean;
    error?: string;
    note: string;
    versions: string[]; // already installed from this entry
    onBack: () => void;
    onInstall: (o: CatalogOption, values: Record<string, string>) => void;
}) {
    const o = server.options[draft.idx];
    const head = useRef<HTMLHeadingElement>(null);
    useEffect(() => head.current?.focus(), [server.name]);
    const missing = (o?.inputs ?? []).filter((i) => i.required && !draft.vals[i.key]?.trim());
    const blocked = !o || !!o.unsupported || !!server.unsupported;
    const preview = o && !blocked ? previewOf(o, draft.vals) : { lines: [], pairs: [] };
    const { lines, pairs } = preview;
    return (
        <div className="space-y-4">
            <Back onBack={onBack} disabled={installing} />
            <div>
                <h3 ref={head} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
                    {clean(server.title, 200) || clean(server.name, 200)}
                </h3>
                <p className="break-all text-xs text-muted-foreground">
                    {clean(server.name, 200)} · {clean(server.version, 60)}
                    {versions.length > 0 && ` · installed: ${versions.map((v) => clean(v, 60)).join(", ")}`}
                </p>
                <p className="mt-2 whitespace-pre-line break-words text-sm">{clean(server.description, 1500)}</p>
                <p className="mt-1 text-sm">
                    <Link href={server.websiteUrl}>Website</Link>
                </p>
            </div>
            {(server.unsupported || o?.unsupported) && (
                <p role="note" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm break-words">
                    Can't be installed: {clean(server.unsupported ?? o?.unsupported, 500)}
                </p>
            )}
            {server.options.length > 1 && (
                <div className="space-y-1">
                    <label className="text-sm font-medium" id="opt-label">
                        Option
                    </label>
                    <Select value={String(draft.idx)} onValueChange={(v) => set({ idx: Number(v), vals: defaultsOf(server.options[Number(v)]) })} disabled={installing}>
                        <SelectTrigger aria-labelledby="opt-label" className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {server.options.map((x, n) => (
                                <SelectItem key={x.index + x.kind} value={String(n)}>
                                    {clean(x.label, 200)}
                                    {x.unsupported ? " (not supported yet)" : ""}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            )}
            {o && !blocked && (
                <>
                    {o.inputs.map((i) => {
                        const id = `in-${draft.idx}-${i.key}`;
                        const val = draft.vals[i.key] ?? "";
                        const put = (v: string) => set({ vals: { ...draft.vals, [i.key]: v } });
                        return (
                            <div key={i.key} className="space-y-1">
                                <label htmlFor={id} className="text-sm font-medium break-words">
                                    {clean(i.key, 100)}
                                    {i.required ? <span className="text-destructive"> * required</span> : null}
                                </label>
                                {i.description && <p className="line-clamp-3 break-words text-xs text-muted-foreground">{clean(i.description, 500)}</p>}
                                {i.choices?.length ? (
                                    <Select value={val || "__none"} onValueChange={(v) => put(v === "__none" ? "" : v)} disabled={installing}>
                                        <SelectTrigger id={id} className="w-full" aria-required={i.required}>
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {!i.required && <SelectItem value="__none">(none)</SelectItem>}
                                            {i.choices.map((c) => (
                                                <SelectItem key={c} value={c}>
                                                    {clean(c, 200)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                ) : i.repeated ? (
                                    <Textarea id={id} className="min-h-16 font-mono text-sm" style={i.secret ? ({ WebkitTextSecurity: "disc" } as React.CSSProperties) : undefined} autoComplete="off" placeholder="One per line" aria-required={i.required} disabled={installing} value={val} onChange={(e) => put(e.target.value)} />
                                ) : (
                                    <Input id={id} className="font-mono" type={i.secret ? "password" : "text"} autoComplete={i.secret ? "new-password" : "off"} aria-required={i.required} disabled={installing} value={val} onChange={(e) => put(e.target.value)} />
                                )}
                            </div>
                        );
                    })}
                    <div className="space-y-1">
                        <p className="text-sm font-medium">{o.kind === "package" ? "This command will be saved" : "This address will be saved"}</p>
                        <Problem>{preview.error}</Problem>
                        {/* Whole, never cut: invisible characters as escapes, long runs of spaces as marks, and it wraps */}
                        <ol className="space-y-0.5">
                            {lines.map((l, n) => (
                                <li key={n}>
                                    <code className="block break-all whitespace-pre-wrap rounded bg-muted px-2 py-0.5 text-xs">{visible(l)}</code>
                                </li>
                            ))}
                        </ol>
                        {pairs.length > 0 && (
                            <ul className="space-y-0.5 text-xs">
                                {pairs.map((p, n) => (
                                    <li key={n} className="break-all">
                                        <span className="text-muted-foreground">{p.kind === "env" ? "env" : "header"}</span> <code className="break-all whitespace-pre-wrap">{visible(p.name)}</code> = <code className="break-all whitespace-pre-wrap">{visible(p.value)}</code>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <p className="text-xs text-muted-foreground">Secret values show as their name, stay on this computer and are never shown again.</p>
                        {o.kind === "package" && /^npx(\s|$)/.test(lines[0] ?? "") && (
                            <p className="text-xs text-muted-foreground">When it runs, the app adds --prefix with an empty folder of its own, so the project's own files can't change which package runs.</p>
                        )}
                    </div>
                </>
            )}
            {!blocked && (
                <InstallBox
                    draft={draft}
                    set={set}
                    installing={installing}
                    busy={busy}
                    ready={!missing.length && !preview.error}
                    error={error}
                    note={`${missing.length ? `Fill in: ${missing.map((m) => clean(m.key, 100)).join(", ")}. ` : ""}${note}`}
                    above={(o?.warnings?.length ?? 0) > 0 && (
                        <div role="alert" className="space-y-1 rounded-md border-2 border-amber-500 bg-amber-500/10 p-3 text-sm">
                            <p className="flex items-center gap-1 font-semibold">
                                <TriangleAlert className="size-4" aria-hidden /> This container gets more access than usual
                            </p>
                            {o!.warnings!.map((w) => (
                                <p key={w} className="break-words">
                                    {clean(w, 500)}
                                </p>
                            ))}
                        </div>
                    )}
                    onInstall={() => onInstall(o!, valuesToSend(o!, draft.vals))}
                />
            )}
        </div>
    );
}

export function PluginDetail({ plugin, draft, set, busy, installing, error, note, installed, onBack, onInstall, children }: {
    plugin: MarketplacePlugin;
    draft: Draft;
    set: (p: Partial<Draft>) => void;
    busy: boolean;
    installing: boolean;
    error?: string;
    note: string;
    installed: boolean; // the result is shown below instead of the install form
    onBack: () => void;
    onInstall: () => void;
    children?: React.ReactNode;
}) {
    const head = useRef<HTMLHeadingElement>(null);
    useEffect(() => head.current?.focus(), [plugin.name]);
    const src = plugin.source;
    const d = plugin.declares;
    return (
        <div className="space-y-4">
            <Back onBack={onBack} disabled={installing} />
            <div>
                <h3 ref={head} tabIndex={-1} className="break-words text-lg font-semibold outline-none">
                    {clean(plugin.name, 200)}
                </h3>
                <p className="text-xs text-muted-foreground break-words">
                    {[plugin.category, plugin.author && `by ${plugin.author}`, plugin.version && `version ${plugin.version}`].filter(Boolean).map((x) => clean(x, 100)).join(" · ")}
                </p>
                <p className="mt-2 whitespace-pre-line break-words text-sm">{clean(plugin.description, 1500)}</p>
                <div className="mt-2 space-y-1 rounded-md border p-2 text-sm break-words">
                    <p>
                        Source repository: {src ? <Link href={src.url}>{clean(src.url, 300)}</Link> : <span className="text-muted-foreground">not given, so it can't be installed from here</span>}
                        {src?.path ? <span className="text-muted-foreground"> (folder {clean(src.path, 200)})</span> : null}
                    </p>
                    <p>
                        Commit:{" "}
                        {src?.commit ? (
                            <code className="break-all">{clean(src.commit, 100)}</code>
                        ) : src?.ref ? (
                            <span>
                                none pinned, only the name <code>{clean(src.ref, 100)}</code>. A name like this can move to other code later, so what is downloaded may differ from what the maintainers reviewed.
                            </span>
                        ) : (
                            <span className="text-muted-foreground">none pinned: the repository's current version is fetched</span>
                        )}
                    </p>
                    <p>
                        Installing downloads this code to this computer. Hooks and servers in it can run code here. Install only if you trust it.
                        {httpsUrl(plugin.homepage) && plugin.homepage !== src?.url && (
                            <>
                                {" "}
                                <Link href={plugin.homepage}>Homepage</Link>
                            </>
                        )}
                    </p>
                </div>
                {d && (
                    <p className="mt-2 text-sm break-words">
                        The catalogue lists:{" "}
                        {[
                            d.skills && `${d.skills} skill(s)`,
                            d.commands && `${d.commands} command(s)`,
                            d.agents && `${d.agents} subagent(s)`,
                            d.hooks && "hooks",
                            d.mcpServers && `MCP servers ${d.mcpServers.map((x) => clean(x, 60)).join(", ")}`,
                            d.lspServers && `language servers ${d.lspServers.map((x) => clean(x, 60)).join(", ")}`,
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
            {plugin.unsupported && <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-sm break-words">Can't be installed: {clean(plugin.unsupported, 500)}</p>}
            {!installed && !plugin.unsupported && <InstallBox draft={draft} set={set} installing={installing} busy={busy} ready={!!src} error={error} note={note} onInstall={onInstall} />}
            {children}
        </div>
    );
}
