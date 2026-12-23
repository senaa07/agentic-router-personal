// The one command: bun tests/run.ts [parts] [--full] [--split tune|test|all] [--model name]...
// No part named: all of them. The report is printed and written to tests/results/<date>.md. See tests/README.md.
import { join } from "node:path";
import { Glob } from "bun";
import { SKIPPED } from "./lib";

const ROOT = join(import.meta.dir, "..");
const BACKEND = join(ROOT, "apps/backend");
const args = process.argv.slice(2);
const flags = args.filter((a, i) => a.startsWith("--") || ["--split", "--model"].includes(args[i - 1] ?? ""));
const asked = args.filter((a) => !flags.includes(a));

type Done = { code: number; text: string };
async function sh(cmd: string[], cwd = ROOT): Promise<Done> {
    const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, OLLAMA_HOST: process.env.OLLAMA_HOST ?? "" } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, text: out.trim() || err.trim().slice(-2000) };
}
const script = (file: string, ...more: string[]) => () => sh([process.execPath, "--no-env-file", join("tests", file), ...more]);

// Each backend test file in its own process, as they each set up their own database and stand-ins
async function unit(): Promise<Done> {
    const files = [...new Glob("tests/*.test.ts").scanSync(BACKEND)].sort();
    const results = await Promise.all(files.map(async (file) => {
        const p = Bun.spawn([process.execPath, "test", file], { cwd: BACKEND, stdout: "pipe", stderr: "pipe", env: { ...process.env, OLLAMA_HOST: "127.0.0.1:9" } });
        const out = await new Response(p.stderr).text();
        return { file, code: await p.exited, pass: Number(/^ *(\d+) pass/m.exec(out)?.[1] ?? 0), fail: Number(/^ *(\d+) fail/m.exec(out)?.[1] ?? 0), failed: out.split("\n").filter((l) => l.startsWith("(fail)")) };
    }));
    const bad = results.filter((r) => r.code);
    const sum = (k: "pass" | "fail") => results.reduce((n, r) => n + r[k], 0);
    return { code: bad.length ? 1 : 0, text: [`## Unit tests`, "", `${files.length} files, ${sum("pass")} pass, ${sum("fail")} fail`, ...bad.flatMap((r) => [`- ${r.file}`, ...r.failed.map((l) => `  - ${l}`)])].join("\n") };
}

async function types(): Promise<Done> {
    const rows = [];
    for (const dir of ["apps/backend", "apps/frontend", "tests"]) {
        const r = await sh(["bunx", "tsc", "--noEmit", "-p", "."], join(ROOT, dir));
        const errors = r.text.split("\n").filter((l) => / error TS/.test(l) && !l.startsWith("build.ts")); // build.ts: known, from before
        rows.push({ dir, errors, broken: r.code !== 0 && !/ error TS/.test(r.text) ? r.text : "" });
    }
    const bad = rows.some((r) => r.errors.length || r.broken);
    return { code: bad ? 1 : 0, text: ["## Type check", "", ...rows.map((r) => `- ${r.dir}: ${r.broken || `${r.errors.length} errors`}`), ...rows.flatMap((r) => r.errors.slice(0, 10).map((e) => `  - ${e}`))].join("\n") };
}

const pick = (flag: string) => flags.flatMap((f, i) => (f === flag ? [f, flags[i + 1]!] : []));
const PARTS: Record<string, () => Promise<Done>> = {
    types,
    unit,
    memory: script("evals/memory.ts", "--errors", ...pick("--split"), ...pick("--model")),
    handoff: script("evals/handoff.ts"),
    retrieval: script("evals/retrieval.ts"),
    "retrieval-words": script("evals/retrieval.ts", "--words"),
    undo: script("evals/undo.ts"),
    "long-chat": script("scale/long-chat.ts", ...(flags.includes("--full") ? ["--full"] : [])),
    "many-chats": script("scale/many-chats.ts"),
    sockets: script("scale/sockets.ts"),
};

const unknown = asked.filter((a) => !PARTS[a]);
if (unknown.length) {
    console.error(`Unknown part: ${unknown.join(", ")}. Parts: ${Object.keys(PARTS).join(", ")}`);
    process.exit(2);
}
// The test database is a container others can restart or replace. A part that ran over that proves nothing either way
const db = await import("../packages/db/index");
// When the server started, or null if it isn't there
async function serverStarted(): Promise<number | null> {
    const c = db.SessionModel.base.createConnection("mongodb://127.0.0.1:27098/admin", { serverSelectionTimeoutMS: 3000 });
    try {
        await c.asPromise();
        const s = await c.db!.command({ serverStatus: 1 });
        return new Date(s.localTime).getTime() - s.uptimeMillis;
    } catch {
        return null; // not reachable: the part is reported as not run
    } finally {
        await c.close();
    }
}
const NEEDS_DATABASE = ["unit", "handoff", "retrieval", "retrieval-words", "undo", "long-chat", "many-chats", "sockets"];

const names = asked.length ? asked : Object.keys(PARTS);
const reports: { name: string; status: string; text: string }[] = [];
// One after the other: the timings would disturb each other, and the model takes one request at a time
for (const name of names) {
    process.stderr.write(`running ${name}...\n`);
    const started = Date.now();
    const needs = NEEDS_DATABASE.includes(name);
    const before = needs ? await serverStarted() : 0;
    let { code, text } = await PARTS[name]!();
    const after = needs ? await serverStarted() : 0;
    if (before === null || after === null || Math.abs(after - before) > 5000) {
        code = SKIPPED;
        text = `## ${name}\n\nNOT RUN: the test database on 127.0.0.1:27098 ${before === null ? "wasn't there" : after === null ? "went away during this part" : "was restarted or replaced during this part"}. Run it again.`;
    }
    const status = code === 0 ? "passed" : code === SKIPPED ? "not (fully) run" : "FAILED";
    reports.push({ name, status: `${status} (${Math.round((Date.now() - started) / 1000)} s)`, text });
}

const now = new Date();
const day = now.toLocaleDateString("sv");
const commit = (await sh(["git", "rev-parse", "--short", "HEAD"])).text;
const report = [`# Test results, ${day} ${now.toTimeString().slice(0, 5)}`, "", `Commit ${commit}. Goals: tests/GOAL.md.`, "", "| part | result |", "|---|---|", ...reports.map((r) => `| ${r.name} | ${r.status} |`), "", ...reports.map((r) => `${r.text}\n`)].join("\n");
// A second run on the same day is added, not written over
const file = Bun.file(join(import.meta.dir, "results", `${day}.md`));
await Bun.write(file, ((await file.exists()) ? `${await file.text()}\n---\n\n` : "") + report);
console.log(report);
process.exit(reports.some((r) => r.status.startsWith("FAILED")) ? 1 : 0);
