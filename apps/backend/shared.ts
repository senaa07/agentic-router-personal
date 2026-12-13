
// Sessions with an agent run in progress -> the controller that stops it. Shared across connections.
// ponytail: in-memory, so it only works with a single backend process
export const runningSessions = new Map<string, AbortController>();

// First validation issue as a readable sentence, e.g. "Invalid add-message request: Message can't be empty"
export function invalid(type: string, error: { issues: { message: string }[] }) {
    return new Error(
        `Invalid ${type} request: ${error.issues[0]?.message ?? "bad payload"}`,
    );
}

// Projects where an undo, redo or integration change is working: no run may start there meanwhile
// ponytail: in-memory, so it only works with a single backend process
export const busyWorkspaces = new Set<string>();

// Logging a thrown error can print its message, which may hold keys or tokens; the kind is enough to look into
export const errorKind = (e: unknown) =>
    e instanceof Error ? `${e.name}${(e as { code?: unknown }).code ? ` (${String((e as { code?: unknown }).code)})` : ""}` : typeof e;

// Resolves once the database is connected and migrated. Tabs may connect before that (the port is
// opened first on purpose), so their first load and their messages wait for it.
let ready!: () => void;
let failed!: (e: Error) => void;
export const databaseReady = new Promise<void>((res, rej) => {
    ready = res;
    failed = rej;
});
databaseReady.catch(() => {}); // each waiter handles it; this keeps it from being reported as unhandled
export const markDatabaseReady = () => ready();
export const markDatabaseFailed = () => failed(new Error("The database isn't available. Check the connection and restart the app."));
