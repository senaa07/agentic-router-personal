import { resolve } from "node:path";
import { realpath } from "node:fs/promises";
import type { OutgoingMessageType } from "commons/types";
import { WorkspaceModel } from "db/client";
import type { RunIntegration } from "../../adapters/index";
import { projectKey, removeStrayCursorDirs, syncCursor } from "./cursorConfig";
import { resolveRun } from "../marketplace/resolve";
import { errorKind } from "../../lib/errors";

type Announce = (m: OutgoingMessageType) => void;
type CursorStatus = Extract<OutgoingMessageType, { type: "cursor-status" }>;
// Disk calls get a time limit: a stuck folder must not hold anything else
const realPath = (p: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((res) => (timer = setTimeout(() => res(resolve(p)), 5_000)));
    return Promise.race([realpath(p).catch(() => resolve(p)), late]).finally(() => clearTimeout(timer));
};

// What each project's tabs were last told, for tabs that connect later
const lastCursor = new Map<string, CursorStatus>();
export const cursorStatuses = () => [...lastCursor.values()];

// Projects on the same folder share one Cursor file, so they are synced together with whatever any of them
// has switched on. `leaving`: this project is being deleted and no longer counts. If any project of the folder
// can't be read, the file is left alone and that is reported (nothing is removed on a guess).
async function syncCursorOnce(me: { path: string }, id: string, real: string, announce: Announce, leaving: boolean) {
    const all = await WorkspaceModel.find().select("path cursorServers");
    if (leaving) lastCursor.delete(id); // a deleted project keeps no status
    const group: typeof all = [];
    for (const w of all) if ((await realPath(w.path)) === real) group.push(w);
    const live = group.filter((w) => !(leaving && String(w._id) === id));
    const send = (list: typeof group, r: Omit<CursorStatus["payload"], "workspaceId">) =>
        list.forEach((w) => {
            const m: CursorStatus = { type: "cursor-status", payload: { workspaceId: String(w._id), ...r } };
            if (!(leaving && String(w._id) === id)) lastCursor.set(String(w._id), m);
            announce(m);
        });
    const servers = new Map<string, RunIntegration>();
    const oauth = new Set<string>();
    const extra: CursorStatus["payload"]["problems"] = [];
    const before = [...new Set(group.flatMap((w) => w.cursorServers))];
    for (const w of live) {
        try {
            const r = await resolveRun(w._id, false);
            for (const s of r.integrations) if (!servers.has(s.name)) servers.set(s.name, s);
            r.oauth.forEach((n) => oauth.add(n));
            r.unfilled.forEach((n) => extra.push({ server: n, text: "It still needs values, so it wasn't written to Cursor." }));
        } catch (e) {
            console.error(`Cursor sync: a project's servers couldn't be read: ${errorKind(e)}`);
            return send(live, { written: before, problems: [{ text: "A project on this folder couldn't be read, so Cursor's file was left as it is." }], envVars: [] });
        }
    }
    const setAll = (names: string[]) => WorkspaceModel.updateMany({ _id: { $in: live.map((w) => w._id) } }, { cursorServers: names });
    // The names go on record before the file is touched, so a crash in between leaves entries the app still knows as its own
    await setAll([...new Set([...before, ...[...servers.values()].filter((r) => r.config.kind !== "plugin").map((r) => r.name)])]);
    const r = await syncCursor({ id: projectKey(real), path: me.path, cursorServers: before }, [...servers.values()], oauth, { extra, drop: !live.length, paths: live.map((w) => w.path) });
    await setAll(r.written);
    send(leaving && r.problems.length ? group : live, r);
}

// One queue per real folder, so a stuck folder stops only its own projects, and a call made for a project
// meanwhile makes it go round again with the latest state. Never throws: a Cursor problem must not fail an
// install, a switch or a run. Callers that hold a project don't wait for it, so a slow disk never keeps one busy.
const cursorChains = new Map<string, Promise<unknown>>();
async function cursorTurn(id: string, announce: Announce, leaving: boolean) {
    const me = await WorkspaceModel.findById(id).select("path");
    if (!me) return;
    const real = await realPath(me.path);
    // A sync queued for a project that has been deleted since ends at once when its turn comes
    const run = (cursorChains.get(real) ?? Promise.resolve()).then(() => (!leaving && deletedProjects.has(id) ? undefined : syncCursorOnce(me, id, real, announce, leaving)));
    const tail = run.catch(() => {});
    cursorChains.set(real, tail);
    void tail.then(() => cursorChains.get(real) === tail && cursorChains.delete(real));
    await run;
}
const cursorJobs = new Map<string, { again: boolean; leaving: boolean; done: Promise<void> }>();
export function syncCursorFor(workspaceId: unknown, announce: Announce, leaving = false): Promise<void> {
    const id = String(workspaceId);
    const running = cursorJobs.get(id);
    if (running) {
        running.again = true;
        running.leaving ||= leaving;
        return running.done;
    }
    const job = { again: false, leaving, done: Promise.resolve() };
    cursorJobs.set(id, job);
    job.done = (async () => {
        do {
            job.again = false;
            await cursorTurn(id, announce, job.leaving).catch((e) => console.error(`Cursor sync failed: ${errorKind(e)}`));
        } while (job.again);
        cursorJobs.delete(id);
    })();
    return job.done;
}

// Before a project is deleted: its entries and env files go too (what can't be removed is reported)
const deletedProjects = new Set<string>();
export const dropCursor = (w: { _id: unknown }, announce: Announce = () => {}) => {
    const id = String(w._id);
    deletedProjects.add(id);
    return syncCursorFor(id, announce, true).finally(() => deletedProjects.delete(id));
};

// At startup (not waited for): repairs what a crash left half-done, and removes folders no project owns
export async function syncAllCursor(announce: Announce) {
    const all = await WorkspaceModel.find().select("path cursorServers integrations");
    const keep = new Set<string>();
    for (const w of all) keep.add(projectKey(await realPath(w.path)));
    await Promise.all(all.filter((w) => w.cursorServers.length || w.integrations.length).map((w) => syncCursorFor(w._id, announce)));
    await removeStrayCursorDirs(keep, new Set(all.map((w) => w.path)));
}
