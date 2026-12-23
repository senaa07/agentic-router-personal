// Logging a thrown error can print its message, which may hold keys or tokens; the kind and the
// stack's "at" lines (no message) are enough to look into
export const errorKind = (e: unknown) => {
    if (!(e instanceof Error)) return typeof e;
    const code = (e as { code?: unknown }).code;
    const where = (e.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 5).join("\n");
    return `${e.name}${code ? ` (${String(code)})` : ""}${where ? `\n${where}` : ""}`;
};
