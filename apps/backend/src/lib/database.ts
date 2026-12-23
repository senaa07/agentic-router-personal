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
