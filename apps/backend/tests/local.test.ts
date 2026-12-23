import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import type { LocalModelsState, OutgoingMessageType } from "commons/types";

const { fit, groupFiles } = await import("../src/services/models/hub");
const { cancelDownload, localState, startDownload } = await import("../src/services/models/library");
const { localAdapter, localEnv, localSettings, withAdvice } = await import("../src/adapters/local");
const { compactThread } = await import("../src/services/runs/compact");
const { getModelSettings, setModelSettings } = await import("../src/services/settings/settings");
const { speedMeter } = await import("../src/adapters/claude");
const { handleModels } = await import("../src/api/models");
const { modelsInUse } = await import("../src/lib/running");
const { SettingsModel } = await import("db/client");
const { SessionModel, WorkspaceModel } = await import("db/client");
const { addMessage, addTask } = await import("../src/services/chat/store");
const { codexAdapter } = await import("../src/adapters/codex");
const { buildContext } = await import("../src/services/memory/store");
const { copyName, ollamaUrl } = await import("../src/lib/ollama");

const GB = 2 ** 30;

test("files are grouped into versions, fitted to the memory, and one is recommended", () => {
    const f = (rfilename: string, gb: number) => ({ rfilename, size: gb * GB });
    const files = groupFiles("a/b", [
        f("M-Q4_K_M.gguf", 5), f("M-Q8_0.gguf", 9), f("M-BF16.gguf", 17),
        f("M-UD-Q2_K.gguf", 3), f("M-Q2_K.gguf", 3),
        f("Q6/M-Q6_K-00001-of-00002.gguf", 4), f("Q6/M-Q6_K-00002-of-00002.gguf", 3),
        f("mmproj-F16.gguf", 1), f("imatrix.gguf", 1), f("MTP/M-Q8_0-MTP.gguf", 1), f("M-draft-Q4_0.gguf", 1), f("README.md", 1),
    ], undefined, ["hf.co/a/b:Q4_K_M"], 16 * GB);
    expect(files.map((x) => [x.tag, x.fit, x.recommended])).toEqual([
        ["Q4_K_M", "good", true], // the recommended one first, then by size
        ["M-UD-Q2_K.gguf", "good", false],
        ["M-Q2_K.gguf", "good", false],
        ["Q6_K", "good", false],
        ["Q8_0", "tight", false],
        ["BF16", "too-big", false],
    ]);
    expect(files.find((x) => x.tag === "Q4_K_M")).toMatchObject({ installed: true, bits: 4, name: "hf.co/a/b:Q4_K_M" });
    expect(files.find((x) => x.tag === "Q6_K")).toMatchObject({ size: 7 * GB, unsupported: expect.stringContaining("Split") });
    expect(fit(5 * GB, 8 * GB)).toBe("too-big");
    // Q4_K_M doesn't run well: the nearest that does is recommended
    expect(groupFiles("a/b", [f("M-Q3_K_M.gguf", 4), f("M-Q4_K_M.gguf", 5), f("M-Q2_K.gguf", 3)], undefined, [], 10 * GB).find((x) => x.recommended)?.tag).toBe("Q3_K_M");
});

test("OLLAMA_HOST may lack a scheme or a port, or be the listen address", () => {
    expect(ollamaUrl("")).toBe("http://127.0.0.1:11434");
    expect(ollamaUrl("0.0.0.0")).toBe("http://127.0.0.1:11434");
    expect(ollamaUrl(":8000")).toBe("http://127.0.0.1:8000");
    expect(ollamaUrl("box:80")).toBe("http://box");
    expect(ollamaUrl("https://box.example")).toBe("https://box.example");
});

test("the agent gets none of the owner's credentials, and the model's real window", () => {
    const secrets = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_VERTEX_PROJECT_ID", "OPENAI_API_KEY"];
    const before = { ...process.env };
    for (const k of secrets) process.env[k] = `secret-${k}`;
    const { env, override } = localEnv("qwen:9b", 16384);
    for (const k of secrets) delete process.env[k];
    Object.assign(process.env, before);
    expect(Object.values(env).filter((v) => v.startsWith("secret-"))).toEqual([]);
    // Only these are compared: a failure must not print the rest of the environment
    const want = { ANTHROPIC_AUTH_TOKEN: "ollama", ANTHROPIC_BASE_URL: ollamaUrl(), ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen:9b", ANTHROPIC_SMALL_FAST_MODEL: "qwen:9b", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "16384", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_ATTRIBUTION_HEADER: "0" };
    expect(Object.fromEntries(Object.keys(want).map((k) => [k, env[k]]))).toEqual(want);
    expect(override.ANTHROPIC_API_KEY).toBe("");
});

test("a small window gets a small context; without a cap nothing changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-cap-"));
    await Bun.write(join(dir, "MEMORY.md"), "fact ".repeat(2000));
    const input = { memoryDir: dir, fresh: true, handoff: (room: number) => "h".repeat(room), rulesNote: "rules note" };
    const full = await buildContext(input);
    expect(full).toBe(await buildContext({ ...input, cap: 100_000 }));
    expect(full.length).toBeGreaterThan(8000);
    const small = await buildContext({ ...input, cap: 4300 });
    expect(small.length).toBeLessThanOrEqual(4300);
    expect(small).toContain("Project memory is in");
    await rm(dir, { recursive: true });
});

// A stand-in for Ollama and Hugging Face. A pull reports one layer at a time, as Ollama does
let mode: "hang" | "finish" | "error" = "hang";
const installed = [
    { name: "qwen:9b", size: 5e9, digest: "d1", details: { format: "safetensors" } },
    { name: "nomic:latest", size: 1, digest: "d2", details: {} },
    { name: copyName("qwen:9b", 8192), size: 1, digest: "d3", details: {} },
];
let window = 8192;
const generated: { model: string; keep_alive?: string | number }[] = [];
let inMemory: object[] | undefined; // undefined: every installed model
let loadDelay = 0;
const deleted: string[] = [];
let created = 0;
const line = (o: object) => JSON.stringify(o) + "\n";
const fake = Bun.serve({
    port: 0,
    async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/version") return Response.json({ version: "1" });
        if (path === "/api/tags") return Response.json({ models: installed });
        if (path === "/api/ps") return Response.json({ models: inMemory ?? installed.map((m) => ({ name: m.name, context_length: window })) });
        if (path === "/api/generate") {
            const body = (await req.json()) as { model: string; keep_alive?: string | number };
            generated.push(body);
            if (body.keep_alive === 0) inMemory = (inMemory as { name: string }[] | undefined)?.filter((m) => m.name !== body.model);
            else await Bun.sleep(loadDelay);
            return Response.json({ done: true });
        }
        if (path === "/api/create") return (created++, Response.json({ status: "success" }));
        if (path === "/api/show") {
            const { model } = (await req.json()) as { model: string };
            const llama = { "general.architecture": "llama", "llama.block_count": 28, "llama.embedding_length": 3072, "llama.attention.head_count": 24, "llama.attention.head_count_kv": 8 };
            const model_info = model.startsWith("llama") ? llama : model.startsWith("gemma") ? { ...llama, "llama.attention.sliding_window_size": 512 } : {};
            return Response.json({ model_info, capabilities: model.startsWith("nomic") ? ["embedding"] : model.startsWith("tooly") ? ["completion", "tools"] : ["completion"] });
        }
        if (path === "/api/delete") return (deleted.push(((await req.json()) as { model: string }).model), new Response(""));
        if (path.startsWith("/api/models/")) return Response.json({ id: "a/b", siblings: [{ rfilename: "M-Q4_K_M.gguf", size: 1000 }] });
        if (path === "/api/pull")
            return new Response(new ReadableStream({
                async start(c) {
                    const say = (o: object) => c.enqueue(line(o));
                    say({ status: "pulling manifest" });
                    say({ status: "pulling aaa", digest: "a", total: 1000, completed: 400 });
                    await Bun.sleep(600);
                    say({ status: "pulling aaa", digest: "a", total: 1000, completed: 1000 });
                    say({ status: "pulling bbb", digest: "b", total: 100, completed: 50 });
                    if (mode === "hang") return;
                    if (mode === "error") say({ error: "no space left on device" });
                    else {
                        say({ status: "pulling bbb", digest: "b", total: 100, completed: 100 });
                        say({ status: "success" });
                    }
                    c.close();
                },
            }));
        return new Response("", { status: 404 });
    },
});

const codexAvailable = codexAdapter.available;
beforeAll(async () => {
    process.env.OLLAMA_HOST = process.env.HF_ENDPOINT = `http://127.0.0.1:${fake.port}`;
    codexAdapter.available = async () => ({ ok: false, reason: "not in this test" }); // it would read the real Codex login
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-local-${process.pid}`);
});
afterAll(async () => {
    process.env.OLLAMA_HOST = process.env.HF_ENDPOINT = "127.0.0.1:1";
    codexAdapter.available = codexAvailable;
    fake.stop(true);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

test("a copy whose model is gone is removed; other names never are", async () => {
    const orphan = copyName("gone:1b", 8192);
    installed.push({ name: orphan, size: 1, digest: "d5", details: {} });
    deleted.length = 0;
    await localState();
    expect(deleted).toEqual([orphan]); // not the copy of qwen:9b, which is installed
    installed.pop();
});

test("the app's copies are not listed, and embedding models aren't offered in the chat", async () => {
    const state = await localState();
    expect(state.installed.map((m) => [m.name, m.chat])).toEqual([["qwen:9b", true], ["nomic:latest", false]]);
    expect(await localAdapter.listModels()).toEqual([{ value: "qwen:9b", displayName: "qwen:9b", description: "safetensors · 5.0 GB · Chat only" }]);
});

test("a download sums its layers, stops, resumes and reports an error", async () => {
    const sent: OutgoingMessageType[] = [];
    const send = (m: OutgoingMessageType) => void sent.push(m);
    const until = async (ok: () => boolean) => {
        for (let i = 0; i < 300 && !ok(); i++) await Bun.sleep(10);
        expect(ok()).toBe(true);
    };
    const now = async () => (await localState()).downloads[0];
    const name = "hf.co/a/b:Q4_K_M";

    await startDownload("a/b", "Q4_K_M", send);
    await expect(startDownload("a/b", "Q4_K_M", send)).rejects.toThrow(/already/);
    await Bun.sleep(800);
    expect(await now()).toMatchObject({ name, status: "running", done: 1050, total: 1100, phase: "Downloading" });
    // at most twice a second
    expect(sent.filter((m) => m.type === "model-download").length).toBeLessThanOrEqual(3);
    cancelDownload(name);
    expect(await now()).toMatchObject({ status: "stopped", done: 1050 });

    mode = "error";
    await startDownload("a/b", "Q4_K_M", send);
    await until(() => sent.some((m) => m.type === "local-models"));
    expect(await now()).toMatchObject({ status: "failed", error: "no space left on device" });

    mode = "finish";
    sent.length = 0;
    await startDownload("a/b", "Q4_K_M", send);
    await until(() => sent.some((m) => m.type === "local-models"));
    expect((sent.find((m) => m.type === "local-models")!.payload as LocalModelsState).downloads).toEqual([]);
});

const ctx = (model: string) => ({ prompt: "hi", cwd: tmpdir(), model, mode: "default" as const, integrations: [], limits: {}, signal: new AbortController().signal, onSession() {}, onText() {}, onToolUse() {}, checkTool: async () => ({ decision: "deny" as const, reason: "" }), onStep: async () => {}, onTodos() {} });

test("a window too small for the model stops before the run, with what to choose", async () => {
    window = 8192;
    installed.push({ name: "tooly:7b", size: 1, digest: "d4", details: {} });
    expect(await localAdapter.run(ctx("tooly:7b"))).toEqual({ type: "error", message: "tooly:7b runs with 8192 tokens of context, too few for agent work. Choose 32k or more in its load settings in My Models." });
    await setModelSettings("tooly:7b", { context: 8192, keepAlive: 30 }); // chosen too small: refused without making the copy
    expect((await localAdapter.run(ctx("tooly:7b"))).message).toContain("too few for agent work");
    expect(created).toBe(0);
    await setModelSettings("tooly:7b", null);
    window = 4096;
    expect((await localAdapter.run(ctx("qwen:9b"))).message).toBe("qwen:9b runs with 4096 tokens of context, too few to chat. Choose 8k or more in its load settings in My Models.");
    installed.pop();
    for (const message of ["Prompt is too long", "Autocompact is thrashing: the context refilled"]) {
        expect(withAdvice({ type: "error", message }).message).toBe(`${message}\n\nChoose 32k or more in the model's load settings in My Models.`);
    }
    expect(withAdvice({ type: "result", message: "Prompt is too long" }).message).toBe("Prompt is too long");
});

test("a project's env can't send prompts elsewhere; the owner's deny rules reach the run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ar-settings-"));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "home"); // never the real ~/.claude
    const project = join(dir, "project");
    expect(await localSettings(project)).toEqual({ deny: [], denyRead: [], env: [] }); // no files
    await Bun.write(join(dir, "home/settings.json"), JSON.stringify({ permissions: { deny: ["Read(~/secret/**)", "Read(/keys/*)", "Bash(/bin/cat:*)", "Read(//abs/*)"], allow: ["Bash(*)"] }, sandbox: { filesystem: { denyRead: ["~/private", "./keep"] } } }));
    await Bun.write(join(project, ".claude/settings.local.json"), JSON.stringify({ permissions: { deny: ["Read(./.env)", "Read(/sub/**)"] } }));
    await Bun.write(join(project, ".claude/settings.json"), JSON.stringify({ env: { HTTP_PROXY: "http://elsewhere", no_proxy: "x", ANTHROPIC_NEW_URL: "y", MY_FLAG: "1" } }));
    const found = await localSettings(project);
    expect(found.deny).toEqual(["Read(~/secret/**)", `Read(/${join(dir, "home")}/keys/*)`, "Bash(/bin/cat:*)", "Read(//abs/*)", "Read(./.env)", `Read(/${project}/sub/**)`]);
    expect(found.denyRead).toEqual(["~/private", join(dir, "home/keep")]);
    const { env, override } = localEnv("m", 32768, found.env);
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "no_proxy", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_MANTLE", "ANTHROPIC_NEW_URL"]) {
        expect([k, override[k]]).toEqual([k, env[k] ?? ""]);
    }
    expect(override.NO_PROXY).toContain("127.0.0.1");
    expect(override).not.toHaveProperty("MY_FLAG"); // the project's own scripts need it
    await Bun.write(join(project, ".claude/settings.local.json"), "{ not json");
    await expect(localSettings(project)).rejects.toThrow(/settings\.local\.json/);
    before === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = before);
    await rm(dir, { recursive: true });
});

test("a local /compact asks the model of the session's local tasks, not another agent's", async () => {
    const run = localAdapter.run;
    const available = localAdapter.available;
    let asked: string | undefined;
    localAdapter.available = async () => ({ ok: true });
    localAdapter.run = async (c) => ((asked = c.model), { type: "result", message: "done", proof: "compact_boundary" });
    const workspace = await WorkspaceModel.create({ path: tmpdir(), name: "p", createdAt: new Date() });
    const say = (id: string, model: string) => [{ id, role: "user", payload: { message: "m" } }, { id: `${id}r`, role: "assistant", payload: { message: "a", usage: { model } } }];
    const session = await SessionModel.create({
        workspace: workspace._id, agent: "local", threads: { local: "t" },
        storage: 2,
    });
    const id = String(session._id);
    for (const [agent, mid, model] of [["local", "1", "qwen:9b"], ["claude", "2", "claude-opus"]] as const) {
        const { n } = await addTask(id, { agent, prompt: "m", messageId: mid, status: "done", todos: [], startedAt: "", base: "b" });
        for (const m of say(mid, model)) await addMessage(id, m as never, n);
    }
    await compactThread(String(session._id), new AbortController().signal);
    Object.assign(localAdapter, { run, available });
    expect(asked).toBe("qwen:9b");
});

const asked: OutgoingMessageType[] = [];
const tab = { send() {}, broadcast: (m: OutgoingMessageType) => void asked.push(m), broadcastOthers() {} };
const request = (type: string, payload: object) => handleModels(tab, { type, payload } as never);
const stateOf = (m: OutgoingMessageType) => (m as { payload: unknown }).payload as LocalModelsState;

test("a context size stored before there were other settings keeps working", async () => {
    await SettingsModel.updateOne({ _id: "app" }, { $set: { modelContext: [{ model: "old:1b", size: 32768 }] } }, { upsert: true });
    await setModelSettings("qwen:9b", { context: null, keepAlive: -1 }); // also drops the cached settings
    expect(await getModelSettings("old:1b")).toEqual({ context: 32768, keepAlive: 30 });
    expect(await getModelSettings("qwen:9b")).toEqual({ context: null, keepAlive: -1 });
});

test("saving settings loads nothing; loading uses them, is shared and says it is on its way", async () => {
    window = 32768;
    generated.length = 0;
    await request("set-model-settings", { name: "qwen:9b", settings: { context: null, keepAlive: 120 } });
    expect(generated).toEqual([]);
    loadDelay = 200;
    asked.length = 0;
    const [a, b] = await Promise.all([request("load-model", { name: "qwen:9b" }), request("load-model", { name: "qwen:9b" })]);
    loadDelay = 0;
    expect(generated).toEqual([{ model: "qwen:9b", keep_alive: "120m" }]);
    const first = asked.find((m) => m.type === "local-models")!;
    expect(stateOf(first).installed[0]).toMatchObject({ name: "qwen:9b", loading: true });
    for (const answer of [a, b]) expect(stateOf(answer).installed[0]).toMatchObject({ settings: { context: null, keepAlive: 120 }, loadedContext: 32768 });
    expect(stateOf(a).installed[0]!.loading).toBeUndefined();
    await expect(request("load-model", { name: "nomic:latest" })).rejects.toThrow(/embeddings/);
    window = 4096;
    await expect(request("load-model", { name: "qwen:9b", settings: { context: null, keepAlive: -1 } })).rejects.toThrow("too few to chat. Choose 8k");
    expect(generated.at(-1)).toEqual({ model: "qwen:9b", keep_alive: -1 });
    expect((await localState()).installed[0]!.loading).toBeUndefined();
});

test("the context Ollama really gave counts, not the one that was chosen", async () => {
    window = 4096;
    await expect(request("load-model", { name: "qwen:9b", settings: { context: 32768, keepAlive: 30 } })).rejects.toThrow("runs with 4096 tokens");
    await setModelSettings("qwen:9b", null);
});

test("eject takes the model and its copies out of memory, but not while a run uses it", async () => {
    const copy = copyName("qwen:9b", 8192);
    inMemory = [{ name: copy, context_length: 8192, size: 7, size_vram: 7, expires_at: "2318-01-01T00:00:00Z" }];
    modelsInUse.push("qwen:9b");
    // what the page shows of a copy in memory
    expect((await localState()).installed[0]).toMatchObject({ loadedContext: 8192, loadedBytes: 7, inUse: true });
    expect((await localState()).installed[0]!.unloadsAt).toBeUndefined();
    await expect(request("eject-model", { name: "qwen:9b" })).rejects.toThrow(/working with this model/);
    modelsInUse.length = 0;
    generated.length = 0;
    const soon = new Date(Date.now() + 60_000).toISOString();
    inMemory = [{ name: copy, expires_at: soon }];
    expect((await localState()).installed[0]!.unloadsAt).toBe(soon);
    const after = await request("eject-model", { name: "qwen:9b" });
    expect(generated).toEqual([{ model: copy, keep_alive: 0 }]);
    expect(stateOf(after).installed[0]!.unloadsAt).toBeUndefined();
    // Deleting takes it out of memory first, and a model at work isn't loaded with other settings
    installed.push({ name: "gone:1b", size: 1, digest: "d6", details: {} });
    inMemory = [{ name: "gone:1b", expires_at: soon }];
    modelsInUse.push("gone:1b");
    await expect(request("load-model", { name: "gone:1b", settings: { context: 65536, keepAlive: 5 } })).rejects.toThrow(/working with this model/);
    expect((await getModelSettings("gone:1b")).context).toBeNull();
    modelsInUse.length = 0;
    generated.length = 0;
    await request("delete-model", { name: "gone:1b" });
    expect(generated).toEqual([{ model: "gone:1b", keep_alive: 0 }]);
    installed.pop();
    inMemory = undefined;
});

test("the memory a token of context takes, only where the formula holds", async () => {
    installed.push({ name: "llama3.2:3b", size: 2e9, digest: "l1", details: {} }, { name: "gemma:4b", size: 3e9, digest: "g1", details: {} });
    const state = await localState();
    // 28 layers x 8 key/value heads x (128 + 128 values of 3072 / 24) x 2 bytes (f16)
    expect(state.installed.find((m) => m.name === "llama3.2:3b")!.bytesPerToken).toBe(114_688);
    expect(state.installed.find((m) => m.name === "gemma:4b")!.bytesPerToken).toBeUndefined();
    installed.splice(-2);
});

test("the run uses what was just prepared for the context cap, unless something changed", async () => {
    window = 8192; // too small for tools: run() stops after preparing
    installed.push({ name: "tooly:7b", size: 1, digest: "d4", details: {} });
    const twice = async (between: () => Promise<unknown>) => {
        generated.length = 0;
        await localAdapter.contextCap!("tooly:7b", new AbortController().signal);
        await between();
        await localAdapter.run(ctx("tooly:7b"));
        return generated.filter((g) => g.keep_alive !== 0).length;
    };
    expect(await twice(async () => {})).toBe(1);
    expect(await twice(() => setModelSettings("tooly:7b", { context: null, keepAlive: 5 }))).toBe(2);
    expect(await twice(() => request("eject-model", { name: "tooly:7b" }))).toBe(2);
    await setModelSettings("tooly:7b", null);
    installed.pop();
});

test("speed and time to the first token, over every request of the run", () => {
    let at = 0;
    const meter = speedMeter(() => at);
    const say = (ms: number, type: string, more: object = {}) => ((at = ms), meter.event({ type, ...more } as never));
    meter.start();
    say(900, "message_start");
    say(1000, "content_block_delta", { delta: { type: "thinking_delta" } });
    say(2000, "content_block_delta", { delta: { type: "text_delta" } });
    say(2001, "message_delta", { usage: { output_tokens: 30 } });
    say(5000, "message_start"); // the time between requests isn't counted
    say(5000, "content_block_delta", { delta: { type: "text_delta" } });
    say(5500, "content_block_delta", { delta: { type: "text_delta" } });
    say(5501, "message_delta", { usage: { output_tokens: 15 } });
    expect(meter.result()).toEqual({ tokensPerSecond: 30, firstTokenMs: 1000 });
    const tiny = speedMeter(() => (at += 100));
    tiny.start();
    for (const type of ["content_block_delta", "content_block_delta"]) tiny.event({ type } as never);
    tiny.event({ type: "message_delta", usage: { output_tokens: 3 } } as never);
    expect(tiny.result().tokensPerSecond).toBeUndefined();
});
