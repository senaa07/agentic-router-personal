import type { IntegrationConfig } from "commons/types";

// Hides what may be a secret in a server's own words before they reach the browser. Always mask first and cut afterwards.

const DOTS = "•••";
const decode = (s: string) => s.replace(/(%[0-9a-f]{2})+/gi, (x) => {
    try {
        return decodeURIComponent(x);
    } catch {
        return x; // not an encoded text: stays as it is
    }
});

// A value and the parts of it that are secret by themselves: lines, long words, what follows "Bearer ", "=" or a JSON key,
// and an address's user, password, query values and long path parts
function pieces(v: string): string[] {
    const out = [v, ...v.split(/\s+/).filter((w) => w.length >= 8)];
    const scheme = v.match(/^[\w-]+:? +(\S.*)$/);
    if (scheme) out.push(scheme[1]!);
    if (v.includes("=")) out.push(v.slice(v.indexOf("=") + 1));
    for (const m of v.matchAll(/=([^\s;&"']+)/g)) out.push(m[1]!);
    for (const m of v.matchAll(/:\s*"((?:[^"\\]|\\.)+)"/g)) out.push(m[1]!.replace(/\\n/g, "\n").replace(/\\(.)/g, "$1"));
    for (const m of v.matchAll(/:\/\/(\S+)@/g)) out.push(m[1]!, m[1]!.split(":")[0]!, m[1]!.slice(m[1]!.indexOf(":") + 1));
    for (const m of v.matchAll(/:\/\/[^\s/]+\/([^\s?#]+)/g)) out.push(...m[1]!.split("/").filter((p) => p.length >= 8));
    return [...out, ...out.map(decode)].flatMap((p) => [p, ...p.split(/\r?\n|\\n/)]).map((p) => p.trim()).filter(Boolean);
}

// The same text as it may be printed: escaped, URL-encoded, as hex, or as base64 (also in the middle of a longer base64 text)
function forms(s: string): string[] {
    if (s.length < 4) return [s];
    const url = encodeURIComponent(s.toWellFormed());
    const strict = url.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
    const b64 = [0, 1, 2].map((o) => Buffer.concat([Buffer.alloc(o), Buffer.from(s)]).toString("base64").slice(Math.ceil((o * 4) / 3), Math.floor(((o + Buffer.byteLength(s)) * 4) / 3)));
    return [s, JSON.stringify(s).slice(1, -1), url, strict, strict.replace(/%20/g, "+"), Buffer.from(s).toString("hex"), ...b64, ...b64.map((b) => b.replace(/\+/g, "-").replace(/\//g, "_"))];
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const SECRET_NAME = /key|token|secret|passw|passphrase|pwd|credential|auth|url|uri|dsn/i;

// What was typed (env and header values, arguments, the address, `typed`), and what the server inherits from the app
function secretsOf(c: IntegrationConfig, typed: string[]) {
    const args = c.kind === "stdio" ? (c.args ?? []).filter((a) => !/^(--[\w-]+|-\w)$/.test(a)) : [];
    const env = Object.entries(process.env).flatMap(([k, v]) => (v && v.length >= 4 && !/^(true|false|null)$/i.test(v) && (SECRET_NAME.test(k) || /:\/\/\S+@/.test(v)) ? [v] : []));
    const own = c.kind === "plugin" ? [] : c.kind === "stdio" ? Object.values(c.env ?? {}) : [c.url, ...Object.values(c.headers ?? {})];
    const plain = /^([\w.@:=-]+(\/[\w.@:=-]+)+|[\w.-]+(@|==)(\d[\w.-]*|latest))$/; // a package or a relative path, as an argument
    // loose: a part of it that is left over may be a part of a secret (not so for paths, packages and whole addresses)
    const loose = (p: string) => !p.includes("://") && !/^[./~@]/.test(p);
    return [
        ...args.flatMap(pieces).map((p) => ({ p, loose: loose(p) && !plain.test(p) })),
        ...[...own, ...typed, ...env].flatMap(pieces).map((p) => ({ p, loose: loose(p) })),
    ];
}

// The last `max` characters with every secret hidden, or null if a part of one may still be in there (printed cut off,
// wrapped, or encoded some other way): then nothing of the text may be shown.
export function mask(text: string, c: IntegrationConfig, typed: string[], max: number): string | null {
    const secrets = secretsOf(c, typed);
    let out = text;
    const all = [...new Set(secrets.flatMap((s) => forms(s.p)))].sort((a, b) => b.length - a.length);
    for (const s of all) {
        const re = s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
        // A very short value only where it stands alone, or it would hide half of every word
        out = out.replace(new RegExp(s.length < 4 ? `(?<![\\p{L}\\p{N}])${re}(?![\\p{L}\\p{N}])` : re, "giu"), DOTS);
    }
    out = out.slice(-max);
    const left = [squash(out), squash(decode(out.replace(/\+/g, " ")))];
    const parts = new Set(left.flatMap((l) => Array.from({ length: Math.max(0, l.length - 7) }, (_, i) => l.slice(i, i + 8))));
    for (const s of secrets) {
        if (!s.loose) continue;
        for (const f of forms(s.p).map(squash)) {
            if (f.length >= 6 && f.length < 8 && left.some((l) => l.includes(f))) return null;
            for (let i = 0; i + 8 <= f.length; i++) if (parts.has(f.slice(i, i + 8))) return null;
        }
    }
    return out;
}
