import { memo, useContext, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { APP_COMMANDS, MAX_MESSAGE_CHARS, parseCommand, parseSlash, type AgentId, type ModelOption, type SessionInfo, type Task } from "commons/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { AppContext } from "./context/AppContext";
import { CommandList, runCommand, useCommandMenu, useRestoreRefused } from "./CommandMenu";
import { ModelLoader } from "./ModelLoader";
import { loadDraft, saveDraft, type AddMessage, type Queued } from "./chatState";
import { EDIT_MODES, NO_ASK_MODE_DESCRIPTIONS, type EditMode } from "./shared";

export type ComposerHandle = { quote(text: string): void };

type Props = {
    ref?: Ref<ComposerHandle>;
    session: SessionInfo;
    tasks: Task[];
    running: boolean;
    queued?: Queued;
    selected?: ModelOption;
    mode: EditMode;
    supportedModes: readonly EditMode[];
    setMode: (mode: EditMode) => void;
    requestSwitch: (agent: AgentId) => void;
    sendMessage(payload: AddMessage): boolean;
    queue(sessionId: string, payload?: AddMessage): void;
};

// The text box and what belongs to it. It holds its own text, so typing draws nothing else again
export const Composer = memo(function Composer({ ref, session, tasks, running, queued, selected, mode, supportedModes, setMode, requestSwitch, sendMessage, queue }: Props) {
    const { socket, agents, skillLists, skillAgents } = useContext(AppContext);
    const [text, setText] = useState(() => loadDraft(session.id));
    useEffect(() => saveDraft(session.id, text), [text]);
    const remember = useRestoreRefused(socket, setText);
    const agentInfo = agents.find((a) => a.id === session.agent);
    // Agents that can't ask (Codex) run modes differently, so describe them accordingly
    const canAsk = supportedModes.includes("default");

    // The provider's own commands: the skills list, asked for again when the session or its provider changes
    const skills = skillAgents[session.id] === session.agent ? skillLists[session.id] : undefined; // a late list of the old provider isn't the new one's
    useEffect(() => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "list-skills", payload: { sessionId: session.id } }));
    }, [session.agent, socket]);
    const menu = useCommandMenu(text, setText, running, skills ?? null, agentInfo?.name ?? "", session.agent);

    const input = useRef<HTMLTextAreaElement>(null);
    const toEnd = () =>
        requestAnimationFrame(() => {
            const el = input.current;
            el?.focus();
            el?.setSelectionRange(el.value.length, el.value.length);
        });
    useImperativeHandle(ref, () => ({
        // Quoted as Markdown, then a blank line for the user's question
        quote(quoted: string) {
            const block = quoted.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");
            setText((t) => `${block}\n\n${t}`);
            toEnd();
        },
    }), []);

    const model = selected && selected.value !== "default" ? selected.value : undefined; // "default" = let the SDK pick
    const isStop = parseCommand(text)?.name === "stop";

    const submit = () => {
        if (!text.trim()) return;
        // A command of ours is handled here; any other text goes to the agent as typed
        const handled = runCommand(text, { socket, session, tasks, agents, running, runOptions: { model, mode }, requestSwitch, skills: skills ?? null });
        if (handled !== "send") {
            if (handled) {
                remember(text);
                setText("");
            }
            return;
        }
        if (text.length > MAX_MESSAGE_CHARS) return void toast.error(`A message can have at most ${MAX_MESSAGE_CHARS.toLocaleString()} characters.`);
        const slash = parseSlash(text);
        const payload: AddMessage = {
            sessionId: session.id,
            message: text,
            // Not one of the app's own: the server resolves it for this provider
            ...(slash && !APP_COMMANDS.includes(slash.name) && { command: slash.name }),
            agent: session.agent,
            model,
            mode,
        };
        if (running) {
            if (queued) return void toast.error("One message is already queued. Edit or remove it first.");
            queue(session.id, payload);
        } else {
            if (!sendMessage(payload)) return;
            remember(text);
        }
        setText("");
    };

    return (
        <div className="border-t">
            {queued && (
                <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-sm" role="status">
                    <span className="text-xs font-medium text-muted-foreground">{running ? "Queued" : "Not sent yet"}</span>
                    <span className="min-w-0 flex-1 truncate">{queued.payload.message}</span>
                    {!running && (
                        <Button type="button" size="sm" variant="outline" onClick={() => sendMessage({ ...queued.payload, agent: session.agent }) && queue(session.id)}>
                            Send now
                        </Button>
                    )}
                    <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                            const back = queued.payload.message;
                            setText((t) => (t ? `${back}\n\n${t}` : back));
                            queue(session.id);
                            toEnd();
                        }}
                    >
                        Edit
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => queue(session.id)}>
                        Remove
                    </Button>
                </div>
            )}
            <form
                className="relative flex flex-wrap items-center gap-2 p-3"
                onSubmit={(e) => {
                    e.preventDefault();
                    submit();
                }}
            >
                {menu.open && <CommandList matches={menu.matches} active={menu.active} onPick={menu.pick} />}
                {/* Multi-line so dropped Markdown prompts keep their line breaks; Enter sends, Shift+Enter is a newline */}
                <Textarea
                    id="composer"
                    ref={input}
                    rows={1}
                    aria-label="Message"
                    className="max-h-48 min-h-9 basis-full resize-none py-1.5"
                    placeholder={running ? "Agent is working... you can queue the next message, or type /stop" : "Send a message... or type / for commands"}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    {...menu.inputProps}
                    onKeyDown={(e) => {
                        if (menu.onKeyDown(e)) return;
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            submit();
                        }
                    }}
                />
                <ModelLoader agent={session.agent} selected={selected} busy={running} />
                <Select value={mode} onValueChange={(v) => setMode(v as EditMode)}>
                    <SelectTrigger size="sm" className="ml-auto shrink-0" aria-label="Edit mode">
                        <SelectValue>{EDIT_MODES.find((m) => m.value === mode)?.label}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        {EDIT_MODES.map((m) => {
                            const supported = supportedModes.includes(m.value);
                            return (
                                <SelectItem key={m.value} value={m.value} disabled={!supported}>
                                    <div className="flex flex-col">
                                        <span>{m.label}</span>
                                        <span className="text-xs text-muted-foreground">
                                            {!supported ? `Not supported by ${agentInfo?.name}: it can't ask before each change` : canAsk ? m.description : NO_ASK_MODE_DESCRIPTIONS[m.value]}
                                        </span>
                                    </div>
                                </SelectItem>
                            );
                        })}
                    </SelectContent>
                </Select>
                <Button type="submit" size="sm" disabled={!text.trim() || (running && !isStop && !!queued)}>
                    {running && !isStop ? "Queue" : "Send"}
                </Button>
            </form>
        </div>
    );
});
