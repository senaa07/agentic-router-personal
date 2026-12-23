import type { OutgoingMessageType } from "commons/types";

// What a handler or service can say to the tabs: to the tab that asked, to every tab, to every tab but that one
export type Client = {
    send(m: OutgoingMessageType): void;
    broadcast(m: OutgoingMessageType): void;
    broadcastOthers(m: OutgoingMessageType): void;
};
