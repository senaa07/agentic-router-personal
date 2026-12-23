import mongoose from "mongoose";
import { migrate } from "db/client";
import { startSockets } from "./src/server/start";
import { broadcast } from "./src/server/tabs";
import { recoverTasks } from "./src/services/runs/tasks";
import { pruneSnapshots } from "./src/services/runs/undo";
import { syncAllCursor } from "./src/services/cursor/sync";
import { upgradePlugins } from "./src/services/marketplace/upgrade";
import { clearPluginTemp } from "./src/services/marketplace/plugins/install";
import { markDatabaseFailed, markDatabaseReady } from "./src/lib/database";

const processStart = new Date();
const listening = startSockets();

// Only a process that holds the port may touch the database: recovery would otherwise
// mark the running backend's tasks as interrupted. processStart (top of file) is earlier than
// any task this process can start, since runs only start from a connection.
await listening;
await mongoose
    .connect(process.env.DB_URL!)
    .then(() => console.log("MongoDB connected"))
    .then(migrate)
    .then((r) => console.log("Migrations:", r))
    .then(() => recoverTasks(processStart))
    .then((n) => console.log("Interrupted tasks recovered:", n))
    .then(clearPluginTemp) // folders a crash left half-built
    .then(upgradePlugins) // plugins added before the marketplace get their installed copy
    .then(() => void syncAllCursor((m) => broadcast(m)).catch((e) => console.error("Cursor repair failed:", e))) // repairs what a crash left half-written; not waited for, a stuck disk must not keep the app from starting
    .then(markDatabaseReady)
    .then(() => void pruneSnapshots().catch((e) => console.error("Couldn't drop old snapshots:", e)))
    .catch((err) => {
        console.error("MongoDB connection/migration error:", err);
        markDatabaseFailed();
    });
