import type { AgentId } from "commons/types";

export const firstLine = (s: string) => s.split("\n")[0] ?? "";

// A damaged document (e.g. threads: null) counts as empty
export const plainObject = (v: unknown): Partial<Record<AgentId, string>> =>
    v && typeof v === "object" && !Array.isArray(v) ? (v as Partial<Record<AgentId, string>>) : {};
