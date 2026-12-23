// An old chat's arrays with their damaged items made whole, the same on every run, so a chat converts instead of staying closed.
// The notes say what was done, never what a message holds.

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const DAMAGED = "This message was damaged and couldn't be read.";

export type OldMessage = { id: string; role: "user" | "assistant"; payload: any; extra?: Record<string, unknown> };
export type Renumbered = { from: number; task: any };

// idStem: the start of an id made for a message that had none, from its place
export function repair(conversation: unknown, tasks: unknown, idStem = "repaired") {
    if (conversation != null && !Array.isArray(conversation)) throw new Error("its messages are not a list");
    if (tasks != null && !Array.isArray(tasks)) throw new Error("its tasks are not a list");
    const notes: string[] = [];

    const list: any[] = (tasks as any[] | null) ?? [];
    const whole = list.filter(isObject).map((t: any) => {
        const { _id, s, ...rest } = t;
        return rest as any;
    });
    if (whole.length < list.length) notes.push(`${list.length - whole.length} empty task(s) left out`);
    const valid = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0;
    let free = whole.reduce((max, t) => (valid(t.n) ? Math.max(max, t.n) : max), 0);
    const taken = new Set<number>();
    const renumbered: Renumbered[] = [];
    const numbered = whole.map((t) => {
        if (valid(t.n) && !taken.has(t.n)) {
            taken.add(t.n);
            return t;
        }
        const task = { ...t, n: ++free };
        notes.push(`a second task ${String(t.n)} became task ${task.n}`);
        if (valid(t.n)) renumbered.push({ from: t.n, task });
        return task;
    });

    const ids = new Set<string>();
    const messages: OldMessage[] = ((conversation as any[] | null) ?? []).map((raw, i) => {
        const at = i + 1;
        const { id, role, payload, ...extra } = isObject(raw) ? (raw as Record<string, any>) : ({} as Record<string, any>);
        let mid = typeof id === "string" && id ? id : `${idStem}-${at}`;
        if (mid !== id) notes.push(`message ${at} had no id`);
        if (ids.has(mid)) {
            mid = `${mid}-${at}`;
            notes.push(`message ${at} repeated an id`);
        }
        ids.add(mid);
        const sound = isObject(payload) && typeof payload.message === "string";
        const who = role === "user" || role === "assistant" ? role : "assistant";
        if (!sound || who !== role) notes.push(`message ${at} was damaged`);
        return {
            id: mid,
            role: who,
            payload: sound ? payload : { ...(isObject(payload) && payload), message: DAMAGED, ...(who === "assistant" && { type: "error" }) },
            ...(Object.keys(extra).length && { extra }),
        };
    });
    return { messages, tasks: numbered, renumbered, notes };
}
