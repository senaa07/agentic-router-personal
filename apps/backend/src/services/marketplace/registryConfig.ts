import type { CatalogOption, CatalogServer, IntegrationConfig, RegistryServer } from "commons/types";
import { quoteArg, run, show } from "commons/types";

export { buildConfig, quoteArg, show } from "commons/types";

// The program a stdio config needs on this computer, if any
export const runtimeOf = (c: IntegrationConfig) => (c.kind === "stdio" && ["npx", "uvx", "docker"].includes(c.command) ? c.command : undefined);

// What goes to the browser is limited per entry (all its options together) and, in catalog.ts, per page
const MAX_ENTRY = 100_000;

export function toCatalogServer(s: RegistryServer): CatalogServer {
    const tooBig = JSON.stringify([s.packages, s.remotes]).length > MAX_ENTRY;
    const options: CatalogOption[] = [
        ...(s.packages ?? []).map((p, index) => ({ kind: "package" as const, index, label: `${p.registryType} ${p.identifier}${p.version ? ` ${p.version}` : ""}` })),
        ...(s.remotes ?? []).map((r, index) => ({ kind: "remote" as const, index, label: `${r.type} ${r.url}` })),
    ].map((o) => {
        try {
            const r = run(s, o, null);
            const c = r.config;
            const preview = c.kind === "stdio" ? [c.command, ...c.args].map(quoteArg).join(" ") : c.kind === "plugin" ? "" : show(c.url);
            const pairs = r.pairs.map((p) => ({ ...p, name: show(p.name), value: show(p.value) }));
            if (tooBig) throw new Error("This entry is too large to show, so it can't be installed from here.");
            const raw = o.kind === "package" ? s.packages?.[o.index] : s.remotes?.[o.index];
            return { ...o, inputs: r.inputs, preview, raw, pairs, ...(r.warnings?.length ? { warnings: r.warnings.map(show) } : {}) };
        } catch (e) {
            return { ...o, inputs: [], preview: "", pairs: [], unsupported: (e as Error).message };
        }
    });
    const usable = options.some((o) => !o.unsupported);
    return {
        name: s.name,
        version: s.version,
        title: s.title || undefined,
        description: s.description ?? "",
        websiteUrl: s.websiteUrl?.startsWith("https://") ? s.websiteUrl : undefined,
        options,
        unsupported: usable ? undefined : (options[0]?.unsupported ?? "This entry lists no package or remote to install."),
    };
}
