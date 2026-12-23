import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minus, threadTotal } from "../src/adapters/codex";

// The SDK reports the thread's running total: a reply shows only its own share
test("a resumed Codex reply counts only its own tokens", async () => {
    const home = await mkdtemp(join(tmpdir(), "codex-home-"));
    const day = join(home, "sessions/2026/12/14");
    await mkdir(day, { recursive: true });
    const total = (input: number, output: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: input - 100, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } } } });
    await writeFile(join(day, "rollout-2026-12-14T10-00-00-t1.jsonl"), [total(1000, 5), total(2000, 11), JSON.stringify({ type: "response_item" })].join("\n"));

    const before = await threadTotal("t1", home);
    expect(before?.input_tokens).toBe(2000);
    expect(minus({ input_tokens: 3000, cached_input_tokens: 2900, cache_write_input_tokens: 0, output_tokens: 17, reasoning_output_tokens: 0 }, before)).toEqual({ input_tokens: 1000, cached_input_tokens: 1000, cache_write_input_tokens: 0, output_tokens: 6, reasoning_output_tokens: 0 });
    expect(await threadTotal("missing", home)).toBeNull(); // a new thread: the total is the reply's own
});
