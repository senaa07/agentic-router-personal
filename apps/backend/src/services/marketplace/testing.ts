import { stat } from "node:fs/promises";
import type { OutgoingMessageType } from "commons/types";
import { IntegrationModel, WorkspaceModel } from "db/client";
import { getAdapter, type RunIntegration } from "../../adapters/index";
import { fillServer } from "./plugins/read";
import { mask } from "../../lib/mask";
import { neutralFolder, pinned, testStdio, type TestResult } from "./serverRun";
import { errorKind } from "../../lib/errors";
import { runName, toRunIntegration, valuesOf, withDefaults, type IntegrationDoc } from "./names";
import { lastTest, listIntegrations, testKey } from "./list";
import { fromCatalog, withSignIn } from "./resolve";

// The folder a run in the project it is switched on in would use, else a neutral one
async function testFolder(doc: IntegrationDoc) {
    const [path] = (await WorkspaceModel.distinct("path", { integrations: String(doc._id) })) as string[];
    const ok = path && (await stat(path).then((s) => s.isDirectory(), () => false));
    return ok ? path : neutralFolder();
}

// Tests one server with the stored sign-in; a remote server's result is kept for needsAuth. What a failed server
// says is shown with its secrets masked.
async function testServer(doc: IntegrationDoc, server: string, run0: RunIntegration): Promise<TestResult> {
    const run = pinned(run0, fromCatalog(doc, server));
    const typed = Object.values(valuesOf(doc));
    const cwd = await testFolder(doc);
    if (run.config.kind === "stdio") return testStdio(run.config, cwd, typed);
    const r = await withSignIn(doc, server, run);
    const result: TestResult = "run" in r ? await getAdapter("claude").test(r.run, cwd) : { ok: false, status: "needs-auth", error: "The stored sign-in can't be used. Sign in again." };
    const wantsAuth = result.status === "needs-auth" || /\b401\b/.test(result.error ?? "");
    lastTest.set(testKey(String(doc._id), server), wantsAuth);
    if (!result.error || !("run" in r)) return result;
    return { ...result, error: mask(result.error, r.run.config, typed, 900) ?? "It couldn't be reached. The reason isn't shown, because it may hold a key or a password." };
}

// A connection test. A plugin is fine if its folder and every server that has its values are; the failures are named.
// remoteOnly: the test after an install, which starts no program
export async function testIntegration(doc: IntegrationDoc & { name: string }, remoteOnly = false): Promise<TestResult> {
    const run = toRunIntegration(doc);
    if (run.config.kind !== "plugin") return testServer(doc, "", run);
    const result = await getAdapter("claude").test(run);
    const values = valuesOf(doc);
    const tests = run.config.servers.map(async (s) => {
        const config = remoteOnly && s.config.kind === "stdio" ? null : fillServer(s.config, values);
        const t = config && (await testServer(doc, s.name, { name: runName(doc.name, s.name), trusted: doc.trusted, config }));
        return t && !t.ok ? [`${s.name}: ${t.error ?? t.status}`] : [];
    });
    const failed = (await Promise.all(tests)).flat();
    if (!failed.length) return result;
    return { ok: false, status: "failed", error: [result.error, ...failed].filter(Boolean).join("\n") };
}

// A remote server added without a key is tried once, so the screen can offer "Sign in" if it answers 401
export function testInBackground(id: unknown, announce: (m: OutgoingMessageType) => void) {
    void (async () => {
        const doc = await IntegrationModel.findById(id);
        const c = doc && withDefaults(doc.config);
        if (!doc || !c || c.kind === "stdio") return;
        if (c.kind === "plugin" ? !c.servers.some((s) => s.config.kind !== "stdio") : Object.keys(c.headers ?? {}).length) return;
        await testIntegration(doc, true);
        announce({ type: "integrations", payload: { integrations: await listIntegrations() } });
    })().catch((e) => console.error(`Background test failed: ${errorKind(e)}`));
}
