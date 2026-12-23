import { afterAll, expect, mock, test } from "bun:test";
import type { ChatMessage, OutgoingMessageType, SessionInfo } from "commons/types";
import { installDom } from "./fakeDom";

// The real page parts; only Markdown is replaced, by one that counts
const drawn = new Map<string, number>();
mock.module("react-markdown", () => ({
    default: ({ children }: { children: string }) => {
        drawn.set(children, (drawn.get(children) ?? 0) + 1);
        return children;
    },
}));

const dom = installDom();
afterAll(() => dom.restore());

test("200 messages, 100 streamed pieces and 50 typed characters draw no old answer again", async () => {
    const { act, createElement, useReducer } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { Conversation } = await import("../src/Conversation");
    const { emptyState, reduce } = await import("../src/chatState");
    const { AppContext } = await import("../src/context/AppContext");

    const info: SessionInfo = { id: "a", agent: "claude", canRedo: false, count: 200, totals: { responses: 100, durationMs: 1, inputTokens: 1, outputTokens: 1 }, updatedAt: "", running: true, waiting: false };
    const messages: ChatMessage[] = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, seq: i + 1, at: "", role: i % 2 ? "assistant" : "user", payload: { message: `text ${i}` } }));
    const events: OutgoingMessageType[] = [
        { type: "init", workspaces: [{ id: "w", name: "w", path: "/w", integrations: [], sessions: [info] }] },
        { type: "session-page", payload: { session: info, messages, tasks: [], hasOlder: true, hasNewer: false, at: "latest", live: { text: "", tools: [], approvals: [], stopping: false, startedAt: "" } } },
    ];
    const initial = events.reduce((s, data) => reduce(s, { type: "server", data }), emptyState());

    let server!: (data: OutgoingMessageType) => void;
    const nothing = () => {};
    const stay = { more: nothing, openNewest: nothing, jump: nothing, sendMessage: () => true, heard: nothing };
    function Page() {
        const [state, dispatch] = useReducer(reduce, initial);
        server = (data) => dispatch({ type: "server", data });
        return createElement(Conversation, { sessionId: "a", chats: { ...stay, state, dispatch }, models: {}, modelFor: {}, mode: "default", setMode: nothing, requestSwitch: nothing });
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    const context = { workspaces: initial.projects, socket: null, connected: false, agents: [], skillLists: {}, skillAgents: {}, models: {}, local: { state: null, errors: {}, refresh: nothing, send: nothing, warm: nothing, heard: nothing }, chooseModel: nothing };
    await act(async () => root.render(createElement(AppContext.Provider, { value: context as any }, createElement(Page))));
    const answers = () => [...drawn].filter(([text]) => text.startsWith("text "));
    expect(answers().length).toBe(100);
    drawn.clear();

    for (let i = 0, at = 0; i < 100; at += `w${i} `.length, i++) await act(async () => server({ type: "text-delta", payload: { sessionId: "a", text: `w${i} `, at } }));
    expect(drawn.size).toBe(100); // the running reply, once per piece
    expect(answers()).toEqual([]);

    const box = (container as any).all().find((e: any) => e.attributes.id === "composer");
    const props = () => box[Object.keys(box).find((k) => k.startsWith("__reactProps$"))!];
    drawn.clear();
    for (let i = 1; i <= 50; i++) await act(async () => props().onChange({ target: { value: "x".repeat(i) } }));
    expect(props().value).toBe("x".repeat(50));
    expect(drawn.size).toBe(0); // typing draws no Markdown at all, the running reply's neither

    await act(async () => root.unmount());
}, 20_000);

test("a model with no usable version says why", async () => {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { DownloadBox } = await import("../src/Discover");
    const { AppContext } = await import("../src/context/AppContext");

    const text = (n: any): string => (n.childNodes.length ? n.childNodes.map(text).join("") : (n.nodeValue ?? ""));
    const shown = async (files: object[]) => {
        const container = document.createElement("div");
        const root = createRoot(container);
        const context = { local: { state: null, errors: {} }, chooseModel: () => {} };
        await act(async () => root.render(createElement(AppContext.Provider, { value: context as any }, createElement(DownloadBox, { details: { files } as any }))));
        const out = text(container);
        await act(async () => root.unmount());
        return out;
    };
    const split = "Split into several files, which Ollama can't download.";
    const named = "Ollama can't download a file with this name.";
    const file = (tag: string, unsupported: string) => ({ tag, file: `${tag}.gguf`, unsupported });

    expect(await shown([])).toBe("This repository has no GGUF files that can be used.");
    expect(await shown([file("Q4", split), file("Q8", split)])).toBe(
        "No version can be downloaded: split into several files, which Ollama can't download. Look for another upload of this model whose versions are single files.",
    );
    expect(await shown([file("Q4", split), file("a b", named), file("Q8", split)])).toBe(
        "No version can be downloaded: split into several files, which Ollama can't download; Ollama can't download a file with this name. Look for another upload of this model whose versions are single files.",
    );
});
