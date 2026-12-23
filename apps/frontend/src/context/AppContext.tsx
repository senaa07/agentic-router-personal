import type {
    AgentId,
    AgentInfo,
    ClientSettings,
    Integration,
    ModelOption,
    ProviderId,
    SkillInfo,
    UpdateSettingsSchemaType,
} from "commons/types";
import { createContext } from "react";
import type { LocalModels } from "../useLocalModels";
import type { Project } from "../chatState";

// A provider's latest Verify result, or "pending" while it runs
export type ProviderCheck = { ok: boolean; message: string } | "pending";

export const AppContext = createContext<{
    workspaces: Project[];
    socket: WebSocket | null;
    integrations: Integration[];
    // Latest "skills" reply per session (undefined until loaded)
    skillLists: Record<string, SkillInfo[]>;
    skillAgents: Record<string, AgentId>; // whose list each one is
    agents: AgentInfo[]; // for the New session picker
    models: Partial<Record<AgentId, ModelOption[]>>;
    settings: ClientSettings | null;
    saveSettings: (
        patch: UpdateSettingsSchemaType,
        local?: (s: ClientSettings) => ClientSettings,
    ) => void;
    connected: boolean;
    local: LocalModels; // Ollama's models and downloads
    // Sets the model, and switches the open session first if it runs on another provider
    chooseModel: (agent: AgentId, model: string) => void;
    providerChecks: Partial<Record<ProviderId, ProviderCheck>>;
    setProviderChecks: (
        f: (
            c: Partial<Record<ProviderId, ProviderCheck>>,
        ) => Partial<Record<ProviderId, ProviderCheck>>,
    ) => void;
}>({
    workspaces: [],
    socket: null,
    integrations: [],
    skillLists: {},
    skillAgents: {},
    agents: [],
    models: {},
    settings: null,
    saveSettings: () => {},
    connected: false,
    local: null as never, // App always provides it
    chooseModel: () => {},
    providerChecks: {},
    setProviderChecks: () => {},
});
