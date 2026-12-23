import mongoose from "mongoose";
export const Workspace = new mongoose.Schema({
    path: { type: String, required: true },
    name: { type: String, required: true },
    createdAt: { type: Date, required: true },
    // Integrations switched on in this project
    integrations: [{ type: mongoose.Schema.Types.ObjectId, ref: "Integration" }],
    // Names of the entries the app wrote to .cursor/mcp.json
    cursorServers: { type: [String], default: [] },
});

export const Session = new mongoose.Schema(
    {
        conversation: [mongoose.Schema.Types.Mixed],
        workspace: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Workspace",
            required: true,
        },
        // Which coding agent runs this session next (same list as AGENT_IDS in commons)
        agent: {
            type: String,
            enum: ["claude", "codex", "cursor", "local"],
            required: true,
            default: "claude",
        },
        // Each agent's own session/thread id, used to resume its history
        threads: { type: mongoose.Schema.Types.Mixed, default: {} },
        // Agent -> the thread's running total cost (USD) after its last run; unset with the thread
        costTotals: { type: mongoose.Schema.Types.Mixed, required: false },
        // One per user message that started a run; see apps/backend/src/services/runs/tasks.ts
        tasks: { type: [mongoose.Schema.Types.Mixed], default: [] },
        // Files rolled back or restored by undo/redo since the last run ({ rolledBack, restored }), and the note built from them
        pendingNote: { type: String, required: false },
        pendingPaths: { type: mongoose.Schema.Types.Mixed, required: false },
        // Providers that already got pendingNote; reset whenever the note changes
        noteSeenBy: { type: [String], required: false },
        // Agent -> number of the last task whose context was delivered to it
        seen: { type: mongoose.Schema.Types.Mixed, required: false },
        redo: { type: mongoose.Schema.Types.Mixed, required: false },
        // Claude's /code-review result ({ agent, text }): its next run is told, once
        pendingReview: { type: mongoose.Schema.Types.Mixed, required: false },
        // Providers whose thread was compacted: the next message carries the memory and the rules again
        compacted: { type: [String], required: false },
        name: { type: String, required: false },
        // A Codex /goal was set active and not known to be paused since: paused before the next run on that thread
        goalOpen: { type: Boolean, required: false },
        // /effort: how hard the model thinks; unset = the provider's own default
        effort: { type: String, enum: ["low", "medium", "high", "xhigh", "max"], required: false },
        // Skill names to load; empty = all discovered skills
        skills: { type: [String], default: [] },
    },
    // Keep an empty threads object; by default Mongoose drops it
    { minimize: false },
);

// An MCP server or local plugin the user can switch on per project.
// config holds the SDK settings (command/args/env, url/headers, or path), incl. secrets
export const Integration = new mongoose.Schema(
    {
        name: { type: String, required: true, unique: true },
        trusted: { type: Boolean, required: true, default: false },
        config: { type: mongoose.Schema.Types.Mixed, required: true },
        // Sign-in state per server name (never sent to the browser)
        auth: { type: mongoose.Schema.Types.Mixed, required: false },
        // Values the user filled in when installing (never sent to the browser)
        values: { type: mongoose.Schema.Types.Mixed, required: false },
        // Where it was installed from (catalogue, name, version); none when added by hand
        origin: { type: mongoose.Schema.Types.Mixed, required: false },
        createdAt: { type: Date, required: true },
    },
    // Keep empty env/headers objects; by default Mongoose drops them on save
    { minimize: false },
);

// App-wide settings: one document, _id "app" (the app has a single local user).
// apiKeys holds provider secrets; they're never sent to the browser.
export const Settings = new mongoose.Schema(
    {
        _id: { type: String, default: "app" },
        profile: { name: { type: String, default: "" } },
        theme: {
            type: String,
            enum: ["system", "light", "dark"],
            default: "system",
        },
        defaults: {
            agent: { type: String, default: "claude" },
            mode: { type: String, default: "default" },
            models: { type: mongoose.Schema.Types.Mixed, default: {} }, // agent -> model
        },
        limits: {
            maxTurns: { type: Number, default: null },
            maxBudgetUsd: { type: Number, default: null },
        },
        apiKeys: { type: mongoose.Schema.Types.Mixed, default: {} }, // provider -> key
        // Load settings chosen per local model (size: context, null = Ollama's own). A list: model names contain dots, which can't be keys
        modelContext: { type: [{ _id: false, model: String, size: Number, keepAlive: Number }], default: [] },
    },
    { minimize: false },
);

export const SessionModel = mongoose.model("Session", Session);
export const SettingsModel = mongoose.model("Settings", Settings);
export const WorkspaceModel = mongoose.model("Workspace", Workspace);
export const IntegrationModel = mongoose.model("Integration", Integration);

// One-off data migrations, safe to run on every start (each only touches old documents).
// Uses the raw collection: anthropicSessionId is no longer in the schema, so Mongoose
// would strip it from a normal update.
export async function migrate() {
    const sessions = SessionModel.collection;
    const renamed = await sessions.updateMany(
        { anthropicSessionId: { $exists: true } },
        { $rename: { anthropicSessionId: "agentSessionId" } },
    );
    // Sessions from before multi-agent all ran on Claude
    const agentSet = await sessions.updateMany(
        { agent: { $exists: false } },
        { $set: { agent: "claude" } },
    );
    // agentSessionId -> threads.<agent>. A loop, since the key depends on each document's agent.
    // Only the old code writes agentSessionId, so a string there is newer than any id under threads.<agent> and replaces it.
    let threaded = 0;
    for await (const doc of sessions.find({ agentSessionId: { $exists: true } })) {
        try {
            const agent = typeof doc.agent === "string" ? doc.agent : "claude";
            const id = typeof doc.agentSessionId === "string" && doc.agentSessionId ? doc.agentSessionId : undefined;
            const plain = doc.threads && typeof doc.threads === "object" && !Array.isArray(doc.threads);
            if (id && plain) {
                const r = await sessions.updateOne({ _id: doc._id }, { $set: { [`threads.${agent}`]: id } });
                threaded += r.modifiedCount;
            } else if (!plain) {
                // Missing or damaged threads (e.g. null) counts as empty
                await sessions.updateOne({ _id: doc._id }, { $set: { threads: id ? { [agent]: id } : {} } });
                if (id) threaded++;
            }
            await sessions.updateOne({ _id: doc._id }, { $unset: { agentSessionId: "" } });
        } catch (e) {
            console.error(`Couldn't migrate the thread id of session ${doc._id}:`, e);
        }
    }
    // Integrations moved from sessions to projects: each project gets every one its sessions had.
    // $addToSet before $unset, so a run that stopped halfway can simply run again.
    let integrated = 0;
    for await (const doc of sessions.find({ integrations: { $exists: true } })) {
        try {
            const ids = Array.isArray(doc.integrations) ? doc.integrations : [];
            if (ids.length) {
                const r = await WorkspaceModel.collection.updateOne({ _id: doc.workspace }, { $addToSet: { integrations: { $each: ids } } });
                integrated += r.modifiedCount;
            }
            await sessions.updateOne({ _id: doc._id }, { $unset: { integrations: "" } });
        } catch (e) {
            console.error(`Couldn't move the integrations of session ${doc._id} to its project:`, e);
        }
    }
    return {
        integrated,
        renamedSessionIds: renamed.modifiedCount,
        agentSet: agentSet.modifiedCount,
        threaded,
    };
}
