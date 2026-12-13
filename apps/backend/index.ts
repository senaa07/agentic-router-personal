import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import mongoose from "mongoose";
import { migrate } from "db/client";
import { UserManager } from "./UserManager";
import { recoverTasks } from "./tasks";
import { originAllowed } from "./origin";

const processStart = new Date();

mongoose
    .connect(process.env.DB_URL!)
    .then(() => console.log("MongoDB connected"))
    .then(migrate)
    .then((r) => console.log("Migrations:", r))
    .then(() => recoverTasks(processStart))
    .then((n) => console.log("Interrupted tasks recovered:", n))
    .catch((err) => console.error("MongoDB connection/migration error:", err));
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
const servers = [
    new WebSocketServer({ ...options, host: "127.0.0.1" }),
    new WebSocketServer({ ...options, host: "::1" }),
];

for (const server of servers) {
    server.on("error", (e) => console.error("WebSocket server error:", e));
    server.on("connection", (ws) => {
        UserManager.getInstance().addUser(ws);

        ws.on("close", () => {
            console.log("User disconnected");
        });
    });
}
