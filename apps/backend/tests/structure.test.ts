import { test, expect } from "bun:test";
import { Glob } from "bun";
import { dirname, join, relative } from "node:path";

// A layer imports only from itself or from layers further right. `import type` and packages don't count.
const LAYERS = ["server", "api", "middleware", "services", "adapters", "lib"];
// The one exception: Codex builds its plugin copy when it runs
const ALLOWED: [string, string][] = [
    ["adapters", "services/settings/"],
    ["adapters", "services/marketplace/plugins/codexCopy.ts"],
];
const SRC = join(import.meta.dir, "../src");

const graph = new Map<string, string[]>();
const ts = new Bun.Transpiler({ loader: "ts" }); // leaves out imports that are only types
for (const file of new Glob("**/*.ts").scanSync(SRC)) {
    const code = await Bun.file(join(SRC, file)).text();
    const local = ts.scanImports(code).filter((i) => i.path.startsWith("."));
    graph.set(file, local.map((i) => relative(SRC, Bun.resolveSync(i.path, join(SRC, dirname(file))))));
}
const layer = (file: string) => LAYERS.indexOf(file.split("/")[0]!);

test("imports go in one direction", () => {
    expect([...graph.keys()].filter((f) => layer(f) < 0)).toEqual([]); // a folder that is no layer
    const wrong = [];
    for (const [from, tos] of graph) {
        for (const to of tos) {
            const ok = layer(to) >= layer(from) || ALLOWED.some(([l, p]) => from.startsWith(l + "/") && to.startsWith(p));
            if (!ok) wrong.push(`${from} -> ${to}`);
        }
    }
    expect(wrong).toEqual([]);
});

test("no import cycles", () => {
    const state = new Map<string, "open" | "done">();
    const visit = (file: string, path: string[]) => {
        if (state.get(file) === "done") return;
        if (state.get(file) === "open") throw new Error(`Import cycle: ${[...path.slice(path.indexOf(file)), file].join(" -> ")}`);
        state.set(file, "open");
        for (const to of graph.get(file) ?? []) visit(to, [...path, file]);
        state.set(file, "done");
    };
    for (const file of graph.keys()) visit(file, []);
});
