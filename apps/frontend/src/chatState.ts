import type { ChatMessage, IncomingMessgageType, LiveState, Message, OutgoingMessageType, PermissionRequest, SessionInfo, Task, ToolUse, Workspace } from "commons/types";

// Everything the page knows about chats, changed only by reduce()

export const MAX_LOADED = 400; // messages kept per chat
export const MAX_CHATS = 5; // chats whose messages are kept

export type Project = Omit<Workspace, "sessions"> & { sessions: SessionInfo[]; next?: string };
export type LiveRun = {
    tools: ToolUse[];
    text: string;
    stopping: boolean;
    approvals: PermissionRequest[]; // tool calls waiting for Approve/Deny
    gap?: boolean; // some text was missed: ask for the newest page again
};
export const NEW_RUN: LiveRun = { tools: [], text: "", stopping: false, approvals: [] };

// seq is missing on what arrived live: the server numbers it only in pages
export type Row = Message & { seq?: number; n?: number; at?: string };
export type Chat = {
    messages: Row[];
    tasks: Task[]; // by n
    hasOlder: boolean;
    hasNewer: boolean; // the newest page isn't loaded: nothing new is glued on
    stale?: boolean; // after a reconnect: read the newest page again
    fetching?: boolean; // an older or newer page was asked for
    failed?: string; // why a page was refused: not asked for again by itself
};
export type AddMessage = Extract<IncomingMessgageType, { type: "add-message" }>["payload"];
// ready: the run ended well, send it
export type Queued = { payload: AddMessage; ready?: boolean };
export type Send = { payload: AddMessage; failed?: string };

export type ChatState = {
    projects: Project[];
    extra: Record<string, SessionInfo>; // rows of opened chats that no project lists yet (found by search)
    chats: Record<string, Chat>;
    recent: string[]; // ids of `chats`, the last opened first
    runs: Record<string, LiveRun>;
    // Chats whose newest page was asked for: what happened meanwhile, which the page may not hold
    loading: Record<string, { messages: Row[]; ended: boolean; started: boolean }>;
    queue: Record<string, Queued>;
    sends: Record<string, Send>; // by requestId, until message-added confirms them
};

export const emptyState = (queue: Record<string, Queued> = {}): ChatState => ({ projects: [], extra: {}, chats: {}, recent: [], runs: {}, loading: {}, queue, sends: {} });

export type Action =
    | { type: "server"; data: OutgoingMessageType }
    | { type: "opening"; sessionId: string } // the newest page was asked for
    | { type: "seen"; sessionId: string }
    | { type: "jump"; sessionId: string } // a page around an old message is on its way
    | { type: "fetching"; sessionId: string }
    | { type: "sending"; requestId: string; payload: AddMessage }
    | { type: "drop-send"; requestId: string }
    | { type: "queue"; sessionId: string; payload?: AddMessage }
    | { type: "queue-ready"; sessionId: string };

const without = <T>(o: Record<string, T>, ...keys: string[]) => {
    const copy = { ...o };
    for (const k of keys) delete copy[k];
    return copy;
};

// Older rows are replaced by newer ones with the same id; the order of `into` is kept
export function mergeRows(older: Row[], newer: Row[]): Row[] {
    const ids = new Set(newer.map((m) => m.id));
    return [...older.filter((m) => !ids.has(m.id)), ...newer];
}
export function mergeTasks(tasks: Task[], changed: Task[]): Task[] {
    if (!changed.length) return tasks;
    const byN = new Map(tasks.map((t) => [t.n, t]));
    for (const t of changed) byN.set(t.n, t);
    return [...byN.values()].sort((a, b) => a.n - b.n);
}
// Only the tasks of loaded messages, and the newest one (Redo, the switch dialog)
function keepTasks(tasks: Task[], messages: Row[]): Task[] {
    if (tasks.length <= MAX_LOADED) return tasks;
    const ids = new Set(messages.map((m) => m.id));
    return tasks.filter((t, i) => ids.has(t.messageId) || i === tasks.length - 1);
}
// Cut the far end from where the reader is
function bounded(chat: Chat, keep: "newest" | "oldest"): Chat {
    if (chat.messages.length <= MAX_LOADED) return chat;
    const messages = keep === "newest" ? chat.messages.slice(-MAX_LOADED) : chat.messages.slice(0, MAX_LOADED);
    return { ...chat, messages, tasks: keepTasks(chat.tasks, messages), ...(keep === "newest" ? { hasOlder: true } : { hasNewer: true }) };
}
// `id` first in `recent`; the messages of chats past the fifth are dropped
function touch(state: ChatState, id: string): ChatState {
    const recent = [id, ...state.recent.filter((r) => r !== id)];
    const dropped = recent.splice(MAX_CHATS);
    return { ...state, recent, chats: without(state.chats, ...dropped) };
}

function editRow(projects: Project[], id: string, f: (s: SessionInfo) => SessionInfo): Project[] {
    return projects.map((p) => {
        const i = p.sessions.findIndex((s) => s.id === id);
        if (i < 0) return p;
        const sessions = [...p.sessions];
        sessions[i] = f(sessions[i]!);
        return { ...p, sessions };
    });
}
// Newest first: a chat that just got a message goes to the top
const toTop = (projects: Project[], id: string) =>
    projects.map((p) => {
        const row = p.sessions.find((s) => s.id === id);
        return row && p.sessions[0] !== row ? { ...p, sessions: [row, ...p.sessions.filter((s) => s !== row)] } : p;
    });
export const rowOf = (projects: Project[], id: string | null) => {
    for (const p of projects) {
        const s = p.sessions.find((s) => s.id === id);
        if (s) return s;
    }
};
export const findRow = (state: ChatState, id: string | null) => rowOf(state.projects, id) ?? (id ? state.extra[id] : undefined);
// A chat's row, wherever it is
function setRow(state: ChatState, id: string, f: (s: SessionInfo) => SessionInfo): ChatState {
    const row = state.extra[id];
    return { ...state, projects: editRow(state.projects, id, f), extra: row ? { ...state.extra, [id]: f(row) } : state.extra };
}
// Keeps the order and place of the rows already listed
function addRows(have: SessionInfo[], more: SessionInfo[]): SessionInfo[] {
    const ids = new Set(have.map((s) => s.id));
    return [...have, ...more.filter((s) => !ids.has(s.id))];
}

const fromLive = ({ text, tools, approvals, stopping }: LiveState): LiveRun => ({ text, tools, approvals, stopping });

function editRun(state: ChatState, id: string, f: (run: LiveRun) => LiveRun): ChatState {
    return { ...state, runs: { ...state.runs, [id]: f(state.runs[id] ?? NEW_RUN) } };
}

// `at`: how much text came before this piece. A repeat is dropped; a hole can't be filled here
export function addDelta(run: LiveRun, text: string, at?: number): LiveRun {
    if (run.gap) return run;
    if (at === undefined || at === run.text.length) return { ...run, text: run.text + text };
    if (at > run.text.length) return { ...run, gap: true };
    const rest = text.slice(run.text.length - at);
    return rest ? { ...run, text: run.text + rest } : run;
}

type Page = Extract<OutgoingMessageType, { type: "session-page" }>["payload"];
function addPage(state: ChatState, page: Page): ChatState {
    const { session, at } = page;
    const id = session.id;
    const old = state.chats[id];
    const newest = at === "latest";
    // A page before or after messages that were dropped meanwhile has nowhere to go
    if (!old && (at === "before" || at === "after")) return state;
    let chat: Chat;
    if (at === "before") chat = bounded({ ...old!, messages: mergeRows(page.messages, old!.messages), tasks: mergeTasks(old!.tasks, page.tasks), hasOlder: page.hasOlder, fetching: false, failed: undefined }, "oldest");
    else if (at === "after") chat = bounded({ ...old!, messages: mergeRows(old!.messages, page.messages), tasks: mergeTasks(old!.tasks, page.tasks), hasNewer: page.hasNewer, fetching: false, failed: undefined }, "newest");
    else chat = { messages: page.messages, tasks: mergeTasks([], page.tasks), hasOlder: page.hasOlder, hasNewer: page.hasNewer };

    const loading = newest ? state.loading[id] : undefined;
    if (newest) {
        // Read again (reconnect, gap): what was scrolled up to stays when the page still meets it
        const first = page.messages[0];
        const joint = old && !old.hasNewer && first ? old.messages.findIndex((m) => m.id === first.id) : -1;
        if (joint > 0) chat = bounded({ ...chat, messages: [...old!.messages.slice(0, joint), ...page.messages], tasks: mergeTasks(old!.tasks, page.tasks), hasOlder: old!.hasOlder }, "newest");
        if (loading?.messages.length) chat = bounded({ ...chat, messages: mergeRows(chat.messages, loading.messages.filter((m) => !chat.messages.some((x) => x.id === m.id))) }, "newest");
    }

    const listed = rowOf(state.projects, id);
    let next = touch(setRow({ ...state, chats: { ...state.chats, [id]: chat }, extra: listed ? state.extra : { ...state.extra, [id]: session } }, id, () => session), id);
    if (!newest) return next;
    next = { ...next, loading: without(next.loading, id) };
    // The page's run is where the deltas that follow continue from. One that ended while it was read is over
    if (page.live && !loading?.ended) next = { ...next, runs: { ...next.runs, [id]: fromLive(page.live) } };
    else if (!loading?.started || loading.ended) next = { ...next, runs: without(next.runs, id) };
    // A send that was cut off by a reconnect and did arrive
    const last = page.messages.findLast((m) => m.role === "user")?.payload.message;
    const arrived = Object.entries(next.sends).filter(([, s]) => s.failed && s.payload.sessionId === id && s.payload.message.trim() === last?.trim());
    return arrived.length ? { ...next, sends: without(next.sends, ...arrived.map(([k]) => k)) } : next;
}

// A message that arrived live
function addLive(state: ChatState, id: string, message: Row): ChatState {
    const chat = state.chats[id];
    const loading = state.loading[id];
    let next = state;
    if (chat && !chat.hasNewer && !chat.messages.some((m) => m.id === message.id)) next = { ...next, chats: { ...next.chats, [id]: bounded({ ...chat, messages: [...chat.messages, message] }, "newest") } };
    if (loading) {
        const asked = message.role === "user";
        next = { ...next, loading: { ...next.loading, [id]: { messages: [...loading.messages, message], ended: !asked, started: loading.started || asked } } };
    }
    return next;
}

function server(state: ChatState, data: OutgoingMessageType): ChatState {
    switch (data.type) {
        case "init": {
            // Events of the old connection are lost: runs come back with the newest page, pages are read again
            const sends = Object.fromEntries(Object.entries(state.sends).map(([k, s]) => [k, { ...s, failed: s.failed ?? "The connection dropped before the server confirmed it." }]));
            return {
                ...state,
                // Newest first, so a just-added project shows at the top
                projects: [...data.workspaces].reverse(),
                chats: Object.fromEntries(Object.entries(state.chats).map(([k, c]) => [k, { ...c, stale: true, failed: undefined }])),
                runs: {},
                loading: {},
                sends,
            };
        }
        case "session-page":
            return addPage(state, data.payload);
        case "session-list": {
            const { workspaceId, sessions, next } = data.payload;
            return { ...state, extra: without(state.extra, ...sessions.map((s) => s.id)), projects: state.projects.map((p) => (p.id === workspaceId ? { ...p, sessions: addRows(p.sessions, sessions), next } : p)) };
        }
        case "workspace-created":
            return state.projects.some((p) => p.id === data.payload.id) ? state : { ...state, projects: [{ ...data.payload, integrations: [], sessions: [] }, ...state.projects] };
        case "workspace-updated":
            return { ...state, projects: state.projects.map((p) => (p.id === data.payload.id ? { ...p, integrations: data.payload.integrations } : p)) };
        case "workspace-deleted": {
            const gone = state.projects.find((p) => p.id === data.payload.id)?.sessions.map((s) => s.id) ?? [];
            return { ...forget(state, gone), projects: state.projects.filter((p) => p.id !== data.payload.id) };
        }
        case "session-created": {
            const { id, workspaceId, agent, name } = data.payload;
            const row: SessionInfo = { id, agent, name, canRedo: false, count: 0, totals: { responses: 0, durationMs: 0, inputTokens: 0, outputTokens: 0 }, updatedAt: new Date().toISOString(), running: false, waiting: false };
            return { ...state, projects: state.projects.map((p) => (p.id === workspaceId && !p.sessions.some((s) => s.id === id) ? { ...p, sessions: [row, ...p.sessions] } : p)) };
        }
        case "session-deleted":
            return { ...forget(state, [data.payload.id]), projects: state.projects.map((p) => ({ ...p, sessions: p.sessions.filter((s) => s.id !== data.payload.id) })) };
        case "session-renamed":
            return setRow(state, data.payload.id, (s) => ({ ...s, name: data.payload.name }));
        case "session-tools-updated":
            return setRow(state, data.payload.id, (s) => ({ ...s, skills: data.payload.skills }));
        case "session-updated": {
            const { id, agent, tasks, canRedo, session } = data.payload;
            const chat = state.chats[id];
            // An old page takes changes of its own tasks, not later ones
            const changed = chat?.hasNewer ? tasks.filter((t) => chat.tasks.some((o) => o.n === t.n)) : tasks;
            return {
                ...setRow(state, id, (s) => session ?? { ...s, agent, canRedo }),
                chats: chat ? { ...state.chats, [id]: { ...chat, tasks: mergeTasks(chat.tasks, changed) } } : state.chats,
            };
        }
        case "message-added": {
            const { sessionId: id, message } = data.payload;
            const text = message.payload.message;
            const sent = Object.entries(state.sends).find(([, s]) => !s.failed && s.payload.sessionId === id && s.payload.message.trim() === text.trim());
            const next = addLive(state, id, { ...message, at: new Date().toISOString() });
            const marked = setRow(next, id, (s) => ({ ...s, title: s.title ?? text.slice(0, 120), running: true, updatedAt: new Date().toISOString() }));
            return { ...marked, projects: toTop(marked.projects, id), runs: { ...next.runs, [id]: NEW_RUN }, sends: sent ? without(next.sends, sent[0]) : next.sends };
        }
        case "assistant-message": {
            const { sessionId: id, message } = data.payload;
            const next = addLive(state, id, { ...message, at: new Date().toISOString() });
            const queued = next.queue[id];
            const well = message.role === "assistant" && (message.payload.type ?? "result") === "result";
            return {
                ...setRow(next, id, (s) => ({ ...s, running: false, waiting: false })),
                runs: without(next.runs, id),
                queue: queued && well ? { ...next.queue, [id]: { ...queued, ready: true } } : next.queue,
            };
        }
        case "tool-use":
            return editRun(state, data.payload.sessionId, (r) => ({ ...r, tools: [...r.tools, data.payload.tool] }));
        case "text-delta": {
            const { sessionId, text, at } = data.payload;
            return editRun(state, sessionId, (r) => addDelta(r, text, at));
        }
        case "permission-request": {
            const { sessionId: id, request } = data.payload;
            const next = editRun(state, id, (r) => (r.approvals.some((a) => a.requestId === request.requestId) ? r : { ...r, approvals: [...r.approvals, request] }));
            return setRow(next, id, (s) => ({ ...s, waiting: true, running: true }));
        }
        case "permission-resolved": {
            const { sessionId: id, requestId } = data.payload;
            const next = editRun(state, id, (r) => ({ ...r, approvals: r.approvals.filter((a) => a.requestId !== requestId) }));
            return setRow(next, id, (s) => ({ ...s, waiting: next.runs[id]!.approvals.length > 0 }));
        }
        case "stop-requested":
            return editRun(state, data.payload.sessionId, (r) => ({ ...r, stopping: true }));
        case "error": {
            const { sessionId: id, message, code } = data.payload;
            const request = data.requestId ?? "";
            // A page or a list that failed says nothing about the run
            if (request.startsWith("pg")) {
                if (!id) return state;
                const chat = state.chats[id] ?? { messages: [], tasks: [], hasOlder: false, hasNewer: false };
                return { ...state, loading: without(state.loading, id), chats: { ...state.chats, [id]: { ...chat, fetching: false, stale: false, failed: message } } };
            }
            const send = state.sends[request];
            if (send) {
                // Refused for another provider: the text goes back into the box instead
                const sends = code === "agent-changed" ? without(state.sends, request) : { ...state.sends, [request]: { ...send, failed: message } };
                return { ...state, sends };
            }
            if (!id) return state;
            return { ...setRow(state, id, (s) => ({ ...s, running: false, waiting: false })), runs: without(state.runs, id) };
        }
        default:
            return state;
    }
}

function forget(state: ChatState, ids: string[]): ChatState {
    return {
        ...state,
        chats: without(state.chats, ...ids),
        extra: without(state.extra, ...ids),
        recent: state.recent.filter((r) => !ids.includes(r)),
        runs: without(state.runs, ...ids),
        loading: without(state.loading, ...ids),
        queue: without(state.queue, ...ids),
        sends: without(state.sends, ...Object.keys(state.sends).filter((k) => ids.includes(state.sends[k]!.payload.sessionId))),
    };
}

export function reduce(state: ChatState, action: Action): ChatState {
    switch (action.type) {
        case "server":
            return server(state, action.data);
        case "opening":
            return { ...state, loading: { ...state.loading, [action.sessionId]: { messages: [], ended: false, started: false } } };
        case "seen":
            return state.recent[0] === action.sessionId ? state : touch(state, action.sessionId);
        case "jump":
            return touch({ ...state, chats: { ...state.chats, [action.sessionId]: { messages: [], tasks: [], hasOlder: false, hasNewer: true } } }, action.sessionId);
        case "fetching": {
            const chat = state.chats[action.sessionId];
            return chat ? { ...state, chats: { ...state.chats, [action.sessionId]: { ...chat, fetching: true } } } : state;
        }
        case "sending":
            return { ...state, sends: { ...state.sends, [action.requestId]: { payload: action.payload } } };
        case "drop-send":
            return { ...state, sends: without(state.sends, action.requestId) };
        case "queue":
            return { ...state, queue: action.payload ? { ...state.queue, [action.sessionId]: { payload: action.payload } } : without(state.queue, action.sessionId) };
        case "queue-ready":
            return state.queue[action.sessionId] ? { ...state, queue: { ...state.queue, [action.sessionId]: { ...state.queue[action.sessionId]!, ready: true } } } : state;
    }
}

// Drafts live in the text box, not here: typing must not redraw the page. These keep them over a reload
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export function loadDraft(sessionId: string, store: Store = localStorage): string {
    try {
        return store.getItem(`draft:${sessionId}`) ?? "";
    } catch {
        return ""; // storage can be blocked (private mode)
    }
}
export function saveDraft(sessionId: string, text: string, store: Store = localStorage) {
    try {
        if (text) store.setItem(`draft:${sessionId}`, text);
        else store.removeItem(`draft:${sessionId}`);
    } catch {}
}
