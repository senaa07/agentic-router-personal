// What must not leave the app, in one place: secrets on their way to a provider or a file, and addresses or commands
// that came from somewhere else than the user.
// Whole answers go through these on the app's only thread: no open-ended \s* or \s+ (and nothing that can start again at
// every character), or a long run of spaces freezes the app.

const SECRETS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    /\b(sk|rk|pk)-[\w-]{16,}|\b(gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|xox[abprs]-[\w-]{10,}|hf_\w{20,}|npm_[A-Za-z0-9]{30,}|[sr]k_(live|test)_\w{10,})/g,
    /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/g, // a signed token
    /(?<=:\/\/[^\s/:@"']+:)[^\s/@"']+(?=@)/g, // the password in an address
    /(?<=\bbearer\s{1,4})[\w.~+/-]{20,}/gi,
    /(?<=\bauthorization["']?\s{0,4}:\s{0,4}["']?basic\s{1,4})[\w+/=]{6,}/gi,
    /(?<=\bhooks\.slack\.com\/services\/)[\w/]+/g,
    // NAME=value and NAME: value, unless the value only says where it comes from
    /(?<=(password|passwd|passwort|pwd|db_pass|\bpw|secret|token|api[_-]?key|access[_-]?key)["']?\s{0,4}[=:]\s{0,4}["']?)(?!process\.env|import\.meta|Bun\.env|os\.environ|string\b|[<${•*])[^\s"',;]{6,}/gi,
    // "the password is hunter22": only a value with a digit or a sign, or a quoted one, or every "the token is missing" would count
    /(?<=\b(password|passwd|passwort|contraseña|passphrase|pwd|secret|token|api[ _-]?key)\s{1,4}(is|ist|es)(:\s{0,4}|\s{1,4})["'`]?)(?:(?<=["'`])[^\s"'`]{4,}|(?=[^\s"'`,;]*[\d!@#$%^&*])[^\s"'`,;]{4,})/gi,
    /(?<![\w+=-])(?=[\w+=-]*[a-z])(?=[\w+=-]*[A-Z])(?=[\w+=-]*\d)[\w+=-]{32,}/g, // long and random
    // "the wifi password of the office is bluehorsebattery": a value of one word that ends the sentence
    /(?<=\b(password|passwort|contraseña|passphrase)\s{1,4}(of|for|to|on|für|von|vom|de|del|para)\b[\p{L} ]{0,30}\b(is|ist|es)\s{1,4}["'`]?)[^\s"'`,;.]{8,}(?=["'`]?\s{0,4}([.,;!]|$))/giu,
];
export const redact = (text: string) => SECRETS.reduce((t, re) => t.replace(re, "•••"), text);

// Stricter, for what is kept as memory: there a doubt is enough to refuse (a long hex string may be a commit, so
// text that is only passed on keeps it)
const DOUBTFUL = [/(passw(or)?d|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key)["']?\s{0,4}[:=]\s{0,4}["']?[^\s"'<>{}$•]{4,}/i, /\b[0-9a-f]{32,}\b/i];
export const looksSecret = (text: string) => redact(text) !== text || DOUBTFUL.some((re) => re.test(text));

// A web address, host or IP; this computer is not one. File names with other endings stay
const ADDRESS = /\b(?:https?|ftp|wss?):\/\/(?!localhost\b|127\.0\.0\.1)[^\s"'`<>()\]]+|\bwww\.[\w.-]+|(?<![\w./-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|ai|example|co|cloud|xyz|info|biz|ru|cn|de|uk|us|me|tech|site|online|top|internal)\b(?:[/:][^\s"'`<>()\]]*)?(?!\.?[\w-])|\b(?!127\.|0\.0\.)(?:\d{1,3}\.){3}\d{1,3}\b/gi;
// Commands that fetch, send, install or destroy; a project's own scripts are none of these
const FETCHES = /\b(curl|wget|ssh|scp|sudo|eval|npx|bunx|chmod|chown)\s+[^\s`"']+|\brm\s+-\w*[rf]|\b(npm|pnpm|yarn|bun|pip|uv|brew|cargo)\s+(add|install|i|publish|dlx|x)\s+[^\s`"'-][^\s`"']*|\bgit\s+(remote|push|clone)\s+[^\s`"']*[:/][^\s`"']*|\bgo\s+install\s+[^\s`"']+|\bgit\s+config\s+[^\s`"']+|\bdocker\s+(run|push|pull)\s+[^\s`"']+/gi;

const flat = (text: string) => text.toLowerCase().replace(/\s+/g, " ");
const plain = (part: string) => flat(part).replace(/(?<![.,;:!?])[.,;:!?]+$/, "");
// Piped into a shell or an interpreter: run unseen
export const PIPED = /\|\s{0,4}(sudo\s{1,4})?([^\s|]{0,200}\/)?((ba|z|da|k)?sh|python3?|node|perl|ruby)\b|\$\(\s{0,4}(curl|wget)\b/i;
// Has an address or such a command that isn't in what the user typed
export const risky = (text: string, typed: string) => {
    const own = flat(typed);
    return [ADDRESS, FETCHES].some((re) => (text.match(re) ?? []).some((part) => !own.includes(plain(part))));
};
export const unlinked = (text: string, typed: string) => {
    const own = flat(typed);
    return text.replace(ADDRESS, (part) => (own.includes(plain(part)) ? part : "(address left out)"));
};
