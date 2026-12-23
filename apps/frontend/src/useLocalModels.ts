import type { IncomingMessgageType, LoadSettings, LocalModelsState, OutgoingMessageType } from "commons/types";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { downloadReports, inMemory, mergeDownload } from "./localModelsFlow";

// Ollama's models and downloads, and loading into memory. App hands every message to `heard`
export function useLocalModels(socket: WebSocket | null, connected: boolean) {
    const [state, setState] = useState<LocalModelsState | null>(null);
    const last = useRef<LocalModelsState | null>(null); // what toasts compare with, outside a render
    const asked = useRef(new Map<string, string>()); // request id of a load -> model
    const [errors, setErrors] = useState<Record<string, string>>({}); // why a model didn't load

    const send = (msg: IncomingMessgageType) => {
        if (socket?.readyState !== WebSocket.OPEN) return void toast.error("Not connected to the server. Try again once it reconnects.");
        socket.send(JSON.stringify(msg));
    };
    const update = (next: LocalModelsState) => {
        // A toast when a download ends, wherever the user is
        for (const r of downloadReports(last.current, next)) (r.ok ? toast.success : toast.error)(r.text, { id: `download-${r.name}` });
        last.current = next;
        setState(next);
    };
    const refresh = () => {
        if (connected) send({ type: "list-local-models", payload: {} });
    };
    // Also after a reconnect, so a download that ended meanwhile is reported
    useEffect(() => {
        asked.current.clear();
        refresh();
    }, [connected]);

    const load = (name: string, settings?: LoadSettings) => {
        const requestId = `ld${Date.now().toString(36)}-${asked.current.size}`;
        asked.current.set(requestId, name);
        setErrors(({ [name]: _, ...rest }) => rest);
        send({ type: "load-model", requestId, payload: { name, settings } });
    };
    return {
        state,
        errors,
        refresh,
        send,
        load,
        // Loads a model that was just chosen, unless it is in memory already or an agent works with a local model:
        // with room for one, Ollama would swap the two between the agent's requests
        warm: (name: string) => {
            const m = last.current?.installed.find((x) => x.name === name);
            if (!inMemory(m) && !m?.loading && !last.current?.installed.some((x) => x.inUse)) load(name);
        },
        heard: (m: OutgoingMessageType) => {
            if (m.type === "local-models") update(m.payload);
            if (m.type === "model-download" && last.current) update(mergeDownload(last.current, m.payload));
            const name = m.requestId && asked.current.get(m.requestId);
            if (!name) return;
            asked.current.delete(m.requestId!);
            if (m.type === "error") setErrors((e) => ({ ...e, [name]: m.payload.message }));
        },
    };
}
export type LocalModels = ReturnType<typeof useLocalModels>;
