import { AppContext } from "./context/AppContext";
import type { AgentId, ProviderId } from "commons/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useAfterMenu } from "./TaskPanel";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
    ChevronsUpDown,
    CircleAlert,
    CircleCheck,
    Gauge,
    HardDrive,
    KeyRound,
    Monitor,
    Palette,
    Settings as SettingsIcon,
    ShieldCheck,
    SlidersHorizontal,
    UserRound,
    Loader2,
    Moon,
    Sun,
} from "lucide-react";
import { toast } from "sonner";
import { useContext, useEffect, useState } from "react";
import { notificationState } from "./notifications";
import { send, type EditMode, EDIT_MODES, initials, type SettingsSection } from "./shared";

// Bottom of the sidebar: who's using the app; opens Settings
// `from`: the rail's gear was clicked; focus goes back to it
export function ProfileMenu({ from, onClosed }: { from: HTMLElement | null; onClosed: () => void }) {
    const { settings } = useContext(AppContext);
    const [section, setSection] = useState<SettingsSection | null>(null);
    const [shown, setShown] = useState<SettingsSection>("profile"); // kept while closing
    const { openAfterMenu, runAfterMenu } = useAfterMenu();
    const open = (s: SettingsSection) =>
        openAfterMenu(() => {
            setShown(s);
            setSection(s);
        });
    const name = settings?.profile.name.trim() ?? "";
    useEffect(() => {
        if (!from) return;
        setShown("defaults");
        setSection("defaults");
    }, [from]);

    return (
        <div className="border-t p-2">
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                    <button
                        className="flex w-full items-center gap-2 rounded-md p-2 text-left hover:bg-accent data-[state=open]:bg-accent"
                        aria-label="Profile and settings"
                    >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-medium text-primary-foreground">
                            {initials(name)}
                        </span>
                        <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                                {name || "Set your name"}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                                Settings & API keys
                            </span>
                        </span>
                        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    side="top"
                    align="start"
                    className="w-64"
                    onCloseAutoFocus={runAfterMenu}
                >
                    <DropdownMenuItem onSelect={() => open("profile")}>
                        <UserRound /> Profile
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => open("providers")}>
                        <KeyRound /> API keys & accounts
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => open("defaults")}>
                        <SettingsIcon /> Settings
                    </DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <SettingsDialog
                open={section !== null}
                onClose={() => setSection(null)}
                onCloseAutoFocus={(e) => {
                    if (!from) return;
                    e.preventDefault();
                    from.focus();
                    onClosed();
                }}
                section={shown}
                setSection={setShown}
            />
        </div>
    );
}

const SETTINGS_SECTIONS: {
    id: SettingsSection;
    label: string;
    icon: React.ReactNode;
}[] = [
    { id: "profile", label: "Profile", icon: <UserRound /> },
    { id: "providers", label: "API keys", icon: <KeyRound /> },
    { id: "defaults", label: "Defaults", icon: <SlidersHorizontal /> },
    { id: "local", label: "Local models", icon: <HardDrive /> }, // opens My Models
    { id: "limits", label: "Limits", icon: <Gauge /> },
    { id: "appearance", label: "Appearance", icon: <Palette /> },
];

function SettingsDialog({
    open,
    onClose,
    onCloseAutoFocus,
    section,
    setSection,
}: {
    open: boolean;
    onClose: () => void;
    onCloseAutoFocus: (e: Event) => void;
    section: SettingsSection;
    setSection: (s: SettingsSection) => void;
}) {
    const { settings } = useContext(AppContext);
    return (
        <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
            <DialogContent
                aria-describedby={undefined}
                onCloseAutoFocus={onCloseAutoFocus}
                className="flex h-[min(560px,85vh)] flex-col gap-0 p-0 sm:max-w-2xl"
            >
                <DialogHeader className="border-b px-6 py-4">
                    <DialogTitle>Settings</DialogTitle>
                </DialogHeader>
                <div className="flex min-h-0 flex-1">
                    <nav className="w-44 shrink-0 space-y-0.5 border-r p-2">
                        {SETTINGS_SECTIONS.map((s) => (
                            <button
                                key={s.id}
                                onClick={() => {
                                    if (s.id !== "local") return setSection(s.id);
                                    onClose();
                                    location.hash = "#/models";
                                }}
                                className={cn(
                                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent [&_svg]:size-4 [&_svg]:text-muted-foreground",
                                    section === s.id && "bg-accent font-medium",
                                )}
                            >
                                {s.icon}
                                {s.label}
                            </button>
                        ))}
                    </nav>
                    <div className="min-w-0 flex-1 overflow-y-auto p-6">
                        {!settings ? (
                            <p className="flex items-center gap-2 text-sm text-muted-foreground">
                                <Loader2 className="size-4 animate-spin" />{" "}
                                Loading...
                            </p>
                        ) : section === "profile" ? (
                            <ProfileSettings />
                        ) : section === "providers" ? (
                            <ProviderSettings />
                        ) : section === "defaults" ? (
                            <DefaultSettings />
                        ) : section === "limits" ? (
                            <LimitSettings />
                        ) : (
                            <AppearanceSettings />
                        )}
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    );
}

function SettingRow({
    label,
    hint,
    children,
}: {
    label: string;
    hint?: string;
    children: React.ReactNode;
}) {
    return (
        <div className="space-y-1.5">
            <div className="text-sm font-medium">{label}</div>
            {children}
            {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </div>
    );
}

function ProfileSettings() {
    const { settings, saveSettings } = useContext(AppContext);
    const [name, setName] = useState(settings!.profile.name);
    const save = () => {
        if (name.trim() === settings!.profile.name) return;
        saveSettings({ profile: { name } }, (s) => ({
            ...s,
            profile: { name: name.trim() },
        }));
    };
    return (
        <div className="space-y-6">
            <div className="flex items-center gap-3">
                <span className="flex size-12 items-center justify-center rounded-full bg-primary text-base font-medium text-primary-foreground">
                    {initials(name)}
                </span>
                <div className="text-sm text-muted-foreground">
                    Shown at the bottom of the sidebar.
                </div>
            </div>
            <SettingRow
                label="Display name"
                hint="Saved when you leave the field."
            >
                <Input
                    value={name}
                    maxLength={60}
                    placeholder="Your name"
                    onChange={(e) => setName(e.target.value)}
                    onBlur={save}
                    onKeyDown={(e) => e.key === "Enter" && save()}
                />
            </SettingRow>
        </div>
    );
}

function ProviderSettings() {
    const {
        settings,
        agents,
        socket,
        providerChecks,
        setProviderChecks,
        saveSettings,
    } = useContext(AppContext);
    const [drafts, setDrafts] = useState<Partial<Record<ProviderId, string>>>(
        {},
    );
    const verify = (id: ProviderId) => {
        if (
            send(socket, { type: "verify-provider", payload: { provider: id } })
        )
            setProviderChecks((c) => ({ ...c, [id]: "pending" }));
    };
    return (
        <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
                Keys are stored on this machine's server and never shown again;
                only their last 4 characters are.
            </p>
            {settings!.providers.map((p) => {
                const check = providerChecks[p.id];
                const draft = drafts[p.id] ?? "";
                const usedBy = p.agents
                    .map((id) => agents.find((a) => a.id === id)?.name ?? id)
                    .join(", ");
                return (
                    <div key={p.id} className="space-y-2 rounded-lg border p-4">
                        <div className="flex items-center gap-2">
                            <span className="font-medium">{p.name}</span>
                            <span className="text-xs text-muted-foreground">
                                for {usedBy}
                            </span>
                            <Badge
                                variant={p.keySet ? "secondary" : "outline"}
                                className="ml-auto"
                            >
                                {p.keySet ? `Key ${p.keyHint}` : "No key"}
                            </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                            {p.note}
                        </p>
                        <form
                            className="flex gap-2"
                            onSubmit={(e) => {
                                e.preventDefault();
                                if (!draft.trim()) return;
                                saveSettings({
                                    apiKeys: { [p.id]: draft.trim() },
                                });
                                setDrafts((d) => ({ ...d, [p.id]: "" }));
                                setProviderChecks(
                                    ({ [p.id]: _, ...rest }) => rest,
                                );
                            }}
                        >
                            <Input
                                type="password"
                                autoComplete="off"
                                placeholder={
                                    p.keySet
                                        ? "Replace key..."
                                        : "Paste API key..."
                                }
                                value={draft}
                                onChange={(e) =>
                                    setDrafts((d) => ({
                                        ...d,
                                        [p.id]: e.target.value,
                                    }))
                                }
                            />
                            <Button type="submit" disabled={!draft.trim()}>
                                Save
                            </Button>
                        </form>
                        <div className="flex items-center gap-2">
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={check === "pending"}
                                onClick={() => verify(p.id)}
                            >
                                {check === "pending" ? (
                                    <Loader2 className="animate-spin" />
                                ) : (
                                    <ShieldCheck />
                                )}
                                {p.keySet ? "Verify key" : "Check sign-in"}
                            </Button>
                            {p.keySet && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                        saveSettings({
                                            apiKeys: { [p.id]: null },
                                        });
                                        setProviderChecks(
                                            ({ [p.id]: _, ...rest }) => rest,
                                        );
                                    }}
                                >
                                    Remove key
                                </Button>
                            )}
                        </div>
                        {check && check !== "pending" && (
                            <p
                                className={cn(
                                    "flex items-start gap-1.5 text-sm",
                                    check.ok
                                        ? "text-emerald-600 dark:text-emerald-400"
                                        : "text-destructive",
                                )}
                            >
                                {check.ok ? (
                                    <CircleCheck className="mt-0.5 size-4 shrink-0" />
                                ) : (
                                    <CircleAlert className="mt-0.5 size-4 shrink-0" />
                                )}
                                {check.message}
                            </p>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

function DefaultSettings() {
    const { settings, agents, models, saveSettings } = useContext(AppContext);
    const d = settings!.defaults;
    const available = agents.filter((a) => a.available);
    return (
        <div className="space-y-6">
            <SettingRow
                label="Default agent"
                hint="Listed first when you start a new session."
            >
                <Select
                    value={d.agent}
                    onValueChange={(agent) =>
                        saveSettings(
                            { defaults: { agent: agent as AgentId } },
                            (s) => ({
                                ...s,
                                defaults: {
                                    ...s.defaults,
                                    agent: agent as AgentId,
                                },
                            }),
                        )
                    }
                >
                    <SelectTrigger className="w-64" aria-label="Default agent">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {available.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                                {a.name}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </SettingRow>
            <SettingRow
                label="Edit mode"
                hint="Also changeable next to the message box; that's the same setting."
            >
                <Select
                    value={d.mode}
                    onValueChange={(mode) =>
                        saveSettings(
                            { defaults: { mode: mode as EditMode } },
                            (s) => ({
                                ...s,
                                defaults: {
                                    ...s.defaults,
                                    mode: mode as EditMode,
                                },
                            }),
                        )
                    }
                >
                    <SelectTrigger
                        className="w-64"
                        aria-label="Default edit mode"
                    >
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {EDIT_MODES.map((m) => (
                            <SelectItem key={m.value} value={m.value}>
                                {m.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </SettingRow>
            {available.map((a) => {
                const list = models[a.id] ?? [];
                const value =
                    list.find((m) => m.value === d.models[a.id])?.value ??
                    list[0]?.value;
                return (
                    <SettingRow
                        key={a.id}
                        label={`${a.name} model`}
                        hint="Used for new messages in this agent's sessions."
                    >
                        <Select
                            value={value ?? ""}
                            disabled={!list.length}
                            onValueChange={(model) =>
                                saveSettings(
                                    { defaults: { models: { [a.id]: model } } },
                                    (s) => ({
                                        ...s,
                                        defaults: {
                                            ...s.defaults,
                                            models: {
                                                ...s.defaults.models,
                                                [a.id]: model,
                                            },
                                        },
                                    }),
                                )
                            }
                        >
                            <SelectTrigger
                                className="w-64"
                                aria-label={`${a.name} model`}
                            >
                                <SelectValue placeholder={models[a.id] ? "No models downloaded" : "Loading models..."} />
                            </SelectTrigger>
                            <SelectContent>
                                {list.map((m) => (
                                    <SelectItem key={m.value} value={m.value}>
                                        {m.displayName}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </SettingRow>
                );
            })}
        </div>
    );
}

// A number field that saves on blur. Empty = no limit (null).
function LimitField({
    label,
    hint,
    value,
    step,
    min,
    max,
    onSave,
}: {
    label: string;
    hint: string;
    value: number | null;
    step: number;
    min: number;
    max: number;
    onSave: (v: number | null) => void;
}) {
    const [text, setText] = useState(value?.toString() ?? "");
    const save = () => {
        const v = text.trim() === "" ? null : Number(text);
        if (v !== null && (!Number.isFinite(v) || v < min || v > max)) {
            toast.error(
                `${label}: enter a number from ${min} to ${max}, or leave it empty.`,
            );
            setText(value?.toString() ?? "");
            return;
        }
        if (v !== value) onSave(v);
    };
    return (
        <SettingRow label={label} hint={hint}>
            <Input
                type="number"
                className="w-40"
                placeholder="No limit"
                step={step}
                min={min}
                max={max}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onBlur={save}
                onKeyDown={(e) => e.key === "Enter" && save()}
            />
        </SettingRow>
    );
}

function LimitSettings() {
    const { settings, saveSettings } = useContext(AppContext);
    const l = settings!.limits;
    return (
        <div className="space-y-6">
            <p className="text-sm text-muted-foreground">
                Per response. When a limit is hit the run stops and says why.
            </p>
            <LimitField
                label="Max turns"
                hint="Agent round-trips (tool call + answer) per response. 1 to 500."
                value={l.maxTurns}
                step={1}
                min={1}
                max={500}
                onSave={(maxTurns) =>
                    saveSettings({ limits: { maxTurns } }, (s) => ({
                        ...s,
                        limits: { ...s.limits, maxTurns },
                    }))
                }
            />
            <LimitField
                label="Max cost (USD)"
                hint="Estimated spend per response. With a Claude subscription this is what it would have cost."
                value={l.maxBudgetUsd}
                step={0.1}
                min={0.01}
                max={1000}
                onSave={(maxBudgetUsd) =>
                    saveSettings({ limits: { maxBudgetUsd } }, (s) => ({
                        ...s,
                        limits: { ...s.limits, maxBudgetUsd },
                    }))
                }
            />
        </div>
    );
}

function AppearanceSettings() {
    const { settings, saveSettings } = useContext(AppContext);
    const options = [
        { value: "system", label: "System", icon: <Monitor /> },
        { value: "light", label: "Light", icon: <Sun /> },
        { value: "dark", label: "Dark", icon: <Moon /> },
    ] as const;
    const [notifications, setNotifications] = useState(notificationState);
    return (
        <div className="space-y-6">
        <SettingRow label="Theme" hint="System follows your OS setting.">
            <div className="flex gap-2" role="radiogroup" aria-label="Theme">
                {options.map((o) => (
                    <Button
                        key={o.value}
                        role="radio"
                        aria-checked={settings!.theme === o.value}
                        variant={
                            settings!.theme === o.value ? "default" : "outline"
                        }
                        onClick={() =>
                            saveSettings({ theme: o.value }, (s) => ({
                                ...s,
                                theme: o.value,
                            }))
                        }
                    >
                        {o.icon} {o.label}
                    </Button>
                ))}
            </div>
        </SettingRow>
        <SettingRow label="Notifications" hint="When a run ends or waits for your approval while this page is hidden.">
            {notifications === "default" ? (
                <Button variant="outline" onClick={() => Notification.requestPermission().then(setNotifications)}>
                    Turn on notifications
                </Button>
            ) : (
                <p className="text-sm">
                    {notifications === "granted" ? "On. Turn them off in the browser's site settings." : notifications === "denied" ? "Blocked. Allow them in the browser's site settings." : "This browser has no notifications."}
                </p>
            )}
        </SettingRow>
        </div>
    );
}
