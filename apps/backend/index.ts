import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import mongoose from "mongoose";
import { migrate } from "db/client";
import { UserManager } from "./src/server/UserManager";
import { recoverTasks } from "./src/services/runs/tasks";
import { originAllowed } from "./src/middleware/origin";
import { syncAllCursor, upgradePlugins } from "./src/services/marketplace/integrations";
import { clearPluginTemp } from "./src/services/marketplace/plugins";
import { markDatabaseFailed, markDatabaseReady } from "./src/lib/database";

const processStart = new Date();

const rejected = new Set<string>();
const options = {
    port: 8080,
    verifyClient: (
        info: { req: IncomingMessage },
        done: (ok: boolean, code?: number, message?: string) => void,
    ) => {
        const origin = info.req.headers.origin;
        if (originAllowed(origin)) return done(true);
        const shown = String(origin).slice(0, 200);
        if (!rejected.has(shown)) {
            rejected.add(shown);
            console.warn(
                `Rejected a connection from origin ${shown}. To allow it, add it to APP_ORIGINS (comma-separated).`,
            );
        }
        done(false, 403, "Forbidden");
    },
};

// Loopback only. `localhost` may resolve to either address, so listen on both.
// ponytail: if the machine has no IPv6 loopback, only 127.0.0.1 is served
const listening = ["127.0.0.1", "::1"].map(
    (host) =>
        new Promise<void>((resolve) => {
            const server = new WebSocketServer({ ...options, host });
            server.on("listening", resolve);
            server.on("error", (e: NodeJS.ErrnoException) => {
                if (host === "::1" && (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT")) {
                    console.warn("No IPv6 loopback (::1); serving 127.0.0.1 only.");
                    return resolve();
                }
                console.error(
                    e.code === "EADDRINUSE"
                        ? `Port ${options.port} is already in use. Is AgenticRouter already running?`
                        : `WebSocket server error on ${host}:`,
                    ...(e.code === "EADDRINUSE" ? [] : [e]),
                );
                process.exit(1);
            });
            server.on("connection", (ws) => {
                UserManager.getInstance().addUser(ws);

                ws.on("close", () => {
                    console.log("User disconnected");
                });
            });
        }),
);

// Only a process that holds the port may touch the database: recovery would otherwise
// mark the running backend's tasks as interrupted. processStart (top of file) is earlier than
// any task this process can start, since runs only start from a connection.
await Promise.all(listening);
await mongoose
    .connect(process.env.DB_URL!)
    .then(() => console.log("MongoDB connected"))
    .then(migrate)
    .then((r) => console.log("Migrations:", r))
    .then(() => recoverTasks(processStart))
    .then((n) => console.log("Interrupted tasks recovered:", n))
    .then(clearPluginTemp) // folders a crash left half-built
    .then(upgradePlugins) // plugins added before the marketplace get their installed copy
    .then(() => void syncAllCursor((m) => UserManager.getInstance().broadcast(m)).catch((e) => console.error("Cursor repair failed:", e))) // repairs what a crash left half-written; not waited for, a stuck disk must not keep the app from starting
    .then(markDatabaseReady)
    .catch((err) => {
        console.error("MongoDB connection/migration error:", err);
        markDatabaseFailed();
    });
