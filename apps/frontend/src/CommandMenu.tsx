import { useEffect, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { TriangleAlert } from "lucide-react";
import { COMMANDS, EFFORTS, parseCommand, refusedHint } from "commons/types";
import type { AgentId, AgentInfo, CommandRecord, OutgoingMessageType, SessionInfo, SkillInfo, Task } from "commons/types";
import { cn } from "@/lib/utils";
import { continueTask, lastComposerText, previewUndo, redoSession, send, type RunOptions } from "./TaskPanel";

// provider: the name of the provider that lists it (the app's own have none)
type Command = { name: string; args?: string; description: string; provider?: string };
export const COMMAND_LIST_ID = "command-list";

// The filtered list shown above the input while a "/word" is typed. Returns what the input and list need.
// `listed`: what the current provider lists (null while it loads); `provider`: its name. The server decides how each is run.
export function useCommandMenu(text: string, setText: (text: string) => void, running: boolean, listed: SkillInfo[] | null, provider: string, providerId: string) {
    const [active, setActive] = useState(0);
    const [dismissed, setDismissed] = useState<string | null>(null); // the text Escape closed the list for
    const word = /^\/([\w:.-]*)$/.exec(text)?.[1];
    // The app's own first, then the provider's (refused ones left out). While a task runs only /stop can be sent
    const all: Command[] = [...COMMANDS, ...(listed ?? []).filter((c) => !COMMANDS.some((a) => a.name === c.name) && !refusedHint(c.name, c.builtin ? providerId : undefined)).map((c) => ({ name: c.name, description: c.description, args: c.argumentHint || undefined, provider }))];
    // By the start of the name first, then by a part of it
    const w = word?.toLowerCase();
    const matches = w === undefined ? [] : running ? all.filter((c) => c.name === "stop" && c.name.startsWith(w)) : [...all.filter((c) => c.name.toLowerCase().startsWith(w)), ...all.filter((c) => !c.name.toLowerCase().startsWith(w) && c.name.toLowerCase().includes(w))];
    const open = matches.length > 0 && dismissed !== text;
    const current = matches[Math.min(active, matches.length - 1)];
    useEffect(() => setActive(0), [word]);
    const pick = (c: Command) => setText(`/${c.name}${c.args ? " " : ""}`);
    // True if the key was used by the list
    const onKeyDown = (e: KeyboardEvent) => {
        if (!open || !current || e.nativeEvent.isComposing) return false; // IME: the composition owns these keys
        const use = (f: () => void) => (e.preventDefault(), f(), true);
        if (e.key === "ArrowDown") return use(() => setActive((i) => (i + 1) % matches.length));
        if (e.key === "ArrowUp") return use(() => setActive((i) => (i + matches.length - 1) % matches.length));
        if (e.key === "Escape") return use(() => setDismissed(text));
        if (e.key === "Tab" && !e.shiftKey) return use(() => pick(current));
        // Enter completes; typed in full, it falls through and sends
        if (e.key === "Enter" && !e.shiftKey && text !== `/${current.name}`) return use(() => pick(current));
        return false;
    };
    return {
        open,
        matches,
        active: Math.min(active, matches.length - 1),
        pick,
        onKeyDown,
        // For the textarea: the active option is announced
        inputProps: {
            "aria-autocomplete": "list" as const,
            "aria-controls": open ? COMMAND_LIST_ID : undefined,
            "aria-activedescendant": open && current ? `command-${current.name}` : undefined,
        },
    };
}

export function CommandList({ matches, active, onPick }: { matches: readonly Command[]; active: number; onPick(c: Command): void }) {
    return (
        <ul
            id={COMMAND_LIST_ID}
            role="listbox"
            aria-label="Commands"
            className="absolute bottom-full left-3 z-10 mb-1 max-h-64 w-[min(32rem,calc(100%-1.5rem))] overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
            {matches.map((c, i) => (
                <li
                    key={c.name}
                    id={`command-${c.name}`}
                    role="option"
                    aria-selected={i === active}
                    ref={(el) => {
                        if (el && i === active) el.scrollIntoView({ block: "nearest" });
                    }}
                    onMouseDown={(e) => e.preventDefault()} // keep focus in the input
                    onClick={() => onPick(c)}
                    className={cn("flex cursor-pointer items-baseline gap-2 rounded-sm px-2 py-1.5 text-sm", i === active && "bg-accent text-accent-foreground")}
                >
                    <span className="max-w-[65%] shrink-0 truncate font-mono">
                        /{c.name}
                        {c.args && <span className="text-muted-foreground"> {c.args}</span>}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">{c.description}</span>
                    {c.provider && <span className="ml-auto shrink-0 rounded border px-1 text-[10px] text-muted-foreground">{c.provider}</span>}
                </li>
            ))}
        </ul>
    );
}

// Under a command's reply: what the provider really ran, from the task's record. Not confirmed is a warning with an icon and words.
export function CommandLine({ run, provider }: { run: CommandRecord; provider: string }) {
    const what = run.route === "prompt" ? "No built-in command: sent as a prompt" : run.route === "mode" ? `${provider} ${run.name} mode` : `${provider}'s own /${run.name}`;
    return run.confirmed || run.route === "prompt" ? (
        <p className="mt-1 px-1 text-xs text-muted-foreground">{what}</p>
    ) : (
        <p className="mt-1 flex items-center gap-1 px-1 text-xs text-amber-600 dark:text-amber-400">
            <TriangleAlert className="size-3 shrink-0" />
            {what}: not confirmed. The provider gave no sign that it ran.
        </p>
    );
}

// The text of the latest "notice" (a command's answer), shown in a dialog until closed
export function useNotice(socket: WebSocket | null) {
    const [notice, setNotice] = useState<{ sessionId: string; title: string; text: string } | null>(null);
    useEffect(() => {
        if (!socket) return;
        const onMessage = (event: MessageEvent) => {
            try {
                const data: OutgoingMessageType = JSON.parse(event.data);
                if (data.type === "notice") setNotice(data.payload);
            } catch {
                // App already reports it
            }
        };
        socket.addEventListener("message", onMessage);
        return () => socket.removeEventListener("message", onMessage);
    }, [socket]);
    return { notice, closeNotice: () => setNotice(null) };
}

// A send the server refused because the provider changed in another tab: the text goes back in the composer, if it is still empty
export function useRestoreRefused(socket: WebSocket | null, setText: (f: (text: string) => string) => void) {
    useEffect(() => {
        if (!socket) return;
        const onMessage = (event: MessageEvent) => {
            try {
                const data: OutgoingMessageType = JSON.parse(event.data);
                if (data.type === "error" && data.payload.code === "agent-changed") setText((t) => t || lastComposerText.current);
            } catch {
                // App already reports it
            }
        };
        socket.addEventListener("message", onMessage);
        return () => socket.removeEventListener("message", onMessage);
    }, [socket]);
    return (text: string) => void (lastComposerText.current = text);
}

// Sends what a typed command asks for. Returns true if the text was handled (the input is cleared); false keeps it for the user to fix.
// Not a command of ours: the caller sends the text as typed.
export function runCommand(
    text: string,
    ctx: {
        socket: WebSocket | null;
        session: SessionInfo;
        tasks: Task[]; // the loaded ones
        agents: AgentInfo[];
        running: boolean;
        runOptions: RunOptions;
        requestSwitch(agent: AgentId): void;
        skills: SkillInfo[] | null; // what the provider lists: a skill of the user's named like an alias is theirs
    },
): boolean | "send" {
    const cmd = parseCommand(text, (name) => !!ctx.skills?.some((c) => c.name.toLowerCase() === name && !c.builtin));
    if (!cmd) return "send";
    const { socket, session, running } = ctx;
    const fail = (message: string) => (toast.error(message), false);
    if (running && cmd.name !== "stop") return fail("Only /stop works while the agent is working.");
    const takesText = COMMANDS.find((c) => c.name === cmd.name)?.args;
    if (cmd.arg && !takesText) return fail(`/${cmd.name} doesn't take any text after it.`);
    const sessionId = session.id;
    switch (cmd.name) {
        case "stop":
            return running ? send(socket, { type: "stop-run", payload: { sessionId } }) : fail("Nothing is running.");
        case "continue": {
            return session.continuable ? continueTask(socket, session, session.continuable, ctx.runOptions) : fail("There is no interrupted task to continue.");
        }
        case "undo": {
            // The browser doesn't know which tasks changed files; n 0 lets the server pick the latest that did
            return ctx.tasks.some((t) => t.status !== "undone") ? previewUndo(socket, sessionId, 0) : fail("There is nothing to undo.");
        }
        case "redo":
            return session.canRedo ? redoSession(socket, sessionId) : fail("There is nothing to redo.");
        case "switch": {
            const want = cmd.arg.toLowerCase();
            const agent = want && ctx.agents.find((a) => a.id === want || a.name.toLowerCase() === want);
            if (!agent) return fail(`Use /switch with one of: ${ctx.agents.map((a) => `${a.id} (${a.name})`).join(", ")}`);
            if (agent.id === session.agent) return fail(`This session already uses ${agent.name}.`);
            if (!agent.available) return fail(`${agent.name} isn't available: ${agent.reason ?? "not installed"}`);
            ctx.requestSwitch(agent.id);
            return true;
        }
        case "status":
        case "memory":
            return send(socket, { type: "session-info", payload: { sessionId, what: cmd.name } });
        case "compact":
            return send(socket, { type: "compact-session", payload: { sessionId } });
        case "effort": {
            const effort = cmd.arg.toLowerCase();
            if (effort && effort !== "auto" && !(EFFORTS as readonly string[]).includes(effort)) return fail(`Use /effort with one of: ${EFFORTS.join(", ")}, auto`);
            return send(socket, { type: "set-effort", payload: { sessionId, ...(effort && { effort: effort as (typeof EFFORTS)[number] | "auto" }) } });
        }
        case "diff":
        case "metrics":
            return send(socket, { type: "session-info", payload: { sessionId, what: cmd.name } });
        case "rename":
            return cmd.arg ? send(socket, { type: "rename-session", payload: { sessionId, name: cmd.arg } }) : fail("Give the session a name: /rename <name>");
        case "fork":
            return send(socket, { type: "fork-session", payload: { sessionId } });
        case "plan":
        case "code-review":
            if (cmd.name === "plan" && !cmd.arg) return fail("Give the plan a task: /plan <task>");
            // The server forces the read-only mode; the mode sent here only has to be one it accepts
            return send(socket, { type: "add-message", payload: { sessionId, message: text, command: cmd.name, agent: session.agent, model: ctx.runOptions.model } });
    }
}
