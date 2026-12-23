import WebSocket from "ws";
import type { OutgoingMessageType } from "commons/types";
import { databaseReady } from "../lib/database";
import { errorKind } from "../lib/errors";
import type { Client } from "../lib/client";
import { handleIncomingMessage } from "../api/router";
import { addTab, broadcast, removeTab } from "./tabs";

const MAX_WAITING = 8 * 1024 * 1024; // bytes not yet taken by the tab

// One tab
export class Tab implements Client {
    private socket: WebSocket;

    constructor(socket: WebSocket) {
        this.socket = socket;
    }

    // Until the first state is sent (see release), messages wait here so they can't be overtaken by an older init
    private held: OutgoingMessageType[] | null = [];

    // Sends the opening state, then whatever came in while it was being read
    release(first?: OutgoingMessageType) {
        const queued = this.held ?? [];
        this.held = null;
        if (first) this.send(first);
        for (const m of queued) this.send(m);
    }

    // The socket closed
    close() {
        removeTab(this);
    }

    broadcast(m: OutgoingMessageType) {
        broadcast(m);
    }

    // To every open tab but this one: it gets the same message as the answer to its own request
    broadcastOthers(m: OutgoingMessageType) {
        broadcast(m, this);
    }

    async send(payload: OutgoingMessageType) {
        // The client may disconnect mid agent run; the result is still saved to the db
        if (this.held) return void this.held.push(payload);
        if (this.socket.readyState !== WebSocket.OPEN) return;
        // A tab that doesn't keep up would hold every later message in memory: it reconnects and reads the state again
        if (this.socket.bufferedAmount > MAX_WAITING) return void this.socket.terminate();
        this.socket.send(JSON.stringify(payload));
    }
}

// A socket connected: counts as a tab, and its messages are handled
export function openTab(socket: WebSocket): Tab {
    const tab = new Tab(socket);
    addTab(tab);

    // Register handlers before any await so early client messages aren't dropped
    socket.on("message", async (msg) => {
        let parsedMessage: any;
        try {
            parsedMessage = JSON.parse(msg.toString());
        } catch {
            tab.send({
                type: "error",
                payload: { message: "Request wasn't valid JSON." },
            });
            return;
        }
        // Optional: the answer and any error for this message carry it back
        const requestId = typeof parsedMessage?.requestId === "string" ? parsedMessage.requestId.slice(0, 60) : undefined;
        try {
            await databaseReady;
            const responsePayload =
                await handleIncomingMessage(parsedMessage, tab);

            tab.send(requestId ? { ...responsePayload, requestId } : responsePayload);
        } catch (e) {
            // Not the message or the error text: they can hold API keys and tokens
            console.error(`Failed to handle ${typeof parsedMessage?.type === "string" ? parsedMessage.type.slice(0, 40) : "a message"}: ${errorKind(e)}`);
            // sessionId lets the UI clear that session's "Working..." state
            const sessionId = parsedMessage?.payload?.sessionId;
            tab.send({
                type: "error",
                payload: {
                    message: e instanceof Error ? e.message : String(e),
                    sessionId:
                        typeof sessionId === "string"
                            ? sessionId
                            : undefined,
                },
                ...(requestId && { requestId }),
            });
        }
    });

    socket.on("close", () => {
        tab.close();
    });

    return tab;
}
