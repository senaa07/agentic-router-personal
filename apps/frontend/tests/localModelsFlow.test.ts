import { expect, test } from "bun:test";
import type { LocalModelsState, ModelDownload } from "commons/types";
import { downloadReports, emptySearch, mergeDownload, searchHeard, searchSent, sizesFor, switchHeard, timeLeft } from "../src/localModelsFlow";

const dl = (name: string, more: Partial<ModelDownload> = {}): ModelDownload => ({ name, repo: "a/b", tag: "Q4", status: "running", done: 0, ...more });
const state = (downloads: ModelDownload[], installed: string[] = []): LocalModelsState => ({
    ollama: { running: true },
    memory: 0,
    downloads,
    installed: installed.map((name) => ({ name, size: 1, capabilities: [], chat: true })),
});

test("progress is merged by name", () => {
    const s = mergeDownload(mergeDownload(state([dl("x")]), dl("x", { done: 5 })), dl("y"));
    expect(s.downloads.map((d) => [d.name, d.done])).toEqual([["x", 5], ["y", 0]]);
});

test("finished and failed downloads are reported once; removed ones are not", () => {
    const before = state([dl("x"), dl("y"), dl("z")]);
    const after = state([dl("y", { status: "failed", error: "disk" })], ["x"]);
    expect(downloadReports(before, after).map((r) => [r.name, r.ok])).toEqual([["x", true], ["y", false]]);
    expect(downloadReports(after, after)).toEqual([]);
    expect(downloadReports(null, after)).toEqual([]);
});

test("time left", () => {
    expect(timeLeft({ total: 100, done: 40, speed: 2 })).toBe("30 s left");
    expect(timeLeft({ total: 7200, done: 0, speed: 1 })).toBe("2 h 0 min left");
    expect(timeLeft({ total: 100, done: 40, speed: 0 })).toBe("");
    expect(timeLeft({ done: 40, speed: 2 })).toBe("");
});

test("context sizes stop at the model's maximum", () => {
    expect(sizesFor(40_000)).toEqual([8192, 16384, 32768]);
    expect(sizesFor(40_000, true)).toEqual([16384, 32768]);
});

test("an old search answer changes nothing; Load more adds", () => {
    const answer = (requestId: string, repo: string) => ({ type: "model-search" as const, requestId, payload: { models: [{ repo } as never], next: "n" } });
    let s = searchSent(searchSent(emptySearch, "1", false), "2", false);
    expect(searchHeard(s, answer("1", "old/model"))).toBe(s);
    s = searchHeard(s, answer("2", "a/b"));
    s = searchHeard(searchSent(s, "3", true), answer("3", "c/d"));
    expect(s.models.map((m) => m.repo)).toEqual(["a/b", "c/d"]);
});

test("the model is set only when this tab's switch happened", () => {
    const p = { id: "sw1", agent: "local" as const, model: "qwen" };
    const updated = (requestId: string | undefined) => ({ type: "session-updated" as const, requestId, payload: { id: "s", agent: "local" as const, tasks: [], canRedo: false } });
    expect(switchHeard(p, updated(undefined))).toEqual({ pending: p });
    expect(switchHeard(p, updated("sw1"))).toEqual({ pending: null, set: p });
    expect(switchHeard(p, { type: "error", requestId: "sw1", payload: { message: "busy" } })).toEqual({ pending: null });
});
