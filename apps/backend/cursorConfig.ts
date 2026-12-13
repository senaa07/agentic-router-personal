import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunIntegration } from "./adapters";
import { ROOT } from "./store";

// Writes a project's switched-on MCP servers to <project>/.cursor/mcp.json for the Cursor editor.
// Nothing secret goes in that file: stdio env values go to a mode-600 env file next to the app's data,
// header values are ${env:NAME} references, OAuth servers are just their URL (Cursor signs in itself).

export type CursorWorkspace = { id: string; path: string; cursorServers: string[] };
export type CursorResult = { written: string[]; problems: string[]; envVars: string[] };
type Entry = Record<string, unknown>;
type State = { hashes: Record<string, string>; createdFile?: boolean; createdDir?: boolean };

const hashOf = (e: unknown) => createHash("sha256").update(JSON.stringify(e)).digest("hex");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const noEntry = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";
const tmpName = (base: string) => `.${base}.agenticrouter-${randomUUID()}.tmp`;

// A value that survives a dotenv parser: single quotes keep everything literal; otherwise double quotes
// (unless there's a "\n" sequence they'd expand) or backticks. null = can't be written safely.
export function dotenvValue(v: string): string | null {
    if (/[\r\n\0]/.test(v)) return null;
    if (!v.includes("'")) return `'${v}'`;
    if (!v.includes('"') && !/\\[nr]/.test(v)) return `"${v}"`;
    if (!v.includes("`")) return `\`${v}\``;
    return null;
}

const varPart = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");

type Planned = { entry: Entry; env?: string }; // env: the env file's text

// What would be written for each server, and why the others aren't. Names and variable names only, never values.
function plan(servers: RunIntegration[], oauth: Set<string>, problems: string[], envVars: string[], envFile: (name: string) => string) {
    const out = new Map<string, Planned>();
    const taken = new Set<string>();
    for (const s of [...servers].sort((a, b) => a.name.localeCompare(b.name))) {
        const c = s.config;
        if (c.kind === "plugin") continue;
        const skip = (why: string) => void problems.push(`${s.name}: not written to Cursor, ${why}.`);
        const all = c.kind === "stdio" ? [c.command, ...c.args, ...Object.values(c.env)] : [c.url, ...Object.values(c.headers ?? {})];
        if (all.some((x) => x.includes("${"))) skip("it contains \"${\", which Cursor would read as a variable");
        else if (c.kind === "stdio" && c.secretArgs) skip("its arguments hold a secret, and the file would show it");
        else if (c.kind !== "stdio" && c.secretUrl) skip("its address holds a secret, and the file would show it");
        else if (c.kind === "stdio") {
            const lines: string[] = [];
            const bad = Object.entries(c.env ?? {}).find(([k, v]) => {
                const q = /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? dotenvValue(v) : null;
                if (q !== null) lines.push(`${k}=${q}`);
                return q === null;
            });
            if (bad) skip(`the value of ${bad[0].slice(0, 60)} can't be put in an env file safely`);
            else out.set(s.name, { entry: { command: c.command, args: c.args, ...(lines.length ? { envFile: envFile(s.name) } : {}) }, env: lines.length ? lines.join("\n") + "\n" : undefined });
        } else if (oauth.has(s.name)) out.set(s.name, { entry: { url: c.url } });
        else {
            const headers: Record<string, string> = {};
            const names: string[] = [];
            for (const h of Object.keys(c.headers ?? {}).sort()) {
                let n = `AGENTICROUTER_${varPart(s.name)}_${varPart(h)}`;
                for (let i = 2; taken.has(n); i++) n = `AGENTICROUTER_${varPart(s.name)}_${varPart(h)}_${i}`;
                taken.add(n);
                names.push(n);
                headers[h] = `\${env:${n}}`;
            }
            envVars.push(...names);
            out.set(s.name, { entry: { url: c.url, ...(names.length ? { headers } : {}) } });
        }
    }
    return out;
}

async function atomicWrite(path: string, data: string, mode: number) {
    const tmp = join(dirname(path), tmpName(path.slice(dirname(path).length + 1)));
    try {
        await writeFile(tmp, data, { mode });
        await chmod(tmp, mode);
        await rename(tmp, path);
    } catch (e) {
        await rm(tmp, { force: true });
        throw e;
    }
}

async function readOrNull(path: string): Promise<string | null> {
    try {
        return await readFile(path, "utf8");
    } catch (e) {
        if (noEntry(e)) return null;
        throw e;
    }
}

const kindOf = async (path: string) => {
    try {
        const s = await lstat(path);
        return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file";
    } catch (e) {
        if (noEntry(e)) return "none";
        throw e;
    }
};

// Our entries out of the parsed file, replaced or removed; the user's are left as they are.
// null = the file isn't something we can edit.
function merge(text: string | null, ws: CursorWorkspace, want: Map<string, Planned>, state: State, problems: string[]) {
    let root: Record<string, unknown> = {};
    if (text !== null) {
        try {
            const v: unknown = JSON.parse(text);
            if (!isObject(v)) throw new Error();
            root = v;
        } catch {
            return null;
        }
    }
    if (root.mcpServers !== undefined && !isObject(root.mcpServers)) return null;
    const servers = (root.mcpServers ?? {}) as Record<string, unknown>;
    const hashes: Record<string, string> = {};
    const written: string[] = [];
    let changed = false;
    const names = new Set([...ws.cursorServers.filter((n) => Object.hasOwn(state.hashes, n)), ...want.keys()]);
    for (const name of names) {
        const there = Object.hasOwn(servers, name);
        const was = ws.cursorServers.includes(name) && Object.hasOwn(state.hashes, name);
        const owned = there && was && hashOf(servers[name]) === state.hashes[name];
        if (there && was && !owned) problems.push(`${name}: you changed its entry in .cursor/mcp.json, so the app no longer manages it.`);
        const next = want.get(name);
        if (next && (!there || owned)) {
            if (!there || hashOf(servers[name]) !== hashOf(next.entry)) changed = true;
            servers[name] = next.entry;
            hashes[name] = hashOf(next.entry);
            written.push(name);
        } else if (next && there && !was) problems.push(`${name}: .cursor/mcp.json already has an entry with this name that the app didn't write. It was left as it is.`);
        else if (owned) {
            delete servers[name];
            changed = true;
        }
    }
    if (text === null && !written.length) return { text: null, changed: false, written, hashes, empty: false };
    if (root.mcpServers !== undefined || written.length || Object.keys(servers).length) root.mcpServers = servers;
    const empty = !Object.keys(servers).length && Object.keys(root).every((k) => k === "mcpServers");
    const indent = text?.match(/^([ \t]+)"/m)?.[1] ?? "  ";
    const out = JSON.stringify(root, null, indent) + (text === null || text.endsWith("\n") ? "\n" : "");
    return { text: out, changed, written, hashes, empty };
}

const stateOf = async (dir: string): Promise<State> => {
    try {
        const s = JSON.parse((await readOrNull(join(dir, "state.json"))) ?? "{}");
        return { hashes: isObject(s.hashes) ? (s.hashes as Record<string, string>) : {}, createdFile: !!s.createdFile, createdDir: !!s.createdDir };
    } catch {
        return { hashes: {} };
    }
};

async function saveDir(dir: string, files: Record<string, string>, keep: Set<string>) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    for (const [name, data] of Object.entries(files)) await atomicWrite(join(dir, name), data, 0o600);
    for (const f of await readdir(dir)) if (!keep.has(f) && !(f in files)) await rm(join(dir, f), { force: true, recursive: true });
}

// Brings <project>/.cursor/mcp.json in line with these servers (the ones switched on in the project, without
// sign-in tokens). Only entries the app wrote are touched. `written` = the entries the app now manages.
export async function syncCursor(
    ws: CursorWorkspace,
    servers: RunIntegration[],
    oauth: Set<string>,
    opts: { root?: string; extra?: string[]; drop?: boolean } = {},
): Promise<CursorResult> {
    const dir = join(opts.root ?? ROOT, "cursor", ws.id);
    const problems = [...(opts.extra ?? [])];
    const envVars: string[] = [];
    const want = opts.drop ? new Map<string, Planned>() : plan(servers, oauth, problems, envVars, (n) => join(dir, `${n}.env`));
    const untouched = (why: string): CursorResult => ({ written: ws.cursorServers, problems: [...problems, why], envVars });
    const state = await stateOf(dir);
    const cursorDir = join(ws.path, ".cursor");
    const file = join(cursorDir, "mcp.json");
    const dropDir = () => (opts.drop ? rm(dir, { recursive: true, force: true }) : Promise.resolve());
    let result: CursorResult;
    try {
        if (!(await stat(ws.path).then((s) => s.isDirectory(), () => false))) {
            await dropDir();
            return untouched("The project folder no longer exists, so Cursor's file wasn't changed.");
        }
        const [dk, fk] = [await kindOf(cursorDir), await kindOf(file)];
        if (dk === "link" || fk === "link") result = untouched(".cursor or .cursor/mcp.json is a symbolic link, so it wasn't touched.");
        else if (dk === "file" || fk === "dir") result = untouched(".cursor/mcp.json can't be used (a file where a folder should be, or the reverse).");
        else {
            if (dk === "dir") for (const f of await readdir(cursorDir)) if (/^\.mcp\.json\.agenticrouter-.*\.tmp$/.test(f)) await rm(join(cursorDir, f), { force: true });
            result = await apply(ws, want, state, { dir, cursorDir, file, hadDir: dk === "dir" }, problems, envVars);
        }
    } catch (e) {
        console.error(`Cursor file sync failed: ${(e as NodeJS.ErrnoException).code ?? (e as Error).name}`);
        result = untouched(`Cursor's file couldn't be updated (${(e as NodeJS.ErrnoException).code ?? "error"}).`);
    }
    await dropDir().catch(() => {});
    return result;
}

type Paths = { dir: string; cursorDir: string; file: string; hadDir: boolean };

async function apply(ws: CursorWorkspace, want: Map<string, Planned>, state: State, p: Paths, problems: string[], envVars: string[]): Promise<CursorResult> {
    for (let tries = 0; tries < 5; tries++) {
        const text = await readOrNull(p.file);
        const found: string[] = [];
        const m = merge(text, ws, want, state, found);
        if (!m) return { written: ws.cursorServers, problems: [...problems, ".cursor/mcp.json isn't a valid JSON object (comments aren't allowed), so it was left as it is."], envVars };
        // Env files and the state first: a crash after this still leaves entries the app can recognise as its own
        const envFiles = Object.fromEntries(m.written.flatMap((n) => (want.get(n)!.env ? [[`${n}.env`, want.get(n)!.env!]] : [])));
        const created = { file: !!state.createdFile || text === null, dir: !!state.createdDir || (!p.hadDir && text === null) };
        const mergedState: State = { hashes: { ...state.hashes, ...m.hashes }, createdFile: created.file, createdDir: created.dir };
        if (m.written.length || Object.keys(state.hashes).length) {
            await saveDir(p.dir, { ...envFiles, "state.json": JSON.stringify(mergedState) }, new Set());
        }
        if ((await readOrNull(p.file)) !== text) continue; // changed meanwhile: merge again
        problems.push(...found);
        let createdDir = created.dir;
        let createdFile = created.file;
        if (m.changed && m.text !== null) {
            const mode = text === null ? 0o644 : (await stat(p.file)).mode & 0o777;
            if (text === null) await mkdir(p.cursorDir, { recursive: true });
            if (m.empty && created.file) {
                await rm(p.file, { force: true });
                createdFile = false;
                if (created.dir && !(await readdir(p.cursorDir)).length) {
                    await rm(p.cursorDir, { recursive: true });
                    createdDir = false;
                }
            } else await atomicWrite(p.file, m.text, mode);
        }
        if (m.written.length) await saveDir(p.dir, { ...envFiles, "state.json": JSON.stringify({ hashes: m.hashes, createdFile, createdDir }) }, new Set());
        else await rm(p.dir, { recursive: true, force: true });
        return { written: m.written, problems, envVars };
    }
    return { written: ws.cursorServers, problems: [...problems, ".cursor/mcp.json kept changing while it was being updated. Try again."], envVars };
}
