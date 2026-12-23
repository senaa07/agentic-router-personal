// Which local model keeps the memory, and one request to it that answers in a given JSON shape
import { installedModels, ollama, sameModel, type Installed } from "../../lib/ollama";

// Measured with tests/evals/memory.ts (see tests/GOAL.md), best first. Another model is only used if it is asked for by name
export const VERIFIED_MODELS = ["qwen3.5:9b"];
// The same for every request: another size would load the model again
export const NUM_CTX = 16_384;
const TIMEOUT = 180_000; // loading included

async function pick(): Promise<Installed | undefined> {
    const installed = await installedModels().catch(() => []); // Ollama not running: there is no model
    const wanted = process.env.MEMORY_MODEL?.trim();
    for (const name of wanted ? [wanted] : VERIFIED_MODELS) {
        const found = installed.find((m) => m.chat && sameModel(m.name, name));
        if (found) return found;
    }
}

// The model that will be used, or null if there is none
export const memoryModel = async (): Promise<string | null> => (await pick())?.name ?? null;

export type Ask = (a: { system: string; user: string; schema: object; maxTokens: number }) => Promise<string>;

// The model is picked once for all the requests of one job
export async function openModel(signal: AbortSignal): Promise<{ model: string; ask: Ask }> {
    const found = await pick();
    if (!found) throw new Error("No model for the memory yet.");
    const ask: Ask = async ({ system, user, schema, maxTokens }) => {
        const res = await ollama("/api/chat", {
            body: {
                model: found.name,
                messages: [{ role: "system", content: system }, { role: "user", content: user }],
                format: schema,
                stream: false,
                ...(found.capabilities.includes("thinking") && { think: false }),
                keep_alive: "5m",
                options: { temperature: 0, num_ctx: NUM_CTX, num_predict: maxTokens },
            },
            signal,
            timeout: TIMEOUT,
        });
        return ((await res.json()) as { message?: { content?: string } }).message?.content ?? "";
    };
    return { model: found.name, ask };
}
