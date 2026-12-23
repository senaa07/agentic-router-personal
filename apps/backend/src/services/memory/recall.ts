// What of the memory and of earlier tasks fits a prompt. Words only: no model, no vectors.
import { ChatTaskModel, SessionModel, SummaryModel } from "db/client";

// English, German and Spanish words that say nothing, and the ones every request to a coding agent has
const STOP = new Set(`a an the and or but if so to of in on at by for with from as is are was were be been it its this that these those i me my we our you your he she they them there here
what which who how why when where can could would should will shall may might must do does did done not no yes now then also too just only more most some any all very please thanks
use used using make makes add adds fix fixes change changes update get set new file files code run work works need needs want like thing again still one two into out up down over about
der die das den dem des ein eine einen einem einer und oder aber wenn dann ist sind war bitte mit von zu auf im am an aus bei nach vor fur nicht kein keine ich du er sie es wir ihr mein dein
auch nur noch schon mal doch wie was wo warum mache machen neue neuen datei
el la los las un una unos unas y o pero si de del al en con por para que como cuando donde es son esta este estos no ya muy mas tambien mi tu su se lo le haz hacer archivo nuevo`.split(/\s+/));

const ENDINGS = /(ations?|ungen|ando|iendo|ados?|idos?|ing|ung|ern|ed|es|en|er|as|os|s|e|a|o)$/;
const stem = (w: string) => (w.length > 3 ? w.replace(ENDINGS, (end) => (w.length - end.length >= 3 ? "" : end)) : w);

// term -> weight. A file name, path, command flag or identifier is one term that counts most, and its parts count as words
export function terms(text: string): Map<string, number> {
    const found = new Map<string, number>();
    for (const raw of text.match(/[\p{L}\p{M}\p{N}_./\\-]+/gu) ?? []) {
        const whole = raw.replace(/^[./\\-]+|[./\\-]+$/g, "");
        if (!whole) continue;
        const name = /[_./\\]|\p{Ll}\p{Lu}|\p{L}\p{N}|\p{N}{3,}/u.test(whole);
        if (name) found.set(whole.toLowerCase(), 3);
        for (const part of whole.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[\s_./\\-]+/)) {
            const word = part.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
            if (word.length < 2 || STOP.has(word)) continue;
            const key = stem(word);
            if (!found.has(key)) found.set(key, 1);
        }
    }
    return found;
}

// What to look for. A prompt that says little ("continue", "yes do it") borrows the words of what the chat was about,
// which count less than its own
export function asking(prompt: string, context = ""): Map<string, number> {
    const asked = terms(prompt);
    if (asked.size < 2) for (const [term, weight] of terms(context)) if (!asked.has(term)) asked.set(term, weight / 2);
    return asked;
}

// The items that fit the prompt, best first; among equals in the order given. A weak match is left out: wrong context
// costs more than none
export function rank<T extends { text: string }>(prompt: string | Map<string, number>, items: T[], termsOf: (item: T) => Map<string, number> = (i) => terms(i.text)): T[] {
    const asked = typeof prompt === "string" ? terms(prompt) : prompt;
    if (!asked.size || !items.length) return [];
    const matches = items.map((item) => {
        const own = termsOf(item);
        return [...asked.keys()].filter((t) => own.has(t));
    });
    const df = new Map<string, number>();
    for (const found of matches) for (const t of found) df.set(t, (df.get(t) ?? 0) + 1);
    const n = items.length;
    const rare = (t: string) => df.get(t)! <= Math.max(2, n * 0.1);
    const fits = (found: string[]) =>
        // a name or command, two words of which one isn't everywhere, or one word hardly anything else has
        found.some((t) => asked.get(t)! > 1 && rare(t)) ||
        (found.length >= 2 && found.some(rare)) ||
        found.some((t) => t.length >= 4 && df.get(t)! <= Math.max(1, n * 0.01));
    return matches
        .map((found, i) => ({ item: items[i]!, fits: fits(found), score: found.reduce((sum, t) => sum + asked.get(t)! * Math.log(1 + n / df.get(t)!), 0) }))
        .filter((m) => m.fits)
        .sort((a, b) => b.score - a.score)
        .map((m) => m.item);
}

export const UNDONE = "(undone) ";

const NEWEST = 5000; // task summaries of one project that are looked at
const SHOWN = 8;

// A summary's project is filled in here, the first time it is looked for: the writer only knows its chat
async function fillWorkspaces(): Promise<void> {
    const chats: any[] = await SummaryModel.distinct("s", { w: null, level: 0 });
    if (!chats.length) return;
    const sessions = await SessionModel.find({ _id: { $in: chats } }).select("workspace").lean<any[]>();
    const project = new Map(sessions.map((d) => [String(d._id), d.workspace]));
    for (const s of chats) {
        const w = project.get(String(s));
        if (w) await SummaryModel.updateMany({ s, level: 0 }, { w }); // else left of a chat that is gone: never matched
    }
}

// Splitting text is the slow part with thousands of summaries
const known = new Map<string, { text: string; terms: Map<string, number> }>();
function termsOf(d: any) {
    const id = String(d._id);
    let hit = known.get(id);
    if (hit?.text !== d.text) {
        if (known.size >= 4 * NEWEST) known.clear();
        known.set(id, (hit = { text: d.text, terms: terms(d.text) }));
    }
    return hit!.terms;
}

export type Related = { id: string; line: string };

// Earlier tasks of the project that fit the prompt, best first. skip: a task the provider knows of
export async function related(a: { workspaceId: string; asked: Map<string, number>; skip: (d: { id: string; sessionId: string; n: number }) => boolean }): Promise<Related[]> {
    if (!a.asked.size) return [];
    await fillWorkspaces();
    const summaries = await SummaryModel.find({ w: a.workspaceId, level: 0 }).sort({ at: -1 }).limit(NEWEST).select("s fromN text at").lean<any[]>();
    const open = summaries.filter((d) => !d.text.startsWith(UNDONE) && !a.skip({ id: String(d._id), sessionId: String(d.s), n: d.fromN }));
    const best = rank(a.asked, open, termsOf).slice(0, SHOWN);
    if (!best.length) return [];
    const chats = await SessionModel.find({ _id: { $in: best.map((d) => d.s) }, workspace: a.workspaceId }).select("name title").lean<any[]>();
    const tasks = await ChatTaskModel.find({ $or: best.map((d) => ({ s: d.s, n: d.fromN })) }).select("s n agent status").lean<any[]>();
    return best.flatMap((d) => {
        const chat = chats.find((c) => String(c._id) === String(d.s));
        const task = tasks.find((t) => String(t.s) === String(d.s) && t.n === d.fromN);
        if (!chat || task?.status === "undone") return [];
        const name = String(chat.name || chat.title || "unnamed").replace(/\s+/g, " ").slice(0, 60);
        const who = [task?.agent, d.at && new Date(d.at).toISOString().slice(0, 10)].filter(Boolean).join(", ");
        return [{ id: String(d._id), line: `- Chat "${name}", task ${d.fromN} (${who}): ${d.text.replace(/\s+/g, " ")}` }];
    });
}
