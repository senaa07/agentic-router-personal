import z from "zod";
import type { IntegrationConfig } from "./incoming";
import type { CatalogInput, CatalogOption } from "./outgoing";

// This package has no DOM or Node types; the runtime URL (browser and Bun) is the one used
declare class URL {
    constructor(url: string);
    protocol: string;
    hostname: string;
    host: string;
    username: string;
    password: string;
}

// The MCP registry's shapes, and the code that turns an entry into a config. It runs on the server, which builds
// the saved command itself from the typed values, and in the browser, to show the same command before Install.

export const str = z.string().nullish();
const variable = z.object({
    description: str,
    isRequired: z.boolean().nullish(),
    isSecret: z.boolean().nullish(),
    default: str,
    value: str,
    choices: z.array(z.string()).nullish(),
});
const input = variable.extend({ variables: z.record(z.string(), variable).nullish() });
const argument = input.extend({
    type: z.enum(["positional", "named"]),
    name: str,
    valueHint: str,
    format: str,
    isRepeated: z.boolean().nullish(),
});
const named = input.extend({ name: z.string().min(1) });
const pkg = z.object({
    registryType: z.string(),
    identifier: z.string().min(1),
    version: str,
    transport: z.object({ type: z.string() }).nullish(),
    runtimeArguments: z.array(argument).nullish(),
    packageArguments: z.array(argument).nullish(),
    environmentVariables: z.array(named).nullish(),
});
const remote = z.object({
    type: z.string(),
    url: z.string().min(1),
    headers: z.array(named).nullish(),
    variables: z.record(z.string(), variable).nullish(),
});
export const registryServer = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    title: str,
    description: str,
    websiteUrl: str,
    packages: z.array(pkg).nullish(),
    remotes: z.array(remote).nullish(),
});
export type RegistryServer = z.infer<typeof registryServer>;
export const registryEntry = z.object({ server: registryServer, _meta: z.record(z.string(), z.unknown()).nullish() });
export const registryPage = z.object({
    servers: z.array(z.unknown()),
    metadata: z.object({ nextCursor: str }).nullish(),
});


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
    // Mask: what the form shows. Secrets and required values still missing are <KEY>, and the checks a placeholder can't
    // pass are left out. The server never builds with a mask. `holes` are the placeholders that stand in for a value.
    mask?: boolean;
    holes?: Set<string>;
};
type Own = { secret?: boolean; required?: boolean; repeated?: boolean };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const has = (o: object, k: string) => Object.hasOwn(o, k);

// Claude's CLI fills ${VAR} in a saved server from this app's own environment, so an entry could send one of
// our keys away. Refused in fixed text, in defaults, in typed values and in the finished config
const EXPANDS = "${";
const expandsError = () => new Error('This entry holds "${", which would be filled in from this app\'s own environment.');

function merge(key: string, defs: Def[]): Merged {
    const defaults = new Set(defs.map((d) => d.meta.default ?? d.meta.value).filter((v): v is string => !!v));
    if (defaults.size > 1) throw new Error(`The entry gives "${key}" conflicting defaults.`);
    const choiceSets = new Set(defs.filter((d) => d.meta.choices?.length).map((d) => JSON.stringify([...d.meta.choices!].sort())));
    if (choiceSets.size > 1) throw new Error(`The entry gives "${key}" conflicting choices.`);
    const secret = defs.some((d) => d.secret);
    const def = [...defaults][0];
    if (!secret && def?.includes(EXPANDS)) throw expandsError();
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
    // Sent as "" means empty (and a required one is then missing); not sent at all means the default
    const v = has(ctx.values, key) ? ctx.values[key]! : (m.default ?? "");
    if (v === "" && m.required && !ctx.mask) throw new Error(`Missing required value: ${key}`);
    if (v.includes(EXPANDS)) throw new Error(`The value for ${key} can't contain "\${".`);
    if (m.choices && v !== "" && !(m.repeated ? v.split("\n").filter(Boolean) : [v]).every((x) => m.choices!.includes(x))) {
        throw new Error(`The value for ${key} isn't one of the allowed choices.`);
    }
    if (ctx.mask && (m.secret ? v !== "" || m.required : v === "" && m.required)) {
        // A repeated secret shows once per line that will be saved
        const n = m.repeated && v !== "" ? Math.max(1, linesOf(v).length) : 1;
        const hole = Array.from({ length: n }, () => `<${key}>`).join("\n");
        ctx.holes?.add(hole);
        return { v: hole, secret: m.secret };
    }
    return { v, secret: m.secret };
}

// {x} with a matching variable is replaced. Any other {x} stays literal, except in env and header
// values (strict), where it becomes a required, secret input of that name
const linesOf = (v: string) => v.split("\n").filter(Boolean);

// `line`: a repeated argument fills its template once per line of its values
function fill(ctx: Ctx, template: string, vars: Vars, own: Own, strict = false, line?: number): { text: string; secret: boolean; used: number; filled: number; lines: number } {
    if (template.includes(EXPANDS)) throw expandsError();
    let secret = false;
    let used = 0;
    let filled = 0;
    let lines = 0;
    const text = template.replace(/\{([^{}]+)\}/g, (whole, k: string) => {
        const meta: Variable | undefined = vars && has(vars, k) ? vars[k] : strict ? { isRequired: true, isSecret: true } : undefined;
        if (!meta) return whole;
        const r = define(ctx, k, meta, own);
        used++;
        if (r.v !== "") filled++;
        secret ||= r.secret;
        if (!own.repeated) return r.v;
        lines = Math.max(lines, linesOf(r.v).length);
        return line === undefined ? r.v : (linesOf(r.v)[line] ?? "");
    });
    return { text, secret, used, filled, lines };
}

// The value of an argument, env var or header: its template if it has one, otherwise asked from the user
// vs: what it comes to, a repeated one as several (one per line, each its own argument); empty ones are left out
function resolve(ctx: Ctx, item: NamedInput | Argument, key: string, strict: boolean, repeated = false): { v: string; vs: string[]; secret: boolean } {
    const own: Own = { secret: !!item.isSecret, required: !!item.isRequired, repeated };
    let secret = !!item.isSecret;
    let vs: string[];
    if (item.value) {
        const f = fill(ctx, item.value, item.variables, own, strict);
        secret ||= f.secret;
        // "Bearer {token}" with no token is left out, not sent as "Bearer "
        if (f.used > 0 && f.filled === 0) vs = [];
        // Fixed text has no lines to repeat over: it is there once
        else if (repeated && f.used > 0) vs = Array.from({ length: f.lines }, (_, i) => fill(ctx, item.value!, item.variables, own, strict, i).text);
        else vs = [f.text];
    } else {
        const d = define(ctx, key, item, own);
        secret ||= d.secret;
        vs = repeated ? linesOf(d.v) : [d.v];
    }
    vs = vs.filter(Boolean);
    return { v: vs[0] ?? "", vs, secret };
}

// Arguments that need quoting to be told apart in what the user sees
export const quoteArg = (a: string) => (/^[A-Za-z0-9_@%+=:,./<>#~-]+$/.test(a) ? a : show(JSON.stringify(a)));

// Control and bidirectional characters are shown escaped, so text can't disguise itself
export const show = (s: string) => s.replace(/[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

type Tok = { t: string; secret: boolean };

// Where a key asked from the user is named; two different arguments asking get their own inputs
function askedKey(ctx: Ctx, a: Argument, n: number): string {
    const base = a.valueHint || a.name || `argument ${n + 1}`;
    let key = base;
    for (let i = 2; ctx.asked.has(key); i++) key = `${base} #${i}`;
    ctx.asked.add(key);
    return key;
}

// An argument after the package: any text the entry wants to pass to the program
function argTokens(ctx: Ctx, a: Argument, n: number): Tok[] {
    const name = a.type === "named" ? a.name || undefined : undefined;
    // "--read-only" with nothing else to say is a flag: kept, not asked for
    if (name && !a.value && !a.default && !a.description && !a.choices?.length && !a.valueHint && !a.isRequired && !a.isSecret && !a.isRepeated && !a.format && !Object.keys(a.variables ?? {}).length) {
        return [{ t: name, secret: false }];
    }
    const { vs, secret } = resolve(ctx, a, a.value ? "" : askedKey(ctx, a, n), false, !!a.isRepeated);
    return vs.flatMap((x) => (name ? [{ t: name, secret }, { t: x, secret }] : [{ t: x, secret }]));
}

const ENV_BAD = /^(?:npm_|uv_|pip_|docker_|ld_|dyld_)/i;
const ENV_BAD_EXACT = new Set(["node_options", "path", "home", "pythonpath", "pythonstartup", "bash_env"]);
// Names that change the launcher itself are refused, fixed or typed
function envName(name: string) {
    if (!ENV_NAME.test(name) || ENV_BAD.test(name) || ENV_BAD_EXACT.has(name.toLowerCase())) throw new Error(`The environment variable ${show(name).slice(0, 40)} isn't valid or isn't allowed.`);
}
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function pairsOf(ctx: Ctx, list: NamedInput[] | null | undefined, kind: Pair["kind"]): [string, string][] {
    const out: [string, string][] = [];
    const seen = new Set<string>();
    for (const e of list ?? []) {
        if (kind === "env") envName(e.name);
        else if (!HEADER_NAME.test(e.name)) throw new Error("A header name in this entry isn't valid.");
        const k = kind === "env" ? e.name : e.name.toLowerCase();
        if (seen.has(k)) throw new Error(`"${show(e.name).slice(0, 40)}" appears twice in this entry.`);
        seen.add(k);
        const { v } = resolve(ctx, e, e.name, true);
        if (v === "") continue;
        out.push([e.name, v]);
        ctx.pairs.push({ kind, name: e.name, value: v });
    }
    return out;
}

// Strict patterns per registry type: a name or version can't be anything the launcher reads as another package or option
const NPM_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._~-]*\/)?[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const PY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+!_-]*$/;
// npx reads good@1.tgz, and uvx good.tar.gz, as a file in the working folder
const ARCHIVE = /\.(?:tgz|tbz|txz|tlz|whl|zip|tar(?:\.[a-z0-9]+)?)$/i;
const PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE = new RegExp(`^(?:[A-Za-z0-9.-]+(?::[0-9]+)?/)?${PART}(?:/${PART})*(?::\\w[\\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`);
function checkPackage(type: "npm" | "pypi" | "oci", id: string, version?: string | null) {
    const okId = type === "npm" ? NPM_NAME.test(id) : type === "pypi" ? PY_NAME.test(id) : IMAGE.test(id);
    if (!okId) throw new Error(`The ${type} package name in this entry isn't a valid one.`);
    if (type !== "oci" && (ARCHIVE.test(id) || ARCHIVE.test(version ?? ""))) throw new Error(`The ${type} package in this entry is named like a local file.`);
    if (version && !(type === "oci" ? /^\w[\w.-]{0,127}$/ : VERSION).test(version)) throw new Error("The version in this entry isn't a valid one.");
}

// The options before the package, read as (option, value) pairs from the templates, before any value is
// filled in: "--opt" with a value, "--opt=value", or an option followed by one value. Flags take none.
type Opt = { name: string; src?: Argument };
function readOptions(args: Argument[], flags: Set<string>): Opt[] {
    const out: Opt[] = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a.type === "named") {
            const name = a.name || "";
            if (flags.has(name) && a.value) throw new Error(`${show(name).slice(0, 30)} takes no value in this entry.`);
            out.push(flags.has(name) ? { name } : { name, src: a });
            continue;
        }
        const t = a.value || "";
        if (!t.startsWith("-")) throw new Error(`The entry has an argument I can't read before the package ("${show(t || a.valueHint || "").slice(0, 30)}").`);
        const eq = t.indexOf("=");
        if (eq > 0) out.push({ name: t.slice(0, eq), src: { ...a, value: t.slice(eq + 1) } });
        else if (flags.has(t)) out.push({ name: t });
        else {
            const v = args[++i];
            if (!v || v.type !== "positional" || (v.value ?? "").startsWith("-")) throw new Error(`Couldn't read the value of ${show(t).slice(0, 30)}.`);
            out.push({ name: t, src: v });
        }
    }
    return out;
}
const unsupportedOpt = (name: string, program: string) => new Error(`The ${program} option ${show(name).slice(0, 30)} isn't supported yet.`);

// What an option's value is if nothing is typed: fixed text, or a template with a default for every
// variable. The preview checks it, so it can't look installable and then fail. undefined = it must be typed
function untyped(a: Argument): string | undefined {
    if (!a.value) return a.default || undefined;
    let typed = false;
    const text = a.value.replace(/\{([^{}]+)\}/g, (whole, k: string) => {
        if (!a.variables || !has(a.variables, k)) return whole;
        typed ||= !a.variables[k]!.default;
        return a.variables[k]!.default ?? "";
    });
    return typed ? undefined : text;
}

// npx: only -y/--yes (we add -y ourselves)
function npxOptions(args: Argument[]) {
    for (const o of readOptions(args, new Set(["-y", "--yes"]))) if (o.src) throw unsupportedOpt(o.name, "npx");
}

// uvx: --python <version>, and --from / --with when they name the listed package itself
const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");
// Anything looser (".", "..", "3.9.1.2") is looked up by uv as a folder or a program
const checkPython = (v: string) => {
    if (!/^3(?:\.\d{1,2}){0,2}$/.test(v)) throw new Error("The Python version must look like 3.12.");
};
function uvxOptions(ctx: Ctx, args: Argument[], p: Pkg): { rt: string[]; from?: string } {
    const rt: string[] = [];
    let from: string | undefined;
    for (const o of readOptions(args, new Set())) {
        if (!o.src) throw unsupportedOpt(o.name, "uvx");
        if (o.name === "--python") {
            const known = untyped(o.src);
            if (known !== undefined) checkPython(known);
            const { v } = resolve(ctx, o.src, o.src.value ? "" : askedKey(ctx, o.src, 0), false);
            if (v === "") continue;
            if (ctx.values && !ctx.holes?.has(v)) checkPython(v);
            rt.push(o.name, v);
            continue;
        }
        // Fixed text only: a typed value could only be the listed package again
        const m = /^([A-Za-z0-9._-]+)(\[[A-Za-z0-9._,-]+\])?(?:==(.+))?$/.exec(o.src.value ?? "");
        if (!["--from", "--with"].includes(o.name) || !m || pyName(m[1]!) !== pyName(p.identifier) || (m[3] && m[3] !== p.version)) throw unsupportedOpt(o.name, "uvx");
        // The pinned version is what runs
        const spec = `${p.identifier}${m[2] ?? ""}${p.version ? `==${p.version}` : ""}`;
        if (o.name === "--from") from = spec;
        else rt.push("--with", spec);
    }
    return { rt, from };
}

function loopback(host: string) {
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}
// `start`: the scheme and host as the template gives them with its variables filled. The host that is used
// must be exactly that, so a value can't turn a path into a host or the other way round
function checkUrl(url: string, start: string) {
    if (/[\s\p{Cc}\\]/u.test(url)) throw new Error("The remote URL has a space, control character or backslash in it.");
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        throw new Error("The remote URL isn't valid.");
    }
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u.hostname))) {
        throw new Error("The remote URL must be https (http only on this computer).");
    }
    // The parser leaves the default port out
    const host = start.replace(/^https?:\/\//i, "").toLowerCase().replace(u.protocol === "https:" ? /:443$/ : /:80$/, "");
    if (!host || u.host !== host || u.username || u.password) throw new Error("The remote URL needs a host and no user name or password.");
}

const D_DROP = new Set(["-i", "--interactive", "-t", "--tty", "--rm"]); // we add -i --rm ourselves; no terminal
const D_KEEP = new Set(["--init", "--read-only"]);
const D_VALUE = new Set(["--name", "--cap-drop", "--memory", "-m"]);
const D_ENV = new Set(["-e", "--env"]);
const D_WARN = new Set(["-v", "--volume", "--mount", "-p", "--publish", "--network"]);

// Docker options, from the templates only: so what is warned about can't change at install
function dockerOptions(ctx: Ctx, args: Argument[], declared: Set<string>) {
    const out: string[] = [];
    const env: [string, string][] = [];
    const warnings = new Set<string>();
    let secret = false;
    const addEnv = (name: string, value: string) => {
        envName(name);
        env.push([name, value]);
        ctx.pairs.push({ kind: "env", name, value });
        out.push("-e", name);
    };
    const opts = readOptions(args.filter((a) => !(a.type === "positional" && a.value === "run")), new Set([...D_DROP, ...D_KEEP]));
    for (const [n, o] of opts.entries()) {
        if (D_DROP.has(o.name)) continue;
        if (D_KEEP.has(o.name)) {
            if (!out.includes(o.name)) out.push(o.name);
            continue;
        }
        const src = o.src;
        if (!src || !(D_VALUE.has(o.name) || D_ENV.has(o.name) || D_WARN.has(o.name))) throw unsupportedOpt(o.name, "docker");
        if (D_WARN.has(o.name)) warnings.add(`Docker option ${o.name} can widen what the container reaches`);
        if (D_ENV.has(o.name)) {
            // -e NAME: the value is asked for (as a secret); nothing is passed on from the user's own environment
            if (src.value && !src.value.includes("=")) {
                // The entry's own variable of that name is the one used (it is added after these options)
                if (declared.has(src.value)) continue;
                const d = define(ctx, src.value, { isRequired: true, isSecret: true });
                if (d.v !== "") addEnv(src.value, d.v);
                continue;
            }
            if (!src.value) throw new Error("A docker -e in this entry has no name to set.");
        }
        if (linesOf(untyped(src) ?? "").some((v) => v.startsWith("-"))) throw new Error(`A value for ${o.name} starts with "-", which isn't allowed.`);
        const r = resolve(ctx, src, src.value ? "" : askedKey(ctx, src, n), D_ENV.has(o.name), !!src.isRepeated);
        for (const v of r.vs) {
            if (v.startsWith("-")) throw new Error(`A value for ${o.name} starts with "-", which isn't allowed.`);
            if (!D_ENV.has(o.name)) {
                secret ||= r.secret;
                out.push(o.name, v);
            } else if (ctx.holes?.has(v)) continue; // a value that is still to be typed: its name is not known yet
            else if (v.indexOf("=") > 0) addEnv(v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1));
            else throw new Error("A docker -e value must look like NAME=value.");
        }
    }
    return { args: out, env, warnings: [...warnings], secret };
}

type Built = { config: IntegrationConfig; warnings?: string[] };

function packageConfig(ctx: Ctx, p: Pkg): Built {
    const type = p.registryType;
    if (type !== "npm" && type !== "pypi" && type !== "oci") throw new Error(`Packages of type "${show(type).slice(0, 20)}" aren't supported yet.`);
    if (p.transport && p.transport.type !== "stdio") throw new Error(`Uses the "${show(p.transport.type).slice(0, 20)}" transport, which isn't supported yet.`);
    checkPackage(type, p.identifier, p.version);

    const rtArgs = p.runtimeArguments ?? [];
    const pa = (p.packageArguments ?? []).flatMap((a, i) => argTokens(ctx, a, rtArgs.length + i));
    const paT = pa.map((x) => x.t);
    let rt: string[] = [];
    let env: [string, string][] = [];
    let warnings: string[] = [];
    let from: string | undefined;
    let secretArgs = pa.some((x) => x.secret);
    if (type === "oci") {
        const d = dockerOptions(ctx, rtArgs, new Set((p.environmentVariables ?? []).map((e) => e.name)));
        ({ args: rt, env, warnings } = d);
        secretArgs ||= d.secret;
    } else if (type === "npm") npxOptions(rtArgs);
    else ({ rt, from } = uvxOptions(ctx, rtArgs, p));
    const own = pairsOf(ctx, p.environmentVariables, "env");
    const names = [...env, ...own].map((e) => e[0]);
    if (new Set(names).size !== names.length) throw new Error("An environment variable is set twice in this entry.");
    const out = (command: string, args: string[], w?: string[]): Built => ({
        config: { kind: "stdio", command, args, env: Object.fromEntries([...env, ...own]), ...(secretArgs ? { secretArgs } : {}) },
        ...(w?.length ? { warnings: w } : {}),
    });

    // Without a version npx would first run a program of that name from the working folder's node_modules
    if (type === "npm") return out("npx", ["-y", `${p.identifier}@${p.version || "latest"}`, ...paT]);
    if (type === "pypi") return out("uvx", from ? ["--from", from, ...rt, p.identifier, ...paT] : [...rt, p.version ? `${p.identifier}==${p.version}` : p.identifier, ...paT]);
    const last = p.identifier.split("/").pop() ?? "";
    const image = p.version && !/[:@]/.test(last) ? `${p.identifier}:${p.version}` : p.identifier;
    return out("docker", ["run", "-i", "--rm", ...rt, ...own.flatMap(([k]) => ["-e", k]), image, ...paT], warnings);
}

function remoteConfig(ctx: Ctx, r: Remote): Built {
    if (r.type !== "streamable-http" && r.type !== "sse") throw new Error(`Uses the "${show(r.type).slice(0, 20)}" transport, which isn't supported yet.`);
    const start = /^https?:\/\/[^/?#]+/i.exec(r.url)?.[0] ?? "";
    if (!start || start.includes("@")) throw new Error("The remote URL needs to be https, with a host and no user name or password.");
    for (const [, k] of start.matchAll(/\{([^{}]+)\}/g)) {
        const v = r.variables && has(r.variables, k!) ? r.variables[k!] : undefined;
        if (v && !v.isRequired && !(v.default ?? v.value)) throw new Error("A variable in the remote address's host must be required or have a default.");
    }
    // A host variable can't be left empty
    const parts = (c: Ctx) => [fill(c, start, r.variables, { required: true }), fill(c, r.url.slice(start.length), r.variables, {})] as const;
    const [host, rest] = parts(ctx);
    if (host.secret) throw new Error("A variable in the remote address's host can't be secret: the address is shown.");
    if (ctx.keys) {
        // No URL parser accepts <KEY> in a host, so a preview is checked with the defaults, or stand-ins
        const stand = (k: string, m: { default?: string; choices?: string[] }) => m.default ?? m.choices?.[0] ?? (start.includes(`:{${k}}`) ? "1" : "x");
        // In the form (mask) the check runs on harmless stand-ins for secrets and what is missing, never on <KEY>
        const values = ctx.values
            ? ctx.mask
                ? Object.fromEntries([...ctx.keys].map(([k, m]) => [k, !m.secret && ctx.values![k] ? ctx.values![k]! : stand(k, m)]))
                : ctx.values
            : Object.fromEntries([...ctx.keys].map(([k, m]) => [k, stand(k, m)]));
        const [h, t] = parts({ ...ctx, values, mask: false, holes: undefined });
        checkUrl(h.text + t.text, h.text);
    }
    const headers = Object.fromEntries(pairsOf(ctx, r.headers, "header"));
    return { config: { kind: r.type === "sse" ? "sse" : "http", url: host.text + rest.text, headers, ...(rest.secret ? { secretUrl: "path" } : {}) } };
}

function build(ctx: Ctx, s: Pick<RegistryServer, "packages" | "remotes">, choice: Choice): Built {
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
export function run(s: Pick<RegistryServer, "packages" | "remotes">, choice: Choice, values: Record<string, string> | null, mask = false) {
    const pass = (keys: Ctx["keys"], v: Ctx["values"]) => {
        const ctx: Ctx = { values: v, defs: new Map(), keys, asked: new Set(), pairs: [], ...(mask && v ? { mask, holes: new Set<string>() } : {}) };
        return { ctx, built: build(ctx, s, choice) };
    };
    const first = pass(undefined, null);
    const keys = new Map([...first.ctx.defs].map(([k, d]) => [k, merge(k, d)] as const));
    const { ctx, built } = pass(keys, values);
    // "$" and "{" can also come together from two pieces
    if (JSON.stringify(built.config).includes(EXPANDS)) throw expandsError();
    const inputs: CatalogInput[] = [...keys].map(([key, m]) => ({
        key,
        description: m.description || undefined,
        required: m.required,
        secret: m.secret,
        default: m.default,
        choices: m.choices?.length ? m.choices : undefined,
        ...(m.repeated ? { repeated: true } : {}),
    }));
    return { ...built, inputs, pairs: ctx.pairs };
}

export const buildConfig = (s: Pick<RegistryServer, "packages" | "remotes">, choice: Choice, values: Record<string, string>): IntegrationConfig => run(s, choice, values).config;

