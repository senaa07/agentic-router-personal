import type { CatalogInput, CatalogOption, CatalogServer, IntegrationConfig } from "commons/types";
import type { RegistryServer } from "./catalog";

// Turning a registry entry into a config. Registry text is untrusted: nothing here goes through a shell
// (the agents spawn the command directly), and what the user is shown is built by this same code.

type Pkg = NonNullable<RegistryServer["packages"]>[number];
type Remote = NonNullable<RegistryServer["remotes"]>[number];
type Argument = NonNullable<Pkg["runtimeArguments"]>[number];
type NamedInput = NonNullable<Pkg["environmentVariables"]>[number];
type Variable = NonNullable<NamedInput["variables"]>[string];
type Vars = Record<string, Variable> | null | undefined;
export type Choice = { kind: "package" | "remote"; index: number };
type Pair = CatalogOption["pairs"][number];

// What every definition of one key says, merged: secret or required if ANY says so
type Merged = { description?: string; required: boolean; secret: boolean; default?: string; choices?: string[]; repeated: boolean };
type Def = { meta: Variable; secret: boolean; required: boolean; repeated: boolean };

// Pass 1 (keys unset) only collects definitions; pass 2 uses the merged result.
// values null = placeholders (<KEY>), the same code path as a real build
type Ctx = {
    values: Record<string, string> | null;
    defs: Map<string, Def[]>;
    keys?: Map<string, Merged>;
    asked: Set<string>;
    pairs: Pair[];
};
type Own = { secret?: boolean; required?: boolean; repeated?: boolean };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const has = (o: object, k: string) => Object.hasOwn(o, k);

function merge(key: string, defs: Def[]): Merged {
    const defaults = new Set(defs.map((d) => d.meta.default ?? d.meta.value).filter((v): v is string => !!v));
    if (defaults.size > 1) throw new Error(`The entry gives "${key}" conflicting defaults.`);
    const choiceSets = new Set(defs.filter((d) => d.meta.choices?.length).map((d) => JSON.stringify([...d.meta.choices!].sort())));
    if (choiceSets.size > 1) throw new Error(`The entry gives "${key}" conflicting choices.`);
    const secret = defs.some((d) => d.secret);
    const def = [...defaults][0];
    return {
        description: defs.find((d) => d.meta.description)?.meta.description || undefined,
        // A secret's default is never applied, so a value is needed
        required: defs.some((d) => d.required) || (secret && !!def),
        secret,
        default: secret ? undefined : def,
        choices: defs.find((d) => d.meta.choices?.length)?.meta.choices ?? undefined,
        repeated: defs.some((d) => d.repeated),
    };
}

// One use of a key: records the definition (pass 1) and gives back its value
function define(ctx: Ctx, key: string, meta: Variable, own: Own = {}): { v: string; secret: boolean } {
    const list = ctx.defs.get(key) ?? [];
    list.push({ meta, secret: !!meta.isSecret || !!own.secret, required: !!meta.isRequired || !!own.required, repeated: !!own.repeated });
    ctx.defs.set(key, list);
    const m = ctx.keys?.get(key);
    if (!m) return { v: `<${key}>`, secret: false };
    if (!ctx.values) return { v: `<${key}>`, secret: m.secret };
    let v = has(ctx.values, key) ? ctx.values[key]! : "";
    if (v === "") v = m.default ?? "";
    if (v === "" && m.required) throw new Error(`Missing required value: ${key}`);
    if (m.choices && v !== "" && !(m.repeated ? v.split("\n").filter(Boolean) : [v]).every((x) => m.choices!.includes(x))) {
        throw new Error(`The value for ${key} isn't one of the allowed choices.`);
    }
    return { v, secret: m.secret };
}

// {x} with a matching variable is replaced. Any other {x} stays literal, except in env and header
// values (strict), where it becomes a required, secret input of that name
function fill(ctx: Ctx, template: string, vars: Vars, own: Own, strict = false): { text: string; secret: boolean; used: number; filled: number } {
    let secret = false;
    let used = 0;
    let filled = 0;
    const text = template.replace(/\{([^{}]+)\}/g, (whole, k: string) => {
        const meta: Variable | undefined = vars && has(vars, k) ? vars[k] : strict ? { isRequired: true, isSecret: true } : undefined;
        if (!meta) return whole;
        const r = define(ctx, k, meta, own);
        used++;
        if (r.v !== "") filled++;
        secret ||= r.secret;
        return r.v;
    });
    return { text, secret, used, filled };
}

// The value of an argument, env var or header: its template if it has one, otherwise asked from the user
function resolve(ctx: Ctx, item: NamedInput | Argument, key: string, strict: boolean, repeated = false): { v: string; secret: boolean } {
    const own: Own = { secret: !!item.isSecret, required: !!item.isRequired, repeated };
    if (item.value) {
        const f = fill(ctx, item.value, item.variables, own, strict);
        // "Bearer {token}" with no token is left out, not sent as "Bearer "
        return { v: f.used > 0 && f.filled === 0 ? "" : f.text, secret: f.secret || !!item.isSecret };
    }
    return define(ctx, key, item, own);
}

// Arguments that need quoting to be told apart in what the user sees
export const quoteArg = (a: string) => (/^[A-Za-z0-9_@%+=:,./<>#~-]+$/.test(a) ? a : JSON.stringify(a));

type Tok = { t: string; secret: boolean };

function argTokens(ctx: Ctx, a: Argument, n: number): Tok[] {
    const name = a.type === "named" ? a.name || undefined : undefined;
    // "--read-only" with nothing else to say is a flag: kept, not asked for
    if (name && !a.value && !a.default && !a.description && !a.choices?.length && !a.valueHint && !a.isRequired && !Object.keys(a.variables ?? {}).length) {
        return [{ t: name, secret: false }];
    }
    let key = a.valueHint || a.name || `argument ${n + 1}`;
    if (!a.value) {
        // Two different arguments asking for something get their own inputs, even with the same hint
        const base = key;
        for (let i = 2; ctx.asked.has(key); i++) key = `${base} #${i}`;
        ctx.asked.add(key);
    }
    const { v, secret } = resolve(ctx, a, key, false, !!a.isRepeated);
    // Repeated: one per line, each its own argument. An empty optional value is left out.
    const vals = a.isRepeated ? v.split("\n").filter(Boolean) : v === "" ? [] : [v];
    return vals.flatMap((x) => (name ? [{ t: name, secret }, { t: x, secret }] : [{ t: x, secret }]));
}

function pairsOf(ctx: Ctx, list: NamedInput[] | null | undefined, kind: Pair["kind"]): Record<string, string> {
    const out: [string, string][] = [];
    for (const e of list ?? []) {
        if (kind === "env" ? !ENV_NAME.test(e.name) : !/^[A-Za-z0-9-]+$/.test(e.name)) throw new Error(`A ${kind === "env" ? "environment variable" : "header"} name in this entry isn't valid.`);
        const { v } = resolve(ctx, e, e.name, true);
        if (v === "") continue;
        out.push([e.name, v]);
        ctx.pairs.push({ kind, name: e.name, value: v });
    }
    return Object.fromEntries(out);
}

const refuse = (what: string, v: string) => {
    if (v.startsWith("-")) throw new Error(`The ${what} in this entry starts with "-", which isn't allowed.`);
};

function loopback(host: string) {
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
function checkUrl(url: string) {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        throw new Error("The remote URL isn't valid.");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) {
        throw new Error("The remote URL must be https (http only on this computer).");
    }
}

// docker -e KEY=value, in any of its spellings, becomes -e KEY plus an env entry, so the value isn't on the command line
function takeEnv(ctx: Ctx, toks: Tok[], env: [string, string][]): Tok[] {
    const out: Tok[] = [];
    const take = (kv: string) => {
        const eq = kv.indexOf("=");
        const key = kv.slice(0, eq);
        env.push([key, kv.slice(eq + 1)]);
        ctx.pairs.push({ kind: "env", name: key, value: kv.slice(eq + 1) });
        out.push({ t: "-e", secret: false }, { t: key, secret: false });
    };
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i]!.t;
        const next = toks[i + 1]?.t ?? "";
        const m = /^(?:--env[=\s]\s*|-e[=\s]?\s*)([A-Za-z_]\w*=[\s\S]*)$/.exec(t);
        if ((t === "-e" || t === "--env") && /^[A-Za-z_]\w*=/.test(next)) take(toks[++i]!.t);
        else if (m) take(m[1]!);
        else out.push(toks[i]!);
    }
    return out;
}

const DOCKER_OK = new Set(["-i", "--rm", "--init", "--read-only", "-e", "--env", "--name"]);
const DOCKER_TAKES = new Set(["-e", "--env", "--name"]);

// Docker arguments the user should look at before installing: anything not on the short harmless list
function dockerWarnings(toks: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i]!;
        const opt = t.split("=")[0]!;
        if (!t.startsWith("-")) {
            out.push(`Extra docker argument "${t.slice(0, 30)}"`);
            continue;
        }
        if (DOCKER_OK.has(opt)) {
            if (DOCKER_TAKES.has(opt) && !t.includes("=")) i++;
            continue;
        }
        out.push(`Docker option ${opt.slice(0, 30)} can widen what the container reaches`);
        // Its value is the next argument, unless it carries one with "="
        if (!t.includes("=") && toks[i + 1] && !toks[i + 1]!.startsWith("-")) i++;
    }
    return out;
}

const NPX_BAD = /^(?:-[cp]|--call\b|--package\b)/;
const UVX_BAD = /^(?:--from\b|--with|--index|--default-index|--extra-index-url|--find-links|-f$|-i$|--no-index)/;
// On the final argument list, so typed values and defaults can't slip past
function refuseWidening(type: "npm" | "pypi", toks: string[]) {
    const bad = toks.find((t) => (type === "npm" ? NPX_BAD : UVX_BAD).test(t));
    if (bad) throw new Error(`This entry passes "${bad.split("=")[0]!.slice(0, 20)}" to ${type === "npm" ? "npx" : "uvx"}, which could run something other than the package. It isn't allowed.`);
}

type Built = { config: IntegrationConfig; warnings?: string[] };

function packageConfig(ctx: Ctx, p: Pkg): Built {
    const type = p.registryType;
    if (type !== "npm" && type !== "pypi" && type !== "oci") throw new Error(`Packages of type "${type.slice(0, 20)}" aren't supported yet.`);
    if (p.transport && p.transport.type !== "stdio") throw new Error(`Uses the "${p.transport.type.slice(0, 20)}" transport, which isn't supported yet.`);
    refuse("package name", p.identifier);
    if (p.version) refuse("version", p.version);

    const docker = type === "oci";
    // Docker gets run -i --rm from us, once, whatever the entry lists
    const runtime = (p.runtimeArguments ?? []).filter((a) => !(docker && ["run", "-i", "--rm"].includes((a.name || a.value || "").trim()) && (a.type === "positional" || !a.value)));
    let n = 0;
    let rt = runtime.flatMap((a) => argTokens(ctx, a, n++));
    const pa = (p.packageArguments ?? []).flatMap((a) => argTokens(ctx, a, n++));
    const env: [string, string][] = [];
    if (docker) rt = takeEnv(ctx, rt, env);
    const own = pairsOf(ctx, p.environmentVariables, "env");
    env.push(...Object.entries(own));
    const secretArgs = [...rt, ...pa].some((x) => x.secret);
    const rtT = rt.map((x) => x.t);
    const out = (command: string, args: string[], warnings?: string[]): Built => ({
        config: { kind: "stdio", command, args, env: Object.fromEntries(env), ...(secretArgs ? { secretArgs } : {}) },
        ...(warnings?.length ? { warnings } : {}),
    });

    if (type === "npm") {
        refuseWidening("npm", rtT);
        const spec = p.version ? `${p.identifier}@${p.version}` : p.identifier;
        return out("npx", [...(rtT.includes("-y") || rtT.includes("--yes") ? [] : ["-y"]), ...rtT, spec, ...pa.map((x) => x.t)]);
    }
    if (type === "pypi") {
        refuseWidening("pypi", rtT);
        return out("uvx", [...rtT, p.version ? `${p.identifier}==${p.version}` : p.identifier, ...pa.map((x) => x.t)]);
    }
    const last = p.identifier.split("/").pop() ?? "";
    const image = p.version && !/[:@]/.test(last) ? `${p.identifier}:${p.version}` : p.identifier;
    const done = new Set(rtT.flatMap((t, i) => (rtT[i - 1] === "-e" ? [t] : [])));
    const more = Object.keys(own).filter((k) => !done.has(k)).flatMap((k) => ["-e", k]);
    return out("docker", ["run", "-i", "--rm", ...rtT, ...more, image, ...pa.map((x) => x.t)], dockerWarnings(rtT));
}

function remoteConfig(ctx: Ctx, r: Remote): Built {
    if (r.type !== "streamable-http" && r.type !== "sse") throw new Error(`Uses the "${r.type.slice(0, 20)}" transport, which isn't supported yet.`);
    const url = fill(ctx, r.url, r.variables, {}).text;
    // A preview has <KEY> in place of values, which no URL parser accepts in a host
    if (ctx.values) checkUrl(url);
    else if (!/^https:\/\//.test(r.url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(r.url)) {
        throw new Error("The remote URL must be https (http only on this computer).");
    }
    // Which part of the URL holds a secret: userinfo and host (nothing may be shown) or only the path and query
    let secretUrl: "path" | "host" | undefined;
    const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(r.url)?.[0].length ?? 0;
    for (const m of r.url.matchAll(/\{([^{}]+)\}/g)) {
        if (!ctx.keys?.get(m[1]!)?.secret) continue;
        secretUrl = m.index! < authority ? "host" : (secretUrl ?? "path");
        if (secretUrl === "host") break;
    }
    return { config: { kind: r.type === "sse" ? "sse" : "http", url, headers: pairsOf(ctx, r.headers, "header"), ...(secretUrl ? { secretUrl } : {}) } };
}

function build(ctx: Ctx, s: RegistryServer, choice: Choice): Built {
    if (choice.kind === "package") {
        const p = s.packages?.[choice.index];
        if (!p) throw new Error("That package isn't in this registry entry.");
        return packageConfig(ctx, p);
    }
    const r = s.remotes?.[choice.index];
    if (!r) throw new Error("That remote isn't in this registry entry.");
    return remoteConfig(ctx, r);
}

// Two passes of the same code: the first collects every definition of every key, the second builds
// with them merged. values null = a preview with <KEY> in place of what the user types.
function run(s: RegistryServer, choice: Choice, values: Record<string, string> | null) {
    const pass = (keys: Ctx["keys"], v: Ctx["values"]) => {
        const ctx: Ctx = { values: v, defs: new Map(), keys, asked: new Set(), pairs: [] };
        return { ctx, built: build(ctx, s, choice) };
    };
    const first = pass(undefined, null);
    const keys = new Map([...first.ctx.defs].map(([k, d]) => [k, merge(k, d)] as const));
    const { ctx, built } = pass(keys, values);
    const inputs: CatalogInput[] = [...keys].map(([key, m]) => ({
        key,
        description: [m.description, m.repeated ? "(one per line)" : ""].filter(Boolean).join(" ") || undefined,
        required: m.required,
        secret: m.secret,
        default: m.default,
        choices: m.choices?.length ? m.choices : undefined,
    }));
    return { ...built, inputs, pairs: ctx.pairs };
}

export const buildConfig = (s: RegistryServer, choice: Choice, values: Record<string, string>): IntegrationConfig => run(s, choice, values).config;

// The program a stdio config needs on this computer, if any
export const runtimeOf = (c: IntegrationConfig) => (c.kind === "stdio" && ["npx", "uvx", "docker"].includes(c.command) ? c.command : undefined);

export function toCatalogServer(s: RegistryServer): CatalogServer {
    const options: CatalogOption[] = [
        ...(s.packages ?? []).map((p, index) => ({ kind: "package" as const, index, label: `${p.registryType} ${p.identifier}${p.version ? ` ${p.version}` : ""}` })),
        ...(s.remotes ?? []).map((r, index) => ({ kind: "remote" as const, index, label: `${r.type} ${r.url}` })),
    ].map((o) => {
        try {
            const r = run(s, o, null);
            const c = r.config;
            const preview = c.kind === "stdio" ? [c.command, ...c.args].map(quoteArg).join(" ") : c.kind === "plugin" ? "" : c.url;
            return { ...o, inputs: r.inputs, preview, pairs: r.pairs, ...(r.warnings ? { warnings: r.warnings } : {}) };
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
