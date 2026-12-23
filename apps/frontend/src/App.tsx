import { useSocket } from "./hooks/useSocket";
import { AppContext, type ProviderCheck } from "./context/AppContext";
import type {
    OutgoingMessageType,
    Session,
    SkillInfo,
    Integration,
    AgentId,
    AgentInfo,
    ClientSettings,
    ProviderId,
    UpdateSettingsSchemaType,
    ModelOption,
    Workspace,
} from "commons/types";
import { Button } from "@/components/ui/button";
import { ProviderPicker, type SwitchRequest } from "./TaskPanel";
import { cn } from "@/lib/utils";
import { Loader2, Moon, Sun } from "lucide-react";
import { Marketplace } from "./Marketplace";
import { Discover } from "./Discover";
import { MyModels } from "./MyModels";
import { Rail, useView } from "./Rail";
import { useLocalModels } from "./useLocalModels";
import { switchHeard, type PendingModel } from "./localModelsFlow";
import { Toaster, toast } from "sonner";
import "./index.css";
import { useEffect, useRef, useState } from "react";
import { Sidebar } from "./Sidebar";
import { send, type LiveRun, NEW_RUN, type EditMode, EDIT_MODES } from "./shared";
import { Conversation } from "./Conversation";
import { PromptsDialog } from "./Prompts";
import { ProfileMenu } from "./Settings";

export function App() {
    const { socket, status } = useSocket();
    const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
    const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
    // In-progress agent runs (streamed text + tools so far), keyed by sessionId
    const [liveRuns, setLiveRuns] = useState<Record<string, LiveRun>>({});
    const updateRun = (sessionId: string, f: (run: LiveRun) => LiveRun) =>
        setLiveRuns((runs) => ({
            ...runs,
            [sessionId]: f(runs[sessionId] ?? NEW_RUN),
        }));
    const endRun = (sessionId: string) =>
        setLiveRuns(({ [sessionId]: _, ...rest }) => rest);
    // A run this tab didn't start (or started before a reload) still counts: the session's latest task says it is running
    const runOf = (s?: Session) => (s ? (liveRuns[s.id] ?? (s.tasks.at(-1)?.status === "running" ? NEW_RUN : undefined)) : undefined);
    // Model list per agent, and which agents exist / can run (for the New session picker)
    const [models, setModels] = useState<
        Partial<Record<AgentId, ModelOption[]>>
    >({});
    const [agents, setAgents] = useState<AgentInfo[]>([]);
    const activeWorkspace = workspaces.find((w) =>
        w.sessions.some((s) => s.id === activeSessionId),
    );
    const activeSession = workspaces
        .flatMap((w) => w.sessions)
        .find((s) => s.id === activeSessionId);
    // A typed /switch: ProviderPicker handles it like a pick from its menu
    const [switchRequest, setSwitchRequest] = useState<SwitchRequest | null>(null);
    const local = useLocalModels(socket, status === "open");
    const pendingModel = useRef<PendingModel | null>(null); // set once its provider switch happens
    useEffect(() => {
        pendingModel.current = null;
    }, [status]);
    const view = useView();
    const searched = useRef(false); // Discover searches Hugging Face, so it mounts once it is looked at
    searched.current ||= view === "discover";
    useEffect(() => {
        if (view === "models") local.refresh();
    }, [view]);
    const [settingsFrom, setSettingsFrom] = useState<HTMLElement | null>(null); // the rail's gear, while Settings is open
    const [integrations, setIntegrations] = useState<Integration[]>([]);
    const [skillAgents, setSkillAgents] = useState<Record<string, AgentId>>({});
    const [skillLists, setSkillLists] = useState<Record<string, SkillInfo[]>>(
        {},
    );
    // App settings (stored on the server). null until the first "settings" message.
    const [settings, setSettings] = useState<ClientSettings | null>(null);
    // Latest Verify result per provider; "pending" while waiting
    const [providerChecks, setProviderChecks] = useState<
        Partial<Record<ProviderId, ProviderCheck>>
    >({});
    // Saves a partial update. `local` applies it right away; the server's reply then confirms it.
    const saveSettings = (
        patch: UpdateSettingsSchemaType,
        local?: (s: ClientSettings) => ClientSettings,
    ) => {
        if (send(socket, { type: "update-settings", payload: patch }) && local)
            setSettings((s) => s && local(s));
    };
    const mode = settings?.defaults.mode ?? "default";
    const setMode = (mode: EditMode) =>
        saveSettings({ defaults: { mode } }, (s) => ({
            ...s,
            defaults: { ...s.defaults, mode },
        }));
    const setModel = (agent: AgentId, model: string) =>
        saveSettings({ defaults: { models: { [agent]: model } } }, (s) => ({
            ...s,
            defaults: {
                ...s.defaults,
                models: { ...s.defaults.models, [agent]: model },
            },
        }));

    // A chosen local model is loaded right away, so the first message doesn't wait
    const useModel = (agent: AgentId, model: string) => {
        setModel(agent, model);
        if (agent === "local") local.warm(model);
    };

    // Theme: "system" follows the OS, live
    const [systemDark, setSystemDark] = useState(
        () => matchMedia("(prefers-color-scheme: dark)").matches,
    );
    useEffect(() => {
        const media = matchMedia("(prefers-color-scheme: dark)");
        const onChange = () => setSystemDark(media.matches);
        media.addEventListener("change", onChange);
        return () => media.removeEventListener("change", onChange);
    }, []);
    const theme = settings?.theme ?? "system";
    const dark = theme === "dark" || (theme === "system" && systemDark);
    useEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
    }, [dark]);

    useEffect(() => {
        if (socket) {
            socket.onmessage = (event) => {
                let data: OutgoingMessageType;
                try {
                    data = JSON.parse(event.data);
                } catch {
                    console.error(
                        "Unparseable message from server:",
                        event.data,
                    );
                    return;
                }
                if (data.type === "init") {
                    // Newest first, so a just-added workspace shows at the top
                    setWorkspaces([...data.workspaces].reverse());
                    // Fresh connection: events from runs on the old one are lost, and
                    // their results are already in `workspaces` if they finished
                    setLiveRuns({});
                }
                if (data.type === "integrations") {
                    setIntegrations(data.payload.integrations);
                }
                if (data.type === "skills") {
                    const { sessionId, skills, agent } = data.payload;
                    setSkillAgents((a) => ({ ...a, [sessionId]: agent }));
                    setSkillLists((lists) => ({
                        ...lists,
                        [sessionId]: skills,
                    }));
                }
                if (data.type === "session-tools-updated") {
                    const { id, skills } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => ({
                            ...w,
                            sessions: w.sessions.map((s) =>
                                s.id === id
                                    ? { ...s, skills }
                                    : s,
                            ),
                        })),
                    );
                    toast.success("Session skills & tools saved");
                }
                // The Marketplace shows its own test results (in the dialog, or as a toast once if it was closed)
                if (data.type === "integration-tested" && !data.requestId?.startsWith("mp")) {
                    const { id, name, ok, status, error } = data.payload;
                    // Same id as the "Testing..." toast, so it replaces it
                    const opts = { id: `test-${id}` };
                    if (ok) toast.success(`${name}: ${status}`, opts);
                    else
                        toast.error(
                            `${name}: ${status}${error ? ` - ${error}` : ""}`,
                            opts,
                        );
                }
                if (data.type === "settings") {
                    setSettings(data.payload.settings);
                }
                if (data.type === "provider-verified") {
                    const { provider, ok, message } = data.payload;
                    setProviderChecks((c) => ({
                        ...c,
                        [provider]: { ok, message },
                    }));
                }
                local.heard(data);
                const switched = switchHeard(pendingModel.current, data);
                pendingModel.current = switched.pending;
                if (switched.set) useModel(switched.set.agent, switched.set.model);
                if (data.type === "error") {
                    // A failed Verify still has to stop its spinner
                    setProviderChecks((c) =>
                        Object.fromEntries(
                            Object.entries(c).filter(
                                ([, v]) => v !== "pending",
                            ),
                        ),
                    );
                }
                if (data.type === "agents") {
                    setAgents(data.payload.agents);
                }
                if (data.type === "models") {
                    const { agent, models } = data.payload;
                    setModels((all) => ({ ...all, [agent]: models }));
                }
                if (data.type === "error") {
                    // The Marketplace dialog shows its own errors next to the control (its request ids start with "mp")
                    // Search and details of Discover do the same ("lm"), and so does a model that didn't load ("ld")
                    if (!/^(mp|lm|ld)/.test(data.requestId ?? "")) toast.error(data.payload.message);
                    const { sessionId } = data.payload;
                    if (sessionId) endRun(sessionId);
                }
                if (data.type === "workspace-updated") {
                    const { id, integrations } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => (w.id === id ? { ...w, integrations } : w)),
                    );
                }
                if (data.type === "workspace-created") {
                    setWorkspaces((workspaces) =>
                        workspaces.some((w) => w.id === data.payload.id)
                            ? workspaces
                            : [{ ...data.payload, integrations: [], sessions: [] }, ...workspaces],
                    );
                }
                if (data.type === "session-created") {
                    const { id, workspaceId, agent, fromOtherTab, name, messages } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) =>
                            w.id === workspaceId && !w.sessions.some((s) => s.id === id)
                                ? {
                                      ...w,
                                      sessions: [
                                          ...w.sessions,
                                          {
                                              id,
                                              agent,
                                              ...(name && { name }),
                                              messages: messages ?? [],
                                              tasks: [],
                                              canRedo: false,
                                          },
                                      ],
                                  }
                                : w,
                        ),
                    );
                    if (!fromOtherTab) setActiveSessionId(id);
                }
                if (data.type === "session-updated") {
                    const { id, agent, tasks, canRedo } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => ({
                            ...w,
                            sessions: w.sessions.map((s) =>
                                s.id === id
                                    ? { ...s, agent, tasks, canRedo }
                                    : s,
                            ),
                        })),
                    );
                }
                if (
                    data.type === "message-added" ||
                    data.type === "assistant-message"
                ) {
                    const { sessionId, message } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => ({
                            ...w,
                            sessions: w.sessions.map((s) =>
                                s.id === sessionId
                                    ? {
                                          ...s,
                                          // Every tab gets the reply, and a reloaded one may have read it from the database already
                                          messages: s.messages.some((m) => m.id === message.id) ? s.messages : [...s.messages, message],
                                      }
                                    : s,
                            ),
                        })),
                    );
                    // User message starts a live run; the final reply ends it
                    if (data.type === "message-added") {
                        updateRun(sessionId, () => NEW_RUN);
                    } else {
                        endRun(sessionId);
                    }
                }
                if (data.type === "workspace-deleted") {
                    // Conversation falls back to "Select a session" if the active one was inside
                    setWorkspaces((workspaces) =>
                        workspaces.filter((w) => w.id !== data.payload.id),
                    );
                }
                if (data.type === "session-deleted") {
                    const { id } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => ({
                            ...w,
                            sessions: w.sessions.filter((s) => s.id !== id),
                        })),
                    );
                    setActiveSessionId((active) =>
                        active === id ? null : active,
                    );
                    endRun(id);
                }
                if (data.type === "session-renamed") {
                    const { id, name } = data.payload;
                    setWorkspaces((workspaces) =>
                        workspaces.map((w) => ({
                            ...w,
                            sessions: w.sessions.map((s) =>
                                s.id === id ? { ...s, name } : s,
                            ),
                        })),
                    );
                }
                if (data.type === "tool-use") {
                    const { sessionId, tool } = data.payload;
                    updateRun(sessionId, (run) => ({
                        ...run,
                        tools: [...run.tools, tool],
                    }));
                }
                if (data.type === "text-delta") {
                    const { sessionId, text } = data.payload;
                    updateRun(sessionId, (run) => ({
                        ...run,
                        text: run.text + text,
                    }));
                }
                if (data.type === "permission-request") {
                    const { sessionId, request } = data.payload;
                    updateRun(sessionId, (run) => ({
                        ...run,
                        // A tab can be told of a request twice: when it was sent and when this tab connected
                        approvals: run.approvals.some((a) => a.requestId === request.requestId) ? run.approvals : [...run.approvals, request],
                    }));
                }
                if (data.type === "permission-resolved") {
                    const { sessionId, requestId } = data.payload;
                    updateRun(sessionId, (run) => ({
                        ...run,
                        approvals: run.approvals.filter(
                            (a) => a.requestId !== requestId,
                        ),
                    }));
                }
                if (data.type === "stop-requested") {
                    updateRun(data.payload.sessionId, (run) => ({
                        ...run,
                        stopping: true,
                    }));
                }
            };
        }
    }, [socket]);

    const chooseModel = (agent: AgentId, model: string) => {
        const same = !activeSession || activeSession.agent === agent;
        if (!same) {
            const to = agents.find((a) => a.id === agent);
            if (!to?.available) return void toast.error(`${to?.name ?? agent} isn't available: ${to?.reason ?? "not installed"}`);
            if (runOf(activeSession)) return void toast.error("Stop the running task before switching provider.");
        }
        location.hash = "#/";
        if (!same) return setSwitchRequest({ agent, model });
        useModel(agent, model);
        if (!activeSession) toast.success(`${model} is now the ${agents.find((a) => a.id === agent)?.name ?? agent} model.`);
    };

    return (
        <AppContext.Provider
            value={{
                workspaces,
                socket,
                setWorkspaces,
                integrations,
                skillLists,
                skillAgents,
                agents,
                models,
                settings,
                saveSettings,
                connected: status === "open",
                local,
                chooseModel,
                providerChecks,
                setProviderChecks,
            }}
        >
            {/* Top: at the default bottom-right, toasts cover the Send button */}
            <Toaster
                theme={dark ? "dark" : "light"}
                position="top-center"
                richColors
                closeButton
            />
            <div className="flex h-screen flex-col">
                {status !== "open" && (
                    <div
                        role="status"
                        className={cn(
                            "flex items-center justify-center gap-2 px-3 py-1.5 text-sm",
                            status === "closed"
                                ? "bg-destructive text-white"
                                : "bg-muted text-muted-foreground",
                        )}
                    >
                        <Loader2 className="size-3.5 animate-spin" />
                        {status === "connecting"
                            ? "Connecting to server..."
                            : "Disconnected from server. Reconnecting..."}
                    </div>
                )}
                <div className="flex min-h-0 flex-1">
                    <Rail view={view} onSettings={setSettingsFrom} />
                    {/* Hidden, not unmounted: a draft, a live run and a search survive a change of view */}
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={view !== "discover"}>
                        {searched.current && <Discover />}
                    </div>
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col" hidden={view !== "models"}>
                        <MyModels />
                    </div>
                    <div className="flex min-h-0 min-w-0 flex-1" hidden={view !== "chat"}>
                    <aside className="flex w-72 shrink-0 flex-col border-r max-md:w-56">
                        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
                            <Sidebar
                                activeSessionId={activeSessionId}
                                setActiveSessionId={setActiveSessionId}
                            />
                        </div>
                        <ProfileMenu from={settingsFrom} onClosed={() => setSettingsFrom(null)} />
                    </aside>
                    <main className="flex min-w-0 flex-1 flex-col">
                        <header className="flex flex-wrap items-center justify-end gap-1 border-b p-2">
                            {activeSession && (
                                <ProviderPicker
                                    session={activeSession}
                                    agents={agents}
                                    mode={mode}
                                    running={!!runOf(activeSession)}
                                    socket={socket}
                                    modeLabel={(m) => EDIT_MODES.find((e) => e.value === m)?.label ?? m}
                                    request={switchRequest}
                                    onRequestDone={() => setSwitchRequest(null)}
                                    onModelSwitch={(p) => (pendingModel.current = p)}
                                />
                            )}
                            <Marketplace workspace={activeWorkspace} />
                            <PromptsDialog />
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label="Toggle dark mode"
                                onClick={() => {
                                    const next = dark ? "light" : "dark";
                                    saveSettings({ theme: next }, (s) => ({
                                        ...s,
                                        theme: next,
                                    }));
                                }}
                            >
                                {dark ? <Sun /> : <Moon />}
                            </Button>
                        </header>
                        <Conversation
                            sessionId={activeSessionId}
                            liveRun={runOf(activeSession)}
                            models={models}
                            modelFor={settings?.defaults.models ?? {}}
                            mode={mode}
                            setMode={setMode}
                            requestSwitch={(agent) => setSwitchRequest({ agent })}
                        />
                    </main>
                    </div>
                </div>
            </div>
        </AppContext.Provider>
    );
}
