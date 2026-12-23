// What the evals and scale tests share: the goals (tests/GOAL.md), the report format and the test database
export type Row = { metric: string; value: number | string; goal?: string; ok?: boolean };

export const atLeast = (metric: string, value: number, goal: number, unit = "%"): Row => ({ metric, value: `${value}${unit}`, goal: `≥ ${goal}${unit}`, ok: value >= goal });
export const atMost = (metric: string, value: number, goal: number, unit = ""): Row => ({ metric, value: `${value}${unit}`, goal: `≤ ${goal}${unit}`, ok: value <= goal });
export const info = (metric: string, value: number | string): Row => ({ metric, value });

export const table = (rows: Row[]) =>
    ["| metric | result | goal | |", "|---|---|---|---|", ...rows.map((r) => `| ${r.metric} | ${r.value} | ${r.goal ?? ""} | ${r.ok === undefined ? "" : r.ok ? "ok" : "**MISSED**"} |`)].join("\n");

export const percent = (part: number, all: number) => (all ? Math.round((100 * part) / all) : 100);
export const quantile = (values: number[], q: number) => {
    const s = [...values].sort((a, b) => a - b);
    return Math.round((s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0) * 10) / 10;
};

// A part that can't run yet (the function it tests isn't there) says so and is not counted as passed
export const SKIPPED = 3;

// Prints the report and ends the process: 0 all goals met, 1 a goal missed, SKIPPED if something couldn't be checked
export function finish(title: string, rows: Row[], notes: string[] = [], partly = false): never {
    console.log([`## ${title}`, "", table(rows), ...(notes.length ? ["", ...notes] : [])].join("\n"));
    process.exit(rows.some((r) => r.ok === false) ? 1 : partly ? SKIPPED : 0);
}
export function skip(title: string, why: string): never {
    console.log(`## ${title}\n\nNOT RUN: ${why}`);
    process.exit(SKIPPED);
}
