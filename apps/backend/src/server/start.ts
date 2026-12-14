import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import { originAllowed } from "../middleware/origin";
import { openTab } from "./connection";
import { sendInit } from "./init";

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

export function startSockets(): Promise<void[]> {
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
                    const tab = openTab(ws);

                    ws.on("close", () => {
                        console.log("User disconnected");
                    });

                    void sendInit(tab);
                });
            }),
    );
    return Promise.all(listening);
}
