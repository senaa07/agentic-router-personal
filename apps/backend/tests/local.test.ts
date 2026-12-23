import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import type { LocalModelsState, OutgoingMessageType } from "commons/types";

const { fit, groupFiles } = await import("../src/services/models/hub");
const { cancelDownload, localState, startDownload } = await import("../src/services/models/library");
const { localAdapter, localEnv } = await import("../src/adapters/local");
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
        ["M-UD-Q2_K.gguf", "good", false],
        ["M-Q2_K.gguf", "good", false],
        ["Q4_K_M", "good", true],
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
    const want = { ANTHROPIC_AUTH_TOKEN: "ollama", ANTHROPIC_BASE_URL: ollamaUrl(), ANTHROPIC_DEFAULT_HAIKU_MODEL: "qwen:9b", ANTHROPIC_SMALL_FAST_MODEL: "qwen:9b", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "16384", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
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
    { name: "qwen:9b", size: 1, digest: "d1", details: {} },
    { name: "nomic:latest", size: 1, digest: "d2", details: {} },
    { name: copyName("qwen:9b", 8192), size: 1, digest: "d3", details: {} },
];
const line = (o: object) => JSON.stringify(o) + "\n";
const fake = Bun.serve({
    port: 0,
    async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/version") return Response.json({ version: "1" });
        if (path === "/api/tags") return Response.json({ models: installed });
        if (path === "/api/ps") return Response.json({ models: [] });
        if (path === "/api/show") {
            const { model } = (await req.json()) as { model: string };
            return Response.json({ capabilities: model.startsWith("nomic") ? ["embedding"] : ["completion"] });
        }
        if (path === "/api/delete") return new Response("");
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

test("the app's copies are not listed, and embedding models aren't offered in the chat", async () => {
    const state = await localState();
    expect(state.installed.map((m) => [m.name, m.chat])).toEqual([["qwen:9b", true], ["nomic:latest", false]]);
    expect(await localAdapter.listModels()).toEqual([{ value: "qwen:9b", displayName: "qwen:9b", description: "Chat only" }]);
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
