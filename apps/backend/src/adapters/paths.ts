import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

// Canonical real path: resolves ~, "..", symlinks and (on macOS) letter case, so none
// of them can be used to escape. A path that doesn't exist yet (a file about to be
// written) is resolved through its nearest existing parent.
export async function realPath(p: string): Promise<string> {
    const abs = resolve(p.replace(/^~(?=$|\/)/, homedir()));
    try {
        return await realpath(abs);
    } catch {
        const parent = dirname(abs);
        return parent === abs
            ? abs
            : join(await realPath(parent), basename(abs));
    }
}

export const isInside = (root: string, p: string) =>
    p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
