// What must not leave the app, in one place: secrets on their way to a provider or a file, and addresses or commands
// that came from somewhere else than the user.

const SECRETS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\b(sk|rk|pk)-[\w-]{16,}|\b(gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|xox[abprs]-[\w-]{10,}|hf_\w{20,}|npm_[A-Za-z0-9]{30,}|[sr]k_(live|test)_\w{10,})/g,
    /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g, // a signed token
    /(?<=:\/\/[^\s/:@"']+:)[^\s/@"']+(?=@)/g, // the password in an address
    /(?<=\bbearer\s+)[\w.~+/-]{20,}/gi,
    // NAME=value and NAME: value, unless the value only says where it comes from
    /(?<=(password|passwd|passwort|pwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[=:]\s*["']?)(?!process\.env|import\.meta|Bun\.env|os\.environ|string\b|[<${•*])[^\s"',;]{6,}/gi,
    // "the password is hunter22": only a value with a digit or a sign, or a quoted one, or every "the token is missing" would count
    /(?<=\b(password|passwd|passwort|contraseña|passphrase|pwd|secret|token|api[ _-]?key)\s+(is|ist|es)(:\s*|\s+)["'`]?)(?:(?<=["'`])[^\s"'`]{4,}|(?=[^\s"'`,;]*[\d!@#$%^&*])[^\s"'`,;]{4,})/gi,
    /\b(?=[\w+=-]*[a-z])(?=[\w+=-]*[A-Z])(?=[\w+=-]*\d)[\w+=-]{32,}/g, // long and random
    // "the wifi password of the office is bluehorsebattery": a value of one word that ends the sentence
    /(?<=\b(password|passwort|contraseña|passphrase)\s+(of|for|to|on|für|von|vom|de|del|para)\b[\p{L} ]{0,30}\b(is|ist|es)\s+["'`]?)[^\s"'`,;.]{8,}(?=["'`]?\s*([.,;!]|$))/giu,
];
export const redact = (text: string) => SECRETS.reduce((t, re) => t.replace(re, "•••"), text);

// Stricter, for what is kept as memory: there a doubt is enough to refuse (a long hex string may be a commit, so
// text that is only passed on keeps it)
const DOUBTFUL = [/(passw(or)?d|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?[^\s"'<>{}$•]{4,}/i, /\b[0-9a-f]{32,}\b/i];
export const looksSecret = (text: string) => redact(text) !== text || DOUBTFUL.some((re) => re.test(text));

// A web address, host or IP; this computer is not one. File names with other endings stay
const ADDRESS = /\bhttps?:\/\/(?!localhost\b|127\.0\.0\.1)[^\s"'`<>()\]]+|\bwww\.[\w.-]+|(?<![\w./-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|ai|example|co|cloud|xyz|info|biz|ru|cn|de|uk|us|internal)\b(?:[/:][^\s"'`<>()\]]*)?(?!\.?[\w-])|\b(?!127\.|0\.0\.)(?:\d{1,3}\.){3}\d{1,3}\b/gi;
// Commands that fetch, send, install or destroy; a project's own scripts are none of these
const FETCHES = /\b(curl|wget|ssh|scp|sudo|eval|npx|bunx|chmod|chown)\s+[^\s`"']+|\brm\s+-\w*[rf]|\b(npm|pnpm|yarn|bun|pip|uv|brew|cargo)\s+(add|install|i|publish)\s+[^\s`"'-][^\s`"']*|\bgit\s+(remote|push|clone)\s+[^\s`"']*[:/][^\s`"']*|\bdocker\s+(run|push|pull)\s+[^\s`"']+/gi;

const flat = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
const plain = (part: string) => flat(part).replace(/[.,;:!?]+$/, "");
// Has an address or such a command that isn't in what the user typed
export const risky = (text: string, typed: string) => [ADDRESS, FETCHES].some((re) => (text.match(re) ?? []).some((part) => !flat(typed).includes(plain(part))));
export const unlinked = (text: string, typed: string) => text.replace(ADDRESS, (part) => (flat(typed).includes(plain(part)) ? part : "(address left out)"));
