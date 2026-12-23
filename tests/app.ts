// The app's own code on a test database and a temporary folder, with stand-ins for the agents: no provider is ever called.
// Import this first: the app reads these variables when it is loaded.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

export const sandbox = mkdtempSync("/tmp/ar-evals-"); // unsafeWorkspace accepts /tmp, not macOS's per-user temp folder
process.env.AGENTICROUTER_ROOT = join(sandbox, "data");
process.env.OLLAMA_HOST = "127.0.0.1:1";
process.env.HF_ENDPOINT = "http://127.0.0.1:1";

export const SRC = join(import.meta.dir, "../apps/backend/src");
export const db = await import("../packages/db/index");
export const mongoose = (await import("../apps/backend/node_modules/mongoose")).default;

export const source = (file: string) => Bun.file(join(SRC, file)).text().catch(() => "");
export const exists = (file: string) => Bun.file(join(SRC, file)).exists();

// Runs `work` on its own database, then drops it and the folder, whatever happened
export async function onTestDatabase<T>(name: string, work: () => Promise<T>): Promise<T> {
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-evals-${name}-${process.pid}`, { serverSelectionTimeoutMS: 5000 });
    try {
        await Promise.all(Object.values(mongoose.models).map((m) => m.init())); // the indexes
        return await work();
    } finally {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        rmSync(sandbox, { recursive: true, force: true });
    }
}

type Ctx = Parameters<(typeof import("../apps/backend/src/adapters/claude"))["claudeAdapter"]["run"]>[0];
export type Run = { agent: string; ctx: Ctx };

// Claude and Codex answer with whatever `script` returns; every run is kept in the list
export async function fakeAgents(script: (run: Run) => Promise<string> | string) {
    const { claudeAdapter } = await import("../apps/backend/src/adapters/claude");
    const { codexAdapter } = await import("../apps/backend/src/adapters/codex");
    const runs: Run[] = [];
    for (const adapter of [claudeAdapter, codexAdapter]) {
        adapter.available = async () => ({ ok: true });
        adapter.listCommands = async () => [];
        adapter.run = async (ctx) => {
            if (ctx.notesOnly) return { type: "result", message: "" }; // the old rules follow-up
            const run = { agent: adapter.id, ctx };
            runs.push(run);
            ctx.onSession(ctx.resume ?? `${adapter.id}-thread-${ctx.sessionDir?.slice(-24)}`);
            const message = await script(run);
            ctx.onText(message);
            return { type: "result", message };
        };
    }
    return runs;
}

export async function newProject(name: string) {
    const path = join(sandbox, name);
    mkdirSync(path, { recursive: true });
    const w = await db.WorkspaceModel.create({ path, name, createdAt: new Date() });
    return { id: String(w._id), path };
}

export async function newChat(workspaceId: string, agent: "claude" | "codex"): Promise<string> {
    const { createSession } = await import("../apps/backend/src/api/sessions");
    await createSession({ type: "create-session", payload: { workspaceId, agent } });
    const s = await db.SessionModel.findOne({ workspace: workspaceId }).sort({ _id: -1 }).select("_id");
    return String(s!._id);
}

export const client = { send() {}, broadcast() {}, broadcastOthers() {} };

export async function send(sessionId: string, message: string) {
    const { sendMessage } = await import("../apps/backend/src/services/runs/sendMessage");
    const answer = await sendMessage(client, { sessionId, message, mode: "acceptEdits" });
    if (answer.type === "error") throw new Error(answer.payload.message);
}

export const switchTo = (sessionId: string, agent: "claude" | "codex") => db.SessionModel.updateOne({ _id: sessionId }, { agent });
