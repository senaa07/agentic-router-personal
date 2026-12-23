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
const cut = (w: string) => (w.length > 3 ? w.replace(ENDINGS, (end) => (w.length - end.length >= 3 ? "" : end)) : w);
// The plural's s goes first, so "reminders" and "reminder" end up the same
const stem = (w: string) => cut(w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);

// term -> weight. A file name, path, flag or identifier is kept whole as "=name" (3), with and without its path and
// extension; its parts are words that count less than a word of their own (0.5). A plain word is also "=word", so that
// it finds the name it is, not a name it is only part of
export function terms(text: string): Map<string, number> {
    const found = new Map<string, number>();
    const set = (key: string, weight: number) => void (weight > (found.get(key) ?? 0) && found.set(key, weight));
    for (const raw of text.match(/[\p{L}\p{M}\p{N}_./\\-]+/gu) ?? []) {
        const whole = raw.replace(/^[./\\-]+|(?<![./\\-])[./\\-]+$/g, "");
        if (!whole) continue;
        const name = /[_./\\]|\p{Ll}\p{Lu}|\p{L}\p{N}|\p{N}{3,}/u.test(whole);
        const low = whole.toLowerCase();
        const base = low.split(/[/\\]/).at(-1)!;
        if (name) for (const form of [low, base, base.replace(/(?<=.)\.[a-z0-9]{1,5}$/, "")]) set(`=${form}`, 3);
        else if (low.length >= 4 && !STOP.has(low)) set(`=${low}`, 0.1); // not a word of its own: it only meets a name
        for (const part of whole.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").split(/[\s_./\\-]+/)) {
            const word = part.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
            if (word.length < 2 || STOP.has(word)) continue;
            set(stem(word), name ? 0.5 : 1);
        }
    }
    return found;
}

const words = (asked: Map<string, number>) => [...asked.keys()].filter((t) => !t.startsWith("=")).length;
export const saysLittle = (prompt: string) => words(terms(prompt)) < 2;
// Thanks, a greeting or plain agreement and nothing else asks for nothing
const CLOSING = /^(?:(?:thanks?|thx|you|ok(?:ay)?|great|good|nice|cool|perfect|awesome|looks?|sounds|works|it|that|this|so|much|very|hello|hi|hey|bye|yes|yeah|yep|sure|lgtm|danke|dank|dir|schön|super|gut|passt|alles|klar|hallo|ja|gracias|muchas|hola|vale|genial|bien|perfecto)(?![\p{L}\p{N}])[^\p{L}\p{N}]*)+$/iu;

// What to look for. A prompt that says little ("continue", "yes do it") borrows the words of what the chat was about,
// which count less than its own
export function asking(prompt: string, context = ""): Map<string, number> {
    if (CLOSING.test(prompt.trim())) return new Map();
    const asked = terms(prompt);
    if (words(asked) < 2) for (const [term, weight] of terms(context)) if (!asked.has(term)) asked.set(term, weight / 2);
    return asked;
}

// Closeness of meaning (cosine) from which an item fits: unneeded ones reach 0.41 to 0.45 at best one time in ten
const MEANING = 0.45;
// Earlier tasks need more: on the eval the right one is at 0.63 or above, unneeded ones at 0.57 or below
const EARLIER = 0.55; // chosen on the eval's tune split

// The items that fit the prompt, best first; among equals in the order given. A weak match is left out: wrong context
// costs more than none. single: one rare word is enough. near: an item's closeness in meaning, if it has a vector;
// then only that or an exact name lets it in, and other words just help the order
export function rank<T extends { text: string }>(prompt: string | Map<string, number>, items: T[], termsOf: (item: T) => Map<string, number> = (i) => terms(i.text), single = true, near?: (item: T) => number | undefined, from = MEANING): T[] {
    const asked = typeof prompt === "string" ? terms(prompt) : prompt;
    if ((!asked.size && !near) || !items.length) return [];
    const matches = items.map((item) => {
        const own = termsOf(item);
        // "=word" on both sides is just the same word twice
        return { own, found: [...asked.keys()].filter((t) => own.has(t) && !(t.startsWith("=") && own.get(t)! < 1 && asked.get(t)! < 1)) };
    });
    const df = new Map<string, number>();
    for (const m of matches) for (const t of m.found) df.set(t, (df.get(t) ?? 0) + 1);
    const n = items.length;
    const rare = (t: string) => df.get(t)! <= Math.max(2, n * 0.1);
    const named = (found: string[]) => found.some((t) => t.startsWith("=") && rare(t));
    const fits = ({ own, found }: (typeof matches)[number], close?: number) => {
        if (named(found)) return true;
        if (close !== undefined) return close >= from;
        const names = found.filter((t) => t.startsWith("="));
        // the words a name is made of are not further matches beside it
        const inNames = new Set(names.flatMap((t) => [...terms(t.slice(1)).keys()]));
        const plain = found.filter((t) => !t.startsWith("=") && !inNames.has(t));
        return (
            (plain.length >= 2 && plain.some(rare)) ||
            (single && plain.some((t) => t.length >= 4 && own.get(t)! >= 1 && df.get(t)! <= Math.max(1, n * 0.01)))
        );
    };
    return matches
        .map((m, i) => {
            const item = items[i]!;
            const close = near?.(item);
            let score = m.found.reduce((sum, t) => sum + (t.startsWith("=") ? Math.max(asked.get(t)!, m.own.get(t)!) : asked.get(t)!) * Math.log(1 + n / df.get(t)!), 0);
            if (near) score = (close ?? from) + (named(m.found) ? 0.2 : 0) + Math.min(score, 20) / 200;
            return { item, fits: fits(m, close), score };
        })
        .filter((m) => m.fits)
        .sort((a, b) => b.score - a.score)
        .map((m) => m.item);
}

export const UNDONE = "(undone) ";

const NEWEST = 5000; // task summaries of one project that are looked at
const SHOWN = 2; // earlier tasks: a third one was more often noise than help
const SAME = 0.8; // of the words shared: the same work again, told once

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
    const text = d.asked ? `${d.text}\n${d.asked}` : d.text;
    let hit = known.get(id);
    if (hit?.text !== text) {
        if (known.size >= 4 * NEWEST) known.clear();
        known.set(id, (hit = { text, terms: terms(text) }));
    }
    return hit!.terms;
}

// Numbers count: "port 4000" and "port 5000" are not the same news
function alike(a: any, b: any): boolean {
    const [x, y] = [a, b].map((d) => new Set<string>(d.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []));
    const shared = [...x!].filter((w) => y!.has(w)).length;
    return shared >= SAME * (x!.size + y!.size - shared);
}

// The end of an answer no model has read may repeat what a file says to do: found by it, but not told to another chat
const told = (d: any): string => (d.plain ? d.text.split(". Answer ended: ")[0] : d.text);

export type Related = { id: string; line: string };

// Earlier tasks of the project that fit the prompt, best first. skip: a task the provider knows of
export async function related(a: { workspaceId: string; asked: Map<string, number>; near?: Map<string, number>; skip: (d: { id: string; sessionId: string; n: number }) => boolean }): Promise<Related[]> {
    if (!a.asked.size && !a.near) return [];
    await fillWorkspaces();
    const summaries = await SummaryModel.find({ w: a.workspaceId, level: 0 }).sort({ at: -1 }).limit(NEWEST).select("s fromN text asked at plain").lean<any[]>();
    // Older than those: only what an exact file name or identifier in the prompt finds through the text index
    const names = [...a.asked].flatMap(([t, weight]) => (t.startsWith("=") && weight > 1 && !/[./\\]/.test(t) ? [t.slice(1)] : []));
    if (summaries.length === NEWEST && names.length) {
        const older = await SummaryModel.find({ w: a.workspaceId, level: 0, at: { $lte: summaries.at(-1).at }, $text: { $search: names.join(" ") } }).limit(50).select("s fromN text asked at plain").lean<any[]>();
        const have = new Set(summaries.map((d) => String(d._id)));
        summaries.push(...older.filter((d) => !have.has(String(d._id))));
    }
    const open = summaries.filter((d) => !d.text.startsWith(UNDONE) && !a.skip({ id: String(d._id), sessionId: String(d.s), n: d.fromN }));
    const ranked = rank(a.asked, open, termsOf, false, a.near && ((d) => a.near!.get(String(d._id))), EARLIER);
    const best: any[] = [];
    for (const d of ranked) {
        if (best.length === SHOWN) break;
        const twin = best.findIndex((b) => alike(b, d));
        if (twin < 0) best.push(d);
        else if (d.at > best[twin].at) best[twin] = d; // of two alike the newer one is told
    }
    if (!best.length) return [];
    best.sort((x, y) => new Date(y.at).getTime() - new Date(x.at).getTime());
    const chats = await SessionModel.find({ _id: { $in: best.map((d) => d.s) }, workspace: a.workspaceId }).select("name title").lean<any[]>();
    const tasks = await ChatTaskModel.find({ $or: best.map((d) => ({ s: d.s, n: d.fromN })) }).select("s n agent status").lean<any[]>();
    return best.flatMap((d) => {
        const chat = chats.find((c) => String(c._id) === String(d.s));
        const task = tasks.find((t) => String(t.s) === String(d.s) && t.n === d.fromN);
        if (!chat || task?.status === "undone") return [];
        const name = String(chat.name || chat.title || "unnamed").replace(/\s+/g, " ").slice(0, 60);
        const who = [task?.agent, d.at && new Date(d.at).toISOString().slice(0, 10)].filter(Boolean).join(", ");
        return [{ id: String(d._id), line: `- Chat "${name}", task ${d.fromN} (${who}): ${told(d).replace(/\s+/g, " ")}` }];
    });
}
