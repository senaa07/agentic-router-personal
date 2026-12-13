import mongoose from "mongoose";
export const Workspace = new mongoose.Schema({
    path: { type: String, required: true },
    name: { type: String, required: true },
    createdAt: { type: Date, required: true },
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
            enum: ["claude", "codex", "cursor"],
            required: true,
            default: "claude",
        },
        // Each agent's own session/thread id, used to resume its history
        threads: { type: mongoose.Schema.Types.Mixed, default: {} },
        // One per user message that started a run; see apps/backend/tasks.ts
        tasks: { type: [mongoose.Schema.Types.Mixed], default: [] },
        // Files rolled back or restored by undo/redo since the last run ({ rolledBack, restored }), and the note built from them
        pendingNote: { type: String, required: false },
        pendingPaths: { type: mongoose.Schema.Types.Mixed, required: false },
        // Providers that already got pendingNote; reset whenever the note changes
        noteSeenBy: { type: [String], required: false },
        // Agent -> number of the last task whose context was delivered to it
        seen: { type: mongoose.Schema.Types.Mixed, required: false },
        redo: { type: mongoose.Schema.Types.Mixed, required: false },
        name: { type: String, required: false },
        // Skill names to load; empty = all discovered skills
        skills: { type: [String], default: [] },
        integrations: [
            { type: mongoose.Schema.Types.ObjectId, ref: "Integration" },
        ],
    },
    // Keep an empty threads object; by default Mongoose drops it
    { minimize: false },
);

// An MCP server or local plugin the user can enable per session.
// config holds the SDK settings (command/args/env, url/headers, or path), incl. secrets
export const Integration = new mongoose.Schema(
    {
        name: { type: String, required: true, unique: true },
        trusted: { type: Boolean, required: true, default: false },
        config: { type: mongoose.Schema.Types.Mixed, required: true },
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
    // An id already under threads.<agent> is newer, so it wins; the old field is removed either way.
    let threaded = 0;
    for await (const doc of sessions.find({ agentSessionId: { $exists: true } })) {
        try {
            const agent = typeof doc.agent === "string" ? doc.agent : "claude";
            const id = typeof doc.agentSessionId === "string" && doc.agentSessionId ? doc.agentSessionId : undefined;
            const plain = doc.threads && typeof doc.threads === "object" && !Array.isArray(doc.threads);
            if (id && plain) {
                const key = `threads.${agent}`;
                const r = await sessions.updateOne({ _id: doc._id, [key]: { $exists: false } }, { $set: { [key]: id } });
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
    return {
        renamedSessionIds: renamed.modifiedCount,
        agentSet: agentSet.modifiedCount,
        threaded,
    };
}
