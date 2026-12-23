// What a step changed, when several chats work in one project at once.
// ponytail: in-memory, so it only works with a single backend process
import { lstat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { FileChange } from "commons/types";
import { realPath } from "../../adapters/index";
import { compose, diff, entryAt, snapshot, type Repo } from "./history";
import { unpatch, type Patch } from "./patch";

type Edit = { at: number; chat: string; path: string; after: string };
type Project = { running: Set<object>; ended: { at: number; chat: string }[]; edits: Edit[] };

const projects = new Map<string, Project>(); // by snapshot repository
let clock = 0;

export type StepChange = { before: string; after: string; files: (FileChange & { shared?: true })[] };

// As git names it. The parent is resolved, not the file: an edited symlink is recorded as itself
const inTree = async (repo: Repo, path: string) => {
    const full = resolve(repo.workTree, path);
    return relative(repo.workTree, join(await realPath(dirname(full)), basename(full)));
};

// How long a tool may have been writing before its start is heard of
const HEARD_WITHIN = 1000;
// When a path last changed; a deleted one: when its folder did
const changedAt = async (repo: Repo, path: string): Promise<number> => {
    for (let at = path; ; at = dirname(at)) {
        const st = await lstat(join(repo.workTree, at)).catch(() => null);
        if (st || at === ".") return st?.mtimeMs ?? Date.now();
    }
};

// One per run, made right after its base snapshot. end() when the run is over.
export function recorder(repo: Repo, chat: string, base: string) {
    const project = projects.get(repo.dir) ?? { running: new Set<object>(), ended: [], edits: [] };
    projects.set(repo.dir, project);
    const run = { chat };
    project.running.add(run);
    let prev = base;
    let since = ++clock;
    const running = new Set<string>(); // ids of our tools between before() and step()
    const unsure = new Set<string>(); // paths that changed when it can't be told whose doing it was

    return {
        busy: () => running.size > 0,
        // Right before a tool that can change files. With none of ours at work, whatever differs now was done by the
        // user or another chat, so the next step starts from here.
        // late: the tool may already be writing. What differs and was written just now is taken for the tool's; what was
        // written before that isn't: left out if the tool is about to patch that very file, else unsure.
        async before(id: string, late = false, named?: string[]): Promise<void> {
            const mark = ++clock;
            const heard = Date.now();
            const now = await snapshot(repo);
            const differs = late || running.size ? (await diff(repo, prev, now)).map((f) => f.path) : [];
            if (running.size) for (const path of differs) unsure.add(path);
            else if (!late) [prev, since] = [now, mark];
            else {
                const paths = new Set(await Promise.all((named ?? []).map((p) => inTree(repo, p))));
                const theirs = [];
                for (const path of differs) if ((await changedAt(repo, path)) < heard - HEARD_WITHIN) theirs.push(path);
                const absorbed = theirs.filter((path) => paths.has(path));
                if (absorbed.length) prev = await compose(repo, prev, await Promise.all(absorbed.map(async (path) => ({ path, entry: await entryAt(repo, now, path) }))));
                for (const path of theirs) if (!paths.has(path)) unsure.add(path);
            }
            running.add(id);
        },
        // paths: what an edit tool wrote (as the agent named them, inside the work tree). Without them, everything that differs.
        // known: false if nobody looked before the tool ran, so any of it may be someone else's.
        // ungated: an agent nobody could hold before the tool; patches: what it says its edit did, where it says so
        async step(id: string | undefined, named?: string[], ungated?: { patches?: Patch[] }): Promise<StepChange> {
            const known = (id !== undefined && running.delete(id)) || (id === undefined && running.size > 0);
            const paths = named?.length ? await Promise.all(named.map((p) => inTree(repo, p))) : undefined;
            const mark = ++clock;
            const after = await snapshot(repo);
            const others = project.edits.filter((e) => e.chat !== chat && e.at > since);
            let before = prev;
            let files: StepChange["files"];
            if (paths) {
                // Another chat edited a file of ours since our last snapshot: our change starts from what it left
                const theirs = new Map(others.filter((e) => paths.includes(e.path)).map((e) => [e.path, e.after]));
                if (theirs.size) {
                    const sets = await Promise.all([...theirs].map(async ([path, commit]) => ({ path, entry: await entryAt(repo, commit, path) })));
                    before = await compose(repo, prev, sets);
                }
                const doubt = new Set(paths.filter((p) => (ungated ? false : !known || unsure.has(p))));
                if (ungated) {
                    const active = [...project.running].some((r) => (r as typeof run).chat !== chat) || project.ended.some((r) => r.chat !== chat && r.at > since);
                    const sets = [];
                    for (const patch of ungated.patches ?? []) {
                        const path = await inTree(repo, patch.path);
                        const moved = patch.movedTo ? await inTree(repo, patch.movedTo) : undefined;
                        const start = await unpatch(repo, await entryAt(repo, after, moved ?? path), patch);
                        if (!start) doubt.add(path).add(moved ?? path);
                        else {
                            sets.push({ path, entry: start.before });
                            if (moved) sets.push({ path: moved, entry: null });
                        }
                    }
                    // Without the patch there is only who else was around
                    const told = new Set(sets.map((s) => s.path));
                    if (active) for (const path of paths) if (!told.has(path)) doubt.add(path);
                    if (sets.length) before = await compose(repo, before, sets);
                }
                files = (await diff(repo, before, after)).filter((f) => paths.includes(f.path));
                files = files.map((f) => (doubt.has(f.path) ? { ...f, shared: true as const } : f));
                for (const path of paths) unsure.delete(path);
                project.edits.push(...paths.map((path) => ({ at: ++clock, chat, path, after })));
            } else {
                const taken = new Set(others.map((e) => e.path));
                const active = [...project.running].some((r) => (r as typeof run).chat !== chat) || project.ended.some((r) => r.chat !== chat && r.at > since);
                files = (await diff(repo, prev, after)).filter((f) => !taken.has(f.path)).map((f) => (active || !known || unsure.has(f.path) ? { ...f, shared: true as const } : f));
            }
            // While others of ours are at work, only an edit's own files move on: the rest is still to be recorded
            prev = paths && running.size ? await compose(repo, prev, await Promise.all(paths.map(async (path) => ({ path, entry: await entryAt(repo, after, path) })))) : after;
            since = mark;
            for (const f of files) unsure.delete(f.path);
            return { before, after, files };
        },
        end() {
            if (!project.running.delete(run)) return;
            project.ended.push({ at: ++clock, chat });
            if (!project.running.size) projects.delete(repo.dir); // nobody left to tell apart
        },
    };
}
