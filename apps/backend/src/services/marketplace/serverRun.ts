import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { IntegrationConfig } from "commons/types";
import type { RunIntegration } from "../../adapters/index";
import { mask } from "../../lib/mask";
import {  } from "../memory/store";
import { ROOT } from "../../lib/paths";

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

// Whether the user gave npx a prefix. After the package's name the options are the server's own.
const VALUE_OPTIONS = /^(-p|--package|-c|--call|-w|--workspace|--registry|--cache|--userconfig)$/;
function hasPrefix(args: string[]) {
    for (let i = 0; args[i]?.startsWith("-") && args[i] !== "--"; i++) {
        if (/^(--prefix(=.*)?|-C)$/s.test(args[i]!)) return true;
        if (VALUE_OPTIONS.test(args[i]!)) i++;
    }
    return false;
}

export function pinned(run: RunIntegration, fromCatalog: boolean): RunIntegration {
    const c = run.config;
    if (!fromCatalog || c.kind !== "stdio" || basename(c.command) !== "npx") return run;
    if (hasPrefix(c.args ?? [])) return run;
    return { ...run, config: { ...c, args: ["--prefix", npxPrefix(), ...(c.args ?? [])] } };
}

// A folder for a test when the server isn't switched on anywhere: neutral, empty, in the app's own folder
export const neutralFolder = () => {
    const dir = join(ROOT, "neutral");
    mkdirSync(dir, { recursive: true });
    return dir;
};

const clean = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Stdio = Extract<IntegrationConfig, { kind: "stdio" }>;
export type TestResult = { ok: boolean; status: string; error?: string };

// A container runs outside our process group, so a test gives it a name, and has its id written down in case the
// user's own arguments name it (then only the one this test made is removed, never another of that name)
function container(c: Stdio, env: Record<string, string | undefined>) {
    const at = c.args.indexOf("run");
    if (!/^(docker|podman)$/.test(basename(c.command)) || at < 0 || c.args.slice(0, at).includes("compose")) return { args: c.args, remove: async () => {} };
    const name = `agenticrouter-test-${randomUUID()}`;
    const idFile = join(tmpdir(), name);
    const remove = async () => {
        const id = await readFile(idFile, "utf8").catch(() => ""); // no file: it was never created
        const p = Bun.spawn([c.command, ...c.args.slice(0, at), "rm", "-f", id.trim() || name], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL" });
        if ((await p.exited) !== 0 && id) console.error("The container of a test couldn't be removed.");
        await rm(idFile, { force: true });
    };
    return { args: [...c.args.slice(0, at + 1), "--name", name, "--cidfile", idFile, ...c.args.slice(at + 1)], remove };
}

// Ends a process group. First SIGTERM and up to 1.5 s: npm then removes its lock and a half-done install. Killed at once,
// it would leave both in the cache it shares with the agents, and the next start would fail.
async function endGroup(pid: number) {
    const send = (signal: NodeJS.Signals | 0) => {
        try {
            return process.kill(-pid, signal);
        } catch {
            return false; // the whole group has ended
        }
    };
    for (const [signal, ms] of [["SIGTERM", 1_500], ["SIGKILL", 500]] as const) {
        if (!send(signal)) return;
        for (const end = Date.now() + ms; send(0) && Date.now() < end; ) await wait(25);
    }
}

// Starts a stdio server once, the way a run does (same command, environment and folder), connects and lists its tools.
// If that fails, the end of its own error output says why, masked. It is its own process group, ended as a whole after
// the test or at the limit, and no stream is waited for after that.
export async function testStdio(c0: Stdio, cwd: string, typed: string[], ms = 30_000): Promise<TestResult> {
    const c = { ...c0, args: c0.args ?? [] }; // records saved before the schema may have none
    const env = { ...process.env, ...(c.env ?? {}) };
    const box = container(c, env);
    const proc = spawn(c.command, box.args, { cwd, env, detached: true, stdio: "pipe" });
    let text = "";
    let ended = ""; // why it is over, in our own words
    const closed = new Promise<void>((r) => proc.once("close", () => r()));
    const buffer = new ReadBuffer();
    const transport: Transport = {
        start: async () => {},
        close: async () => {},
        send: async (m) => void proc.stdin.write(JSON.stringify(m) + "\n"),
    };
    const end = (why: string) => {
        ended ||= why;
        transport.onclose?.();
    };
    proc.stdin.on("error", () => {}); // it stopped reading: its end is reported by "exit"
    proc.stderr.on("data", (d: Buffer) => (text = (text + d.toString("latin1")).slice(-200_000)));
    proc.stdout.on("data", (d: Buffer) => {
        try {
            buffer.append(d);
        } catch {
            return end("It sent too much at once.");
        }
        for (;;) {
            try {
                const m = buffer.readMessage();
                if (!m) return;
                transport.onmessage?.(m);
            } catch {
                // a line that isn't a message (some servers print a greeting): skipped, as the agents do
            }
        }
    });
    proc.once("error", (e: NodeJS.ErrnoException) => end(e.code === "ENOENT" ? `Command not found: ${c.command}` : `It couldn't be started (${e.code ?? "error"}).`));
    // What it wrote last may still be on its way, but a child of it can hold the stream open
    proc.once("exit", (code, signal) => void Promise.race([closed, wait(500)]).then(() => end(`It stopped with ${signal ? `signal ${signal}` : `exit code ${code}`}.`)));
    const timer = setTimeout(() => end(`It didn't answer within ${Math.round(ms / 1000)} seconds. A first start may still be downloading: try again.`), ms);
    try {
        const client = new Client({ name: "agenticrouter", version: "1.0.0" });
        await client.connect(transport, { timeout: ms * 2 });
        if (client.getServerCapabilities()?.tools) await client.listTools(undefined, { timeout: ms * 2 });
        return { ok: true, status: "connected" };
    } catch (e) {
        const said = Buffer.from(text, "latin1").toString("utf8") + (ended ? "" : `\n${(e as Error).message}`);
        const lines = clean(said).split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
        const shown = mask(lines, c, typed, 600);
        const why = shown === null ? "Its output isn't shown, because it may hold a key or a password." : shown && `Its output ended with:\n${shown.split("\n").slice(-8).join("\n")}`;
        return { ok: false, status: "failed", error: [ended || "It answered with an error.", why].filter(Boolean).join("\n") };
    } finally {
        clearTimeout(timer);
        proc.stdin.end();
        if (proc.pid) await endGroup(proc.pid);
        for (const s of [proc.stdin, proc.stdout, proc.stderr]) s.destroy();
        await box.remove().catch((e) => console.error(`The container of a test couldn't be removed: ${(e as Error).name}`));
    }
}
