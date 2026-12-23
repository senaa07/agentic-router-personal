import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import mongoose from "mongoose";
import { MemoryModel, SessionModel, SummaryModel, VectorModel, WorkspaceModel } from "db/client";
import { deleteChat } from "../src/services/chat/store";
import { deleteEntry, listEntries, saveEntry } from "../src/services/memory/entries";
import { dirsFor } from "../src/services/memory/store";
import { EMBED_MODEL, fillVectors, forgetVectors, meaningModel, nearness } from "../src/services/memory/vectors";
import { contextFor } from "../src/services/runs/context";

// A stand-in for Ollama: texts about money point one way, everything else another
let installed = true;
let slow = 0;
const embedded: string[] = [];
const server = Bun.serve({
    port: 0,
    async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/api/tags") return Response.json({ models: installed ? [{ name: EMBED_MODEL, size: 1, digest: "d" }] : [] });
        if (path === "/api/show") return Response.json({ capabilities: ["embedding"] });
        const body = (await req.json()) as { input: string[]; keep_alive: string; options: { num_ctx: number } };
        expect([body.keep_alive, body.options.num_ctx]).toEqual(["5m", 2048]);
        embedded.push(...body.input);
        if (slow) await Bun.sleep(slow);
        const about = (t: string) => (/invoice|rechnung|bill/i.test(t.split("Query: ").at(-1)!) ? [3, 0, 0] : [0, 3, 0]);
        return Response.json({ embeddings: body.input.map((t) => [...about(t), ...Array(1021).fill(0)]) });
    },
});
const realHost = process.env.OLLAMA_HOST;
let workspaceId: string;
beforeAll(async () => {
    process.env.OLLAMA_HOST = `127.0.0.1:${server.port}`;
    await mongoose.connect(`mongodb://127.0.0.1:27098/ar-memory-meaning-${process.pid}`);
    await VectorModel.init();
    workspaceId = String((await WorkspaceModel.create({ path: "/tmp/ar-meaning", name: "p", createdAt: new Date() }))._id);
});
beforeEach(async () => void (await Promise.all([MemoryModel.deleteMany({}), VectorModel.deleteMany({}), SummaryModel.deleteMany({})])));
afterAll(async () => {
    if (realHost === undefined) delete process.env.OLLAMA_HOST;
    else process.env.OLLAMA_HOST = realHost;
    server.stop(true);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
});

const fact = (text: string) => saveEntry({ kind: "fact", scope: "project", workspaceId, text, pinned: false });
const chat = async () => String((await SessionModel.create({ workspace: workspaceId, agent: "claude", threads: { claude: "t" }, told: { claude: new Date(Date.now() + 60_000) } }))._id);
const tell = async (id: string, prompt: string) => {
    forgetVectors();
    return contextFor((await SessionModel.findById(id).lean<any>())!, "claude", prompt, 200_000, { dirs: dirsFor({ id: workspaceId, name: "p" }, id) });
};

// First: nothing has asked yet, so "not installed" isn't answered from memory
test("without the model words decide, and nothing is embedded", async () => {
    installed = false;
    await fact("The invoice totals are rounded per line.");
    await fillVectors(workspaceId);
    expect(await meaningModel()).toBeNull();
    expect(await tell(await chat(), "where are invoice totals rounded?")).toContain("rounded per line");
    expect([embedded.length, await VectorModel.countDocuments()]).toEqual([0, 0]);
    installed = true;
    const real = Date.now;
    Date.now = () => real() + 120_000; // asked again only after a minute
    expect(await meaningModel()).toBe(EMBED_MODEL);
    Date.now = real;
});

test("an item is chosen by meaning, in other words than the prompt's; unrelated words alone don't let it in", async () => {
    await fact("The invoice totals are rounded per line.");
    await fact("The sidebar remembers which project is open.");
    await fillVectors(workspaceId);
    const stored = await VectorModel.find().lean<any[]>();
    expect(stored.map((d) => d.v.buffer.length)).toEqual([2048, 2048]);
    const id = await chat();
    const text = await tell(id, "warum ist die Rechnung um einen Cent falsch?");
    expect(text).toContain("rounded per line");
    expect(text).not.toContain("sidebar");
    expect(embedded.at(-1)).toStartWith("Instruct: ");
    const before = embedded.length;
    expect(await tell(id, "thanks!")).toBe("");
    expect(embedded.length).toBe(before);
});

test("a prompt that can't be embedded within a second is matched by words", async () => {
    await fact("The invoice totals are rounded per line.");
    await fillVectors(workspaceId);
    const id = await chat();
    slow = 1500;
    const started = performance.now();
    expect(await tell(id, "Rechnung falsch")).toBe("");
    expect(performance.now() - started).toBeLessThan(1400);
    expect(await tell(id, "invoice totals are off")).toContain("rounded per line");
    slow = 0;
}, 10_000);

test("an edited text gets a new vector; deleted entries and chats lose theirs", async () => {
    await fact("The invoice totals are rounded per line.");
    const id = await chat();
    await SummaryModel.create({ s: id, w: workspaceId, level: 0, fromN: 1, toN: 1, text: "Fixed the sidebar.", asked: "the sidebar jumps" });
    await fillVectors(workspaceId);
    expect(embedded).toContain("the sidebar jumps\nFixed the sidebar.");
    const [entry] = await listEntries({ workspaceId });
    const hash = async () => (await VectorModel.findOne({ ref: entry!.id }).lean<any>())?.hash;
    const old = await hash();
    await saveEntry({ id: entry!.id, kind: "fact", scope: "project", workspaceId, text: "Totals are rounded once.", pinned: false });
    await fillVectors(workspaceId);
    expect(await hash()).not.toBe(old);
    await deleteEntry(entry!.id);
    expect(await hash()).toBeUndefined();
    await deleteChat(id);
    expect(await VectorModel.countDocuments()).toBe(0);
});

test("messages waiting at once share one load of the vectors; a doubted or older fact is marked", async () => {
    await fact("The invoice totals are rounded per line.");
    await Bun.sleep(5);
    await fact("Every invoice is rounded once, at the end.");
    await fillVectors(workspaceId);
    forgetVectors();
    let loads = 0;
    mongoose.set("debug", (collection: string, method: string) => void (collection === "vectors" && method === "find" && loads++));
    const all = await Promise.all(Array.from({ length: 5 }, () => nearness("how is the invoice rounded?", [workspaceId])));
    mongoose.set("debug", false);
    expect([loads, all.every((n) => n?.size === 2)]).toEqual([1, true]);
    const text = await tell(await chat(), "how is the invoice rounded?");
    expect(text).toContain("rounded once, at the end.\n- The invoice totals are rounded per line. (may be out of date)");
});
