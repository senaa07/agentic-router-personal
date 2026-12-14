import { createHash, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RunIntegration } from "../../adapters/index";
import {  } from "../memory/store";
import { ROOT } from "../../lib/paths";

// Writes a project's switched-on MCP servers to <project>/.cursor/mcp.json for the Cursor editor.
// Nothing secret goes in that file: stdio env values go to a mode-600 env file next to the app's data,
// header values are ${env:NAME} references, OAuth servers are just their URL (Cursor signs in itself).
// The file is edited by splicing: only our own entries change, every other byte stays as it was.

// `id` names the project's folder of env files and state (see projectKey); one project folder = one sync
export type CursorWorkspace = { id: string; path: string; cursorServers: string[] };
// `server` = the resolved name of the server a message is about; none = the whole file or folder
export type CursorProblem = { server?: string; text: string };
export type CursorResult = { written: string[]; problems: CursorProblem[]; envVars: { server: string; name: string }[] };
type Entry = Record<string, unknown>;
type State = { paths?: string[]; hashes: Record<string, string[]>; envKept: string[]; createdFile?: boolean; createdDir?: boolean; corrupt?: boolean };

const sha = (s: string, n = 64) => createHash("sha256").update(s).digest("hex").slice(0, n);
const serverOf = (file: string) => file.replace(/\.(env|sh)$/, "");
const hashOf = (e: unknown) => sha(JSON.stringify(e));
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const noEntry = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const tmpName = (base: string) => `.${base}.agenticrouter-${randomUUID()}.tmp`;
export const projectKey = (realPath: string) => sha(realPath, 16);

// A value that survives a dotenv parser: single quotes keep everything literal; otherwise double quotes
// (unless there's a "\n" sequence they'd expand) or backticks. null = can't be written safely.
export function dotenvValue(v: string): string | null {
    if (/[\r\n\0]/.test(v)) return null;
    if (!v.includes("'")) return `'${v}'`;
    if (!v.includes('"') && !/\\[nr]/.test(v)) return `"${v}"`;
    if (!v.includes("`")) return `\`${v}\``;
    return null;
}

// An address that can be written to the file as it is: https (or http on this computer), no user info, query or
// fragment, and every path segment one of a few plain words or v1, v2, ... Anything else might hold a key.
export function plainlySafeUrl(url: string): boolean {
    try {
        const u = new URL(url);
        const here = u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
        if ((u.protocol !== "https:" && !here) || u.username || u.password || url.includes("?") || url.includes("#")) return false;
        const parts = u.pathname.split("/").slice(1);
        return parts.every((p, i) => (p === "" && i === parts.length - 1) || ["mcp", "sse", "api", "http", "stream"].includes(p) || /^v\d+$/.test(p));
    } catch {
        return false;
    }
}

const varPart = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const shQuote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
// A file we write for an entry; `field` says which entry field points to it
type PlannedFile = { name: string; text: string; field: "envFile" | "command" };
type Planned = { entry: Entry; files: PlannedFile[] };

// What would be written for each server, and why the others aren't. Names and variable names only, never
// values. One bad server never stops the others. Every stdio server runs through a launcher script in the app's
// private folder (the file never holds a command's arguments); an address that isn't plainly safe is a ${env:NAME} reference.
function plan(servers: RunIntegration[], oauth: Set<string>, problems: CursorProblem[], envVars: CursorResult["envVars"], pathOf: (file: string) => string) {
    const out = new Map<string, Planned>();
    const ref = (server: string, what: string) => {
        const n = `AGENTICROUTER_${varPart(server)}_${varPart(what)}_${sha(`${server}\0${what}`, 6).toUpperCase()}`;
        envVars.push({ server, name: n });
        return n;
    };
    for (const s of [...servers].sort((a, b) => a.name.localeCompare(b.name))) {
        const c = s.config;
        if (c.kind === "plugin") continue;
        const skip = (why: string) => void problems.push({ server: s.name, text: `Not written to Cursor, ${why}.` });
        try {
            const env = c.kind === "stdio" ? c.env ?? {} : {};
            const headers = c.kind === "stdio" ? {} : c.headers ?? {};
            const launch = c.kind === "stdio" ? [c.command, ...(c.args ?? [])] : [];
            const all = c.kind === "stdio" ? Object.values(env) : [c.url, ...Object.values(headers)];
            if (all.some((x) => x.includes("${"))) skip("it contains \"${\", which Cursor would read as a variable");
            else if (launch.some((x) => x.includes("\0"))) skip("an argument holds a NUL character");
            else if (c.kind === "stdio" && process.platform === "win32") skip("a launcher script isn't supported on Windows");
            else if (c.kind === "stdio") {
                const lines: string[] = [];
                const bad = Object.entries(env).find(([k, v]) => {
                    const q = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? dotenvValue(v) : null;
                    if (q !== null) lines.push(`${k}=${q}`);
                    return q === null;
                });
                if (bad) skip(`the value of ${bad[0].slice(0, 60)} can't be put in an env file safely`);
                else {
                    const files: PlannedFile[] = [];
                    const entry: Entry = { command: pathOf(`${s.name}.sh`) };
                    files.push({ name: `${s.name}.sh`, text: `#!/bin/sh\nexec ${launch.map(shQuote).join(" ")}\n`, field: "command" });
                    if (lines.length) {
                        entry.envFile = pathOf(`${s.name}.env`);
                        files.push({ name: `${s.name}.env`, text: lines.join("\n") + "\n", field: "envFile" });
                    }
                    out.set(s.name, { entry, files });
                }
            } else {
                const url = c.secretUrl ? `\${env:${ref(s.name, "URL")}}` : c.url;
                if (oauth.has(s.name)) {
                    out.set(s.name, { entry: { url }, files: [] });
                    if (Object.keys(headers).length) problems.push({ server: s.name, text: "Its other headers weren't written to Cursor, which signs in by itself." });
                } else {
                    const refs = Object.fromEntries(Object.keys(headers).sort().map((h) => [h, `\${env:${ref(s.name, h)}}`]));
                    out.set(s.name, { entry: { url, ...(Object.keys(refs).length ? { headers: refs } : {}) }, files: [] });
                }
            }
        } catch (e) {
            console.error(`Cursor entry for a server couldn't be built: ${(e as Error).name}`);
            skip("its saved settings couldn't be read");
        }
    }
    return out;
}

// ---- A small scanner over text that is already known to be valid JSON ----

type Member = { key: string; ks: number; vs: number; ve: number }; // key start, value start, value end
const skipWs = (t: string, i: number) => {
    while (i < t.length && " \t\r\n".includes(t[i]!)) i++;
    return i;
};
const stringEnd = (t: string, i: number) => {
    for (i++; t[i] !== '"'; i += t[i] === "\\" ? 2 : 1);
    return i + 1;
};
function valueEnd(t: string, i: number): number {
    if (t[i] === '"') return stringEnd(t, i);
    if (t[i] !== "{" && t[i] !== "[") {
        while (i < t.length && !",}] \t\r\n".includes(t[i]!)) i++;
        return i;
    }
    for (let depth = 0; i < t.length; i++) {
        const c = t[i]!;
        if (c === '"') i = stringEnd(t, i) - 1;
        else if (c === "{" || c === "[") depth++;
        else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
    }
    return i;
}
// The members of the object that opens at `open`, and where it closes
function members(t: string, open: number): { ms: Member[]; close: number } {
    const ms: Member[] = [];
    let i = skipWs(t, open + 1);
    while (t[i] !== "}") {
        const ks = i;
        const key = JSON.parse(t.slice(ks, valueEnd(t, ks))) as string;
        const vs = skipWs(t, skipWs(t, valueEnd(t, ks)) + 1);
        const ve = valueEnd(t, vs);
        ms.push({ key, ks, vs, ve });
        i = skipWs(t, ve);
        if (t[i] === ",") i = skipWs(t, i + 1);
    }
    return { ms, close: i };
}
// The whitespace in front of `pos` on its own line, or null if something else is on that line
const lineIndent = (t: string, pos: number) => {
    const s = t.slice(t.lastIndexOf("\n", pos - 1) + 1, pos);
    return /^[ \t]*$/.test(s) ? s : null;
};

type Style = { eol: string; indent: string | null; step: string }; // indent null = compact
const render = (entry: unknown, st: Style) => (st.indent === null ? JSON.stringify(entry) : JSON.stringify(entry, null, st.step).split("\n").join(st.eol + st.indent));
// An object holding these entries; `keyIndent` is where the key that holds it starts
function fresh(items: [string, Entry][], st: Style, keyIndent: string) {
    const inner = st.indent === null ? null : keyIndent + st.step;
    const s = { ...st, indent: inner };
    const rows = items.map(([n, e]) => `${JSON.stringify(n)}:${inner === null ? "" : " "}${render(e, s)}`);
    return inner === null ? `{${rows.join(",")}}` : `{${st.eol}${rows.map((r) => inner + r).join(`,${st.eol}`)}${st.eol}${keyIndent}}`;
}

type Edit = { s: number; e: number; text: string };
type Spliced = { text: string; changed: boolean; written: string[]; hashes: Record<string, string>; keepEnv: string[]; empty: boolean };
const INVALID = ".cursor/mcp.json isn't a valid JSON object (comments aren't allowed), so it was left as it is.";

// Our entries inserted, replaced or cut in the file's text; everything else is copied as it is.
// null = the file can't be edited safely (the reason is in `problems`).
async function splice(text: string | null, ws: CursorWorkspace, want: Map<string, Planned>, state: State, problems: CursorProblem[], dir: string): Promise<Spliced | null> {
    const refuse = (why: string) => (problems.push({ text: why }), null);
    const eol = text?.includes("\r\n") ? "\r\n" : "\n";
    const t = text ?? "";
    let old: Record<string, unknown> = {};
    let rootMs: Member[] = [];
    let open = 0;
    let close = 0;
    if (text !== null) {
        let v: unknown;
        try {
            v = JSON.parse(text);
        } catch {}
        if (!isObject(v)) return refuse(INVALID);
        old = v;
        open = skipWs(t, 0);
        ({ ms: rootMs, close } = members(t, open));
    }
    const found = rootMs.filter((m) => m.key === "mcpServers");
    if (found.length > 1) return refuse('.cursor/mcp.json has two "mcpServers" keys, so it was left as it is.');
    const mcp = found[0];
    if (mcp && t[mcp.vs] !== "{") return refuse('"mcpServers" in .cursor/mcp.json isn\'t an object, so the file was left as it is.');
    const { ms: sm, close: sClose } = mcp ? members(t, mcp.vs) : { ms: [] as Member[], close: -1 };
    const names = new Set([...ws.cursorServers.filter((n) => Object.hasOwn(state.hashes, n)), ...state.envKept.map(serverOf), ...want.keys()]);
    for (const n of names) if (sm.filter((m) => m.key === n).length > 1) return refuse(`.cursor/mcp.json has two entries named ${n}, so it was left as it is.`);

    const keyIndent = mcp ? lineIndent(t, mcp.ks) : null;
    const memberIndent = sm[0] ? lineIndent(t, sm[0].ks) : null;
    const pretty = mcp ? (sm[0] ? memberIndent !== null : keyIndent !== null) : rootMs[0] ? lineIndent(t, rootMs[0].ks) !== null : true;
    const step = memberIndent !== null && keyIndent !== null && memberIndent.length > keyIndent.length && memberIndent.startsWith(keyIndent) ? memberIndent.slice(keyIndent.length) : keyIndent || "  ";

    const edits: Edit[] = [];
    const written: string[] = [];
    const hashes: Record<string, string> = {};
    const keepEnv: string[] = [];
    const adds: [string, Entry][] = [];
    const gone = new Set<Member>();
    for (const n of names) {
        const m = sm.find((x) => x.key === n);
        const cur: unknown = m ? JSON.parse(t.slice(m.vs, m.ve)) : undefined;
        const was = ws.cursorServers.includes(n) && Object.hasOwn(state.hashes, n);
        const next = want.get(n);
        const kept = state.envKept.some((f) => serverOf(f) === n); // the user changed it earlier
        const owned = !!m && (await isOurs(n, cur, was ? state.hashes[n]! : kept ? [] : null, dir, next?.entry.envFile !== undefined));
        if (m && !owned && (was || kept)) {
            if (was) problems.push({ server: n, text: "You changed its entry in .cursor/mcp.json, so the app no longer manages it." });
            for (const f of next?.files ?? []) if (isObject(cur) && cur[f.field] === next!.entry[f.field]) keepEnv.push(f.name); // files it still points to stay up to date
        } else if (next && (!m || owned)) {
            written.push(n);
            hashes[n] = hashOf(next.entry);
            if (!m) adds.push([n, next.entry]);
            else if (hashOf(cur) !== hashes[n]) edits.push({ s: m.vs, e: m.ve, text: render(next.entry, { eol, indent: lineIndent(t, m.ks), step }) });
        } else if (next && m) problems.push({ server: n, text: ".cursor/mcp.json already has an entry with this name that the app didn't write. It was left as it is." });
        else if (owned) gone.add(m);
    }
    return finish(text, t, old, { eol, pretty, step, keyIndent, memberIndent }, { sm, sClose, mcp, rootMs, open, close }, { edits, written, hashes, keepEnv, adds, gone }, problems);
}

type Layout = { eol: string; pretty: boolean; step: string; keyIndent: string | null; memberIndent: string | null };
type Where = { sm: Member[]; sClose: number; mcp: Member | undefined; rootMs: Member[]; open: number; close: number };
type Plan = { edits: Edit[]; written: string[]; hashes: Record<string, string>; keepEnv: string[]; adds: [string, Entry][]; gone: Set<Member> };

// Turns what was decided into edits, applies them, and checks the result is what was meant
function finish(text: string | null, t: string, old: Record<string, unknown>, l: Layout, w: Where, p: Plan, problems: CursorProblem[]): Spliced | null {
    const { eol, step } = l;
    const { sm, sClose, mcp } = w;
    const edits = [...p.edits];
    const st = (indent: string | null): Style => ({ eol, indent, step });
    const keep = sm.filter((m) => !p.gone.has(m));
    if (mcp && !keep.length && (p.gone.size || p.adds.length)) {
        edits.push(p.adds.length ? { s: mcp.vs, e: sClose + 1, text: fresh(p.adds, st(l.pretty ? "" : null), l.keyIndent ?? "") } : { s: mcp.vs + 1, e: sClose, text: "" });
    } else if (mcp) {
        for (let i = 0; i < sm.length; i++) {
            if (!p.gone.has(sm[i]!)) continue;
            if (sm.slice(i + 1).some((m) => !p.gone.has(m))) edits.push({ s: sm[i]!.ks, e: sm[i + 1]!.ks, text: "" });
            else {
                edits.push({ s: sm[i - 1]!.ve, e: sm.at(-1)!.ve, text: "" }); // the run at the end goes with the comma before it
                break;
            }
        }
        const mi = l.memberIndent;
        const rows = p.adds.map(([n, e]) => `,${mi !== null ? eol + mi : ""}${JSON.stringify(n)}:${mi !== null ? " " : ""}${render(e, st(mi))}`);
        if (rows.length) edits.push({ s: sm.at(-1)!.ve, e: sm.at(-1)!.ve, text: rows.join("") });
    } else if (p.adds.length) {
        if (text === null) edits.push({ s: 0, e: 0, text: `{${eol}  "mcpServers": ${fresh(p.adds, st(""), "  ")}${eol}}${eol}` });
        else if (!w.rootMs.length) edits.push({ s: w.open, e: w.close + 1, text: `{${eol}  "mcpServers": ${fresh(p.adds, st(""), "  ")}${eol}}` });
        else {
            const ri = lineIndent(t, w.rootMs[0]!.ks);
            const last = w.rootMs.at(-1)!;
            edits.push({ s: last.ve, e: last.ve, text: `,${ri !== null ? eol + ri : ""}"mcpServers":${ri !== null ? " " : ""}${fresh(p.adds, { eol, indent: ri === null ? null : "", step: ri || "  " }, ri ?? "")}` });
        }
    }
    let out = t;
    for (const e of edits.sort((a, b) => b.s - a.s || b.e - a.e)) out = out.slice(0, e.s) + e.text + out.slice(e.e);
    const result = { text: out, changed: edits.length > 0, written: p.written, hashes: p.hashes, keepEnv: p.keepEnv, empty: false };
    if (!edits.length) return { ...result, empty: isObject(old.mcpServers) && !Object.keys(old.mcpServers).length && Object.keys(old).every((k) => k === "mcpServers") };
    // The result must parse and hold exactly what was meant; anything else is a bug here, never written
    const touched = new Set([...p.written, ...[...p.gone].map((m) => m.key)]);
    const rest = (o: unknown) => {
        const { mcpServers, ...root } = (isObject(o) ? o : {}) as Record<string, unknown>;
        const servers = Object.fromEntries(Object.entries(isObject(mcpServers) ? mcpServers : {}).filter(([k]) => !touched.has(k)));
        return JSON.stringify([root, servers]);
    };
    let now: unknown;
    try {
        now = JSON.parse(out);
    } catch {}
    const servers = isObject(now) && isObject(now.mcpServers) ? now.mcpServers : null;
    const sound = servers && rest(now) === rest(old) && p.written.every((n) => hashOf(servers[n]) === p.hashes[n]) && [...p.gone].every((m) => !Object.hasOwn(servers, m.key));
    if (!sound) return (problems.push({ text: ".cursor/mcp.json couldn't be updated safely, so it was left as it is." }), null);
    return { ...result, empty: !Object.keys(servers).length && Object.keys(now as object).every((k) => k === "mcpServers") };
}

// ---- Files ----

async function atomicWrite(path: string, data: string, mode: number, stillSame?: () => Promise<boolean>): Promise<boolean> {
    const tmp = join(dirname(path), tmpName(basename(path)));
    try {
        await writeFile(tmp, data, { mode });
        await chmod(tmp, mode);
        if (stillSame && !(await stillSame())) return (await rm(tmp, { force: true }), false);
        await rename(tmp, path);
        return true;
    } catch (e) {
        await rm(tmp, { force: true });
        throw e;
    }
}

const readBytes = (path: string) => readFile(path).catch((e) => (noEntry(e) ? null : Promise.reject(e)));
const kindOf = (path: string) =>
    lstat(path).then(
        (s) => (s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file"),
        (e) => (noEntry(e) ? "none" : Promise.reject(e)),
    );

async function stateOf(dir: string, problems: CursorProblem[]): Promise<State> {
    const raw = await readBytes(join(dir, "state.json"));
    if (!raw) return { hashes: {}, envKept: [] };
    try {
        const s = JSON.parse(raw.toString("utf8"));
        const hashes = Object.fromEntries(Object.entries(isObject(s.hashes) ? s.hashes : {}).map(([k, v]) => [k, ([] as unknown[]).concat(v).filter((x): x is string => typeof x === "string")]));
        return { hashes, envKept: Array.isArray(s.envKept) ? s.envKept.filter((x: unknown) => typeof x === "string") : [], createdFile: !!s.createdFile, createdDir: !!s.createdDir, paths: Array.isArray(s.paths) ? s.paths.filter((x: unknown) => typeof x === "string") : [] };
    } catch {
        problems.push({ text: "The app's record of what it wrote to Cursor was unreadable, so earlier entries in .cursor/mcp.json are no longer recognised as the app's." });
        return { hashes: {}, envKept: [], corrupt: true };
    }
}

// The env files and the state, each written to a temp file and renamed; files not listed are removed only if `prune`
async function saveDir(dir: string, files: Record<string, string>, prune: boolean) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    for (const [name, data] of Object.entries(files)) await atomicWrite(join(dir, name), data, name.endsWith(".sh") ? 0o700 : 0o600);
    if (prune) for (const f of await readdir(dir)) if (!(f in files)) await rm(join(dir, f), { force: true, recursive: true });
}

// Is this entry the app's? With a record for this project (`record`), only if it is exactly what the app wrote. Without one:
// our launcher form with no other field (nobody else writes that), or what another project's record says the app wrote if
// that project is gone from its path, so it was moved here. A path that still exists means a copy, or the user's own entry.
async function isOurs(name: string, entry: unknown, record: string[] | null, dir: string, wantsEnv = false): Promise<boolean> {
    const hash = hashOf(entry);
    if (record) return record.includes(hash);
    const root = dirname(dir);
    if (isObject(entry) && typeof entry.command === "string") {
        const at = join(root, basename(dirname(entry.command)), name);
        const { command, envFile, ...more } = entry;
        return command === `${at}.sh` && (wantsEnv ? envFile === `${at}.env` : envFile === undefined || envFile === `${at}.env`) && !Object.keys(more).length;
    }
    for (const d of await readdir(root, { withFileTypes: true }).catch((e) => (noEntry(e) ? [] : Promise.reject(e)))) {
        if (!d.isDirectory() || d.name === basename(dir)) continue;
        const { hashes, paths = [] } = await stateOf(join(root, d.name), []);
        if (!Object.hasOwn(hashes, name) || !hashes[name]!.includes(hash)) continue;
        // Another project's folder may be on a slow or stuck disk: a late answer counts as "not gone"
        const gone = await Promise.all(paths.map((p) => Promise.race([stat(p).then(() => false, noEntry), new Promise<boolean>((res) => setTimeout(() => res(false), 2_000).unref())])));
        if (gone.length && gone.every(Boolean)) return true;
    }
    return false;
}

// Folders of env files that belong to no project any more. A project whose folder can't be found for now
// (unmounted, behind a link) keeps its folder: each one records the project paths it was made for.
export async function removeStrayCursorDirs(keep: Set<string>, knownPaths: Set<string>, root = ROOT) {
    for (const d of await readdir(join(root, "cursor")).catch(() => [])) {
        if (keep.has(d)) continue;
        const raw = await readBytes(join(root, "cursor", d, "state.json")).catch(() => null);
        let paths: unknown;
        try {
            paths = raw && JSON.parse(raw.toString("utf8")).paths;
        } catch {}
        if (Array.isArray(paths) && paths.some((x) => knownPaths.has(x))) continue;
        await rm(join(root, "cursor", d), { recursive: true, force: true });
    }
}

// A file moved aside goes back, never over a newer mcp.json; if that can't be done it is kept and reported
async function putBack(aside: string, file: string, problems: CursorProblem[]) {
    try {
        await link(aside, file);
    } catch (e) {
        if ((await kindOf(aside)) === "none") return; // a later sync has dealt with it
        const text = `A copy of an earlier .cursor/mcp.json was kept as ${aside}; check it and delete it.`;
        problems.push({ text });
        return console.error(`${text} (${(e as NodeJS.ErrnoException).code})`); // after a timeout nobody reads `problems` any more
    }
    await rm(aside, { force: true });
}

type Paths = { dir: string; cursorDir: string; file: string; hadDir: boolean; paths: string[]; cancel: { aborted: boolean } };

async function apply(ws: CursorWorkspace, want: Map<string, Planned>, state: State, p: Paths, problems: CursorProblem[], envVars: CursorResult["envVars"]): Promise<CursorResult> {
    const same = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b));
    // A call that timed out must not write when its slow disk call finally returns
    const live = () => {
        if (p.cancel.aborted) throw new Error("timed out");
    };
    const unchanged = (why: (string | CursorProblem)[]): CursorResult => ({ written: ws.cursorServers, problems: [...problems, ...why.map((w) => (typeof w === "string" ? { text: w } : w))], envVars });
    for (let tries = 0; tries < 5; tries++) {
        const bytes = await readBytes(p.file);
        let text: string | null = null;
        try {
            if (bytes) text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
            return unchanged([".cursor/mcp.json isn't valid UTF-8 text, so it was left as it is."]);
        }
        const found: CursorProblem[] = [];
        const m = await splice(text, ws, want, state, found, p.dir);
        if (!m) return unchanged(found);
        const mode = bytes ? (await stat(p.file)).mode & 0o777 : 0o644;
        if (m.changed && bytes && !(mode & 0o200)) return unchanged([...found, ".cursor/mcp.json is read-only, so it was left as it is."]);
        const files = [...m.written.flatMap((n) => want.get(n)!.files), ...m.keepEnv.flatMap((f) => want.get(serverOf(f))?.files.filter((x) => x.name === f) ?? [])];
        const envFiles = Object.fromEntries(files.map((f) => [f.name, f.text]));
        const tracked = m.written.length > 0 || m.keepEnv.length > 0;
        let createdFile = !!state.createdFile || (m.changed && text === null);
        let createdDir = !!state.createdDir || (m.changed && text === null && !p.hadDir);
        // Env files and state first, with the old and the new hash both accepted: a failed or interrupted write loses nothing
        const both = { ...state.hashes, ...Object.fromEntries(m.written.map((n) => [n, [...new Set([...(state.hashes[n] ?? []), m.hashes[n]!])]])) };
        live();
        if (tracked || Object.keys(state.hashes).length || state.envKept.length) {
            await saveDir(p.dir, { ...envFiles, "state.json": JSON.stringify({ paths: p.paths, hashes: both, envKept: m.keepEnv, createdFile, createdDir }) }, false);
        }
        live();
        if (m.changed) {
            if (m.empty && createdFile && text !== null) {
                if (!same(bytes, await readBytes(p.file))) continue;
                live();
                // Moved aside first, so a late step can never delete a newer file; what was moved is checked, then removed
                const aside = join(p.cursorDir, `.mcp.json.agenticrouter-gone-${randomUUID()}.tmp`);
                await rename(p.file, aside);
                // A newer file, one that can't be read, or this call ran out of time while the rename was stuck: it goes back
                if (!same(bytes, await readBytes(aside).catch(() => null)) || p.cancel.aborted) {
                    await putBack(aside, p.file, problems);
                    live();
                    continue;
                }
                await rm(aside, { force: true });
                createdFile = false;
                if (createdDir && !(await readdir(p.cursorDir)).length) (await rmdir(p.cursorDir), (createdDir = false));
            } else {
                if (text === null) await mkdir(p.cursorDir, { recursive: true });
                const guard = async () => (live(), true) && same(bytes, await readBytes(p.file)) && (await kindOf(p.file)) !== "link";
                if (!(await atomicWrite(p.file, m.text, mode, guard))) continue; // changed meanwhile: merge again
            }
        }
        live();
        if (tracked) {
            const hashes = Object.fromEntries(m.written.map((n) => [n, [m.hashes[n]!]]));
            await saveDir(p.dir, { ...envFiles, "state.json": JSON.stringify({ paths: p.paths, hashes, envKept: m.keepEnv, createdFile, createdDir }) }, true);
        } else await rm(p.dir, { recursive: true, force: true });
        return { written: m.written, problems: [...problems, ...found], envVars };
    }
    return unchanged([".cursor/mcp.json kept changing while it was being updated. Try again."]);
}

// Leftovers of an interrupted write. A file moved aside for removal is deleted only if it is ours (nothing but our entries);
// anything else is put back if mcp.json is gone, or kept and reported.
async function sweep(cursorDir: string, file: string, state: State, problems: CursorProblem[]) {
    const ours = new Set(Object.values(state.hashes).flat());
    for (const f of await readdir(cursorDir)) {
        if (!/^\.mcp\.json\.agenticrouter-.*\.tmp$/.test(f)) continue;
        const path = join(cursorDir, f);
        if (!f.includes("-gone-")) {
            await rm(path, { force: true });
            continue;
        }
        let v: unknown;
        try {
            v = JSON.parse((await readFile(path, "utf8")) || "null");
        } catch {}
        const entries = isObject(v) && isObject(v.mcpServers) ? Object.values(v.mcpServers) : null;
        if (isObject(v) && entries && Object.keys(v).length === 1 && entries.every((e) => ours.has(hashOf(e)))) await rm(path, { force: true });
        else await putBack(path, file, problems);
    }
}

// Brings <project>/.cursor/mcp.json in line with these servers (the ones switched on in the project, without
// sign-in tokens). Only entries the app wrote are touched. `written` = the entries the app now manages.
type SyncOptions = { root?: string; extra?: CursorProblem[]; drop?: boolean; paths?: string[]; timeoutMs?: number };
async function syncNow(ws: CursorWorkspace, servers: RunIntegration[], oauth: Set<string>, opts: SyncOptions, cancel: { aborted: boolean }): Promise<CursorResult> {
    const dir = join(opts.root ?? ROOT, "cursor", ws.id);
    const problems = [...(opts.extra ?? [])];
    const envVars: CursorResult["envVars"] = [];
    const want = opts.drop ? new Map<string, Planned>() : plan(servers, oauth, problems, envVars, (f) => join(dir, f));
    const untouched = (why: string): CursorResult => ({ written: ws.cursorServers, problems: [...problems, { text: why }], envVars });
    const cursorDir = join(ws.path, ".cursor");
    const file = join(cursorDir, "mcp.json");
    let result: CursorResult;
    try {
        const state = await stateOf(dir, problems);
        if (!(await stat(ws.path).then((s) => s.isDirectory(), () => false))) result = untouched("The project folder no longer exists, so Cursor's file wasn't changed.");
        else {
            const [dk, fk] = [await kindOf(cursorDir), await kindOf(file)];
            if (dk === "link" || fk === "link") result = untouched(".cursor or .cursor/mcp.json is a symbolic link, so it wasn't touched.");
            else if (dk === "file" || fk === "dir") result = untouched(".cursor/mcp.json can't be used (a file where a folder should be, or the reverse).");
            else {
                if (dk === "dir") await sweep(cursorDir, file, state, problems);
                result = await apply(ws, want, state, { dir, cursorDir, file, hadDir: dk === "dir", paths: opts.paths ?? [ws.path], cancel }, problems, envVars);
            }
        }
    } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? (e as Error).name;
        console.error(`Cursor file sync failed: ${code}`);
        result = untouched(`Cursor's file couldn't be updated (${code}).`);
    }
    if (opts.drop && !cancel.aborted) for (const n of result.written) result.problems.push({ server: n, text: "Its entry in .cursor/mcp.json couldn't be removed." });
    return result;
}

// With a time limit: a stuck disk must not hold the queue. After the limit nothing more is written by this call.
export async function syncCursor(ws: CursorWorkspace, servers: RunIntegration[], oauth: Set<string>, opts: SyncOptions = {}): Promise<CursorResult> {
    const cancel = { aborted: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<CursorResult>((res) => {
        timer = setTimeout(() => {
            cancel.aborted = true;
            res({ written: ws.cursorServers, problems: [...(opts.extra ?? []), { text: "Cursor's file didn't answer in time (a slow or stuck disk), so nothing was changed." }], envVars: [] });
        }, opts.timeoutMs ?? 15_000);
    });
    try {
        return await Promise.race([syncNow(ws, servers, oauth, opts, cancel), late]);
    } finally {
        clearTimeout(timer);
        // The app's own folder goes even after a timeout (it is not on the project's disk)
        if (opts.drop) await rm(join(opts.root ?? ROOT, "cursor", ws.id), { recursive: true, force: true }).catch((e) => console.error(`Cursor env files couldn't be removed: ${(e as NodeJS.ErrnoException).code}`));
    }
}
