// How long the app's own work takes, for /metrics and the tests. In memory: the last 1,000 of each
const LAST = 1000;
const samples = new Map<string, number[]>();
const counts = new Map<string, number>();

export function record(name: string, ms: number) {
    const list = samples.get(name) ?? [];
    if (!samples.has(name)) samples.set(name, list);
    const n = counts.get(name) ?? 0;
    list[n % LAST] = ms;
    counts.set(name, n + 1);
}
export async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
    const t = performance.now();
    try {
        return await work();
    } finally {
        record(name, performance.now() - t);
    }
}
export const metrics = () =>
    [...samples].map(([name, list]) => {
        const s = [...list].sort((a, b) => a - b);
        const at = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
        return { name, count: counts.get(name)!, p50: at(0.5), p95: at(0.95), max: at(1) };
    });
