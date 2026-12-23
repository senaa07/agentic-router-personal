// What a step changed, when several chats work in one project at once.
// ponytail: in-memory, so it only works with a single backend process
import { basename, dirname, join, relative, resolve } from "node:path";
import type { FileChange } from "commons/types";
import { realPath } from "../../adapters/index";
import { compose, diff, entryAt, snapshot, type Repo } from "./history";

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
        // user or another chat, so the next step starts from here. late: the tool may already be writing.
        async before(id: string, late = false): Promise<void> {
            const mark = ++clock;
            const now = await snapshot(repo);
            if (late || running.size) for (const f of await diff(repo, prev, now)) unsure.add(f.path);
            else [prev, since] = [now, mark];
            running.add(id);
        },
        // paths: what an edit tool wrote (as the agent named them, inside the work tree). Without them, everything that differs.
        // known: false if nobody looked before the tool ran, so any of it may be someone else's.
        async step(id: string | undefined, named?: string[]): Promise<StepChange> {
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
                files = (await diff(repo, before, after)).filter((f) => paths.includes(f.path));
                files = files.map((f) => (!known || unsure.has(f.path) ? { ...f, shared: true as const } : f));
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
