import type { IncomingMessgageType, Session, ToolUse, PermissionRequest, Usage } from "commons/types";
import { toast } from "sonner";
import { useEffect, useState } from "react";

export function sessionLabel(s: Session) {
    if (s.name) return s.name;
    return s.messages[0]?.role === "user"
        ? s.messages[0].payload.message
        : "New session";
}

// Typed send. When disconnected it tells the user instead of throwing; returns whether it was sent
export function send(socket: WebSocket | null, msg: IncomingMessgageType): boolean {
    if (socket?.readyState !== WebSocket.OPEN) {
        toast.error(
            "Not connected to the server. Try again once it reconnects.",
        );
        return false;
    }
    socket.send(JSON.stringify(msg));
    return true;
}

const compact = new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 1,
});

export const fmtTokens = (n: number) => compact.format(n);

export const fmtDuration = (ms: number) => {
    if (ms < 1000) return `${ms}ms`;
    const s = ms / 1000;
    return s < 60
        ? `${s.toFixed(1)}s`
        : `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
};

export const fmtCost = (usd: number) =>
    usd === 0 ? "$0" : `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

// Everything sent to the model: uncached input + cache read + cache write
export const inputTotal = (u: Usage) =>
    u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens;

export const inputBreakdown = (u: Usage) =>
    `${u.inputTokens.toLocaleString()} new · ${u.cacheReadTokens.toLocaleString()} cache read · ${u.cacheCreationTokens.toLocaleString()} cache write`;

export type LiveRun = {
    tools: ToolUse[];
    text: string;
    stopping: boolean;
    approvals: PermissionRequest[]; // tool calls waiting for Approve/Deny
};

export const NEW_RUN: LiveRun = {
    tools: [],
    text: "",
    stopping: false,
    approvals: [],
};

export type EditMode = "default" | "acceptEdits" | "plan";

// What the modes mean for an agent that can't ask before each change (Codex's sandbox modes)
export const NO_ASK_MODE_DESCRIPTIONS: Record<EditMode, string> = {
    default: "",
    acceptEdits:
        "Changes and commands run without asking, sandboxed to the workspace",
    plan: "Read-only: can look around and plan, can't change anything",
};

export const EDIT_MODES: { value: EditMode; label: string; description: string }[] = [
    {
        value: "default",
        label: "Ask before edits",
        description: "Approve each file change and command",
    },
    {
        value: "acceptEdits",
        label: "Auto-accept edits",
        description: "File changes run; commands still ask",
    },
    {
        value: "plan",
        label: "Plan only",
        description: "No changes; approve the plan to start",
    },
];

// useState that survives reloads. Storage can be blocked (private mode), so it falls back silently.
export function useStored<T>(key: string, initial: T) {
    const [value, setValue] = useState<T>(() => {
        try {
            const saved = localStorage.getItem(key);
            return saved === null ? initial : (JSON.parse(saved) as T);
        } catch {
            return initial;
        }
    });
    useEffect(() => {
        try {
            localStorage.setItem(key, JSON.stringify(value));
        } catch {}
    }, [key, value]);
    return [value, setValue] as const;
}

export type Prompt = { id: string; name: string; body: string };

export const initials = (name: string) =>
    name
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join("") || "?";

export type SettingsSection =
    "profile" | "providers" | "defaults" | "local" | "limits" | "appearance";
