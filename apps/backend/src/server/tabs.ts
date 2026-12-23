import type { OutgoingMessageType } from "commons/types";
import { tabClosed, tabOpened } from "../services/runs/approvals";
import { sendState } from "../services/models/library";
import { onModelUse } from "../lib/running";
import { errorKind } from "../lib/errors";
import type { Tab } from "./connection";

// Every open connection: a run's end and its approval cards go to all of them, not only the tab that started it
// ponytail: in-memory, so it only works with a single backend process
const tabs = new Set<Tab>();

// A tab counts as open from its construction until its socket closes
export function addTab(tab: Tab) {
    tabs.add(tab);
    tabOpened(tabs.size);
}

export function removeTab(tab: Tab) {
    tabs.delete(tab);
    tabClosed(tabs.size);
}

// To every open tab; `except` gets the same message as the answer to its own request
export function broadcast(m: OutgoingMessageType, except?: Tab): void {
    for (const u of tabs) if (u !== except) void u.send(m);
}

// A run with a local model began or ended: what is in use and in memory changed
onModelUse.changed = () => {
    if (tabs.size) void sendState(broadcast).catch((e) => console.error(`Couldn't send the local models: ${errorKind(e)}`));
};
