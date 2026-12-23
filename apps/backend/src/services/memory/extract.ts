// What a small model makes of a few finished tasks: memory entries and one-line summaries.
// Contract only for now; see docs/superpowers/specs/2026-12-22-scale-and-memory-design.md
import type { MemoryKind, MemoryScope } from "commons/types";

export type Turn = { n: number; agent: string; status: string; prompt: string; reply: string; files: string[] };
export type Known = { id: string; kind: MemoryKind; scope: MemoryScope; key?: string; text: string; saidBy: "user" | "agent" };
export type MemoryOp =
    | { op: "add"; kind: MemoryKind; scope: MemoryScope; key?: string; text: string; saidBy: "user" | "agent"; n: number }
    | { op: "replace"; id: string; text: string; saidBy: "user" | "agent"; n: number }
    | { op: "remove"; id: string; saidBy: "user" | "agent"; n: number };
export type Extracted = { ops: MemoryOp[]; summaries: { n: number; text: string }[]; model: string; ms: number };

// The model that will be used, or null if there is none
export async function memoryModel(): Promise<string | null> {
    return null;
}
// Throws if there is no model or its answer can't be used; the caller keeps the turns and tries again later
export async function extract(_input: { known: Known[]; turns: Turn[] }, _signal: AbortSignal): Promise<Extracted> {
    throw new Error("No model for the memory yet.");
}
// Several summaries into one paragraph
export async function condense(_texts: string[], _signal: AbortSignal): Promise<string> {
    throw new Error("No model for the memory yet.");
}
