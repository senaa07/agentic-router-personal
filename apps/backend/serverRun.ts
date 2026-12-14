import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { IntegrationConfig } from "commons/types";
import type { RunIntegration } from "./adapters";
import { ROOT } from "./store";

// npx reads package.json, .npmrc and node_modules of the folder it starts in, so a project could break a catalogue
// server (devEngines, a bad .npmrc) or swap its package for another. --prefix points it at an empty folder of the
// app instead; the server itself still starts in the project folder. The user's own ~/.npmrc is still read.
// Only for servers that came from a catalogue (registry or plugin); a command added by hand runs as typed.
// (uvx needs nothing: a project's uv.toml, pyproject.toml and .python-version don't change `uvx`.)
export const npxPrefix = () => {
    const dir = join(ROOT, "npx");
    mkdirSync(dir, { recursive: true });
    return dir;
};

export function pinned(run: RunIntegration, fromCatalog: boolean): RunIntegration {
    const c = run.config;
    if (!fromCatalog || c.kind !== "stdio" || basename(c.command) !== "npx") return run;
    if ((c.args ?? []).some((a) => a === "--prefix" || a.startsWith("--prefix="))) return run;
    return { ...run, config: { ...c, args: ["--prefix", npxPrefix(), ...(c.args ?? [])] } };
}

// A folder for a test when the server isn't switched on anywhere: neutral, empty, in the app's own folder
export const neutralFolder = () => {
    const dir = join(ROOT, "neutral");
    mkdirSync(dir, { recursive: true });
    return dir;
};

// Everything in the stored settings that is, or may be, a secret: env and header values, and the values of arguments
// (what follows a flag, or comes after "=")
const secretsOf = (c: IntegrationConfig): string[] => {
    if (c.kind === "plugin") return [];
    const out = Object.values(c.kind === "stdio" ? c.env ?? {} : c.headers ?? {});
    if (c.kind === "stdio") {
        const args = c.args ?? [];
        args.forEach((a, i) => {
            if (a.includes("=")) out.push(a.slice(a.indexOf("=") + 1));
            if (i > 0 && /^--?[\w.-]+$/.test(args[i - 1]!) && !a.startsWith("-")) out.push(a);
        });
    }
    return out.filter((v) => v.length >= 3);
};

export function mask(text: string, c: IntegrationConfig, extra: string[] = []): string {
    let out = text;
    for (const s of [...secretsOf(c), ...extra].sort((a, b) => b.length - a.length)) out = out.split(s).join("•••");
    return out;
}

const clean = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();

// Why a stdio server didn't start: the last lines of its stderr, cleaned, masked and cut to about 500 characters.
// It is started the way a run would start it (same command, same env, same folder) and given a few seconds.
export async function whyItFailed(c: IntegrationConfig, cwd: string, ms = 8_000): Promise<string> {
    if (c.kind !== "stdio") return "";
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
        proc = Bun.spawn([c.command, ...(c.args ?? [])], { cwd, env: { ...process.env, ...(c.env ?? {}) }, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
        const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } } };
        (proc.stdin as { write(s: string): void }).write(JSON.stringify(init) + "\n");
        const timer = setTimeout(() => proc?.kill(), ms);
        const text = await new Response(proc.stderr as ReadableStream).text();
        clearTimeout(timer);
        const lines = clean(text).split("\n").map((l) => l.trim()).filter(Boolean);
        return mask(lines.slice(-8).join("\n"), c).slice(-500);
    } catch (e) {
        return `couldn't be started (${(e as NodeJS.ErrnoException).code ?? "error"})`;
    } finally {
        proc?.kill();
    }
}
