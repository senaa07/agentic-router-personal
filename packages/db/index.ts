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
        // Before storage 2; now in the messages and tasks collections. Read only by the migration
        conversation: { type: [mongoose.Schema.Types.Mixed], default: [] },
        storage: { type: Number, required: false }, // 2: messages and tasks are in their own collections
        convertError: { type: String, required: false }, // why it could not get there
        // The number of the last message, and what the page shows of a chat without loading its messages
        lastSeq: { type: Number, default: 0 },
        count: { type: Number, default: 0 },
        lastTask: { type: Number, default: 0 },
        title: { type: String, required: false }, // the start of the first prompt
        totals: { type: mongoose.Schema.Types.Mixed, default: {} },
        updatedAt: { type: Date, default: () => new Date() },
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
        tasks: { type: [mongoose.Schema.Types.Mixed], default: [] }, // before storage 2
        // Files rolled back or restored by undo/redo since the last run ({ rolledBack, restored }), and the note built from them
        pendingNote: { type: String, required: false },
        pendingPaths: { type: mongoose.Schema.Types.Mixed, required: false },
        // Providers that already got pendingNote; reset whenever the note changes
        noteSeenBy: { type: [String], required: false },
        // Agent -> number of the last task whose context was delivered to it
        seen: { type: mongoose.Schema.Types.Mixed, required: false },
        redo: { type: mongoose.Schema.Types.Mixed, required: false },
        // The last task the memory has read, and agent -> when the memory was last given to it
        memoryUpTo: { type: Number, required: false },
        told: { type: mongoose.Schema.Types.Mixed, required: false },
        // Claude's /code-review result ({ agent, text }): its next run is told, once
        pendingReview: { type: mongoose.Schema.Types.Mixed, required: false },
        // Providers whose thread was compacted: the next message carries the memory and the rules again
        compacted: { type: [String], required: false },
        // Agent -> ids of the entries and task summaries its thread was given (newest 500)
        given: { type: mongoose.Schema.Types.Mixed, required: false },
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

const { ObjectId, Mixed } = mongoose.Schema.Types;

// One document per message. s: session, seq: its place in the chat, mid: the id the page knows, n: its task
export const ChatMessage = new mongoose.Schema(
    { s: { type: ObjectId, required: true }, seq: { type: Number, required: true }, mid: { type: String, required: true }, n: Number, role: { type: String, required: true }, payload: { type: Mixed, required: true }, at: { type: Date, required: true } },
    { minimize: false, versionKey: false },
);
ChatMessage.index({ s: 1, seq: 1 }, { unique: true });
ChatMessage.index({ s: 1, mid: 1 }, { unique: true });
ChatMessage.index({ s: 1, n: 1, seq: 1 }); // the messages of a task, wherever it is in the chat
// Prompts only: an index over answers too would be larger than the data
ChatMessage.index({ "payload.message": "text" }, { partialFilterExpression: { role: "user" }, default_language: "none" });

// One document per task: the fields of Task in commons, plus s and base (the snapshot before step 1, never sent to the browser)
export const ChatTask = new mongoose.Schema({ s: { type: ObjectId, required: true }, n: { type: Number, required: true }, messageId: String, status: String }, { strict: false, minimize: false, versionKey: false });
ChatTask.index({ s: 1, n: 1 }, { unique: true });
ChatTask.index({ status: 1 }, { partialFilterExpression: { status: "running" } });
ChatTask.index({ s: 1, status: 1, n: -1 });
ChatTask.index({ s: 1, continues: 1 }, { partialFilterExpression: { continues: { $exists: true } } });

// One fact, rule or preference; the fields of MemoryEntry in commons
export const Memory = new mongoose.Schema(
    { kind: { type: String, required: true }, scope: { type: String, required: true }, scopeId: { type: String, required: true }, key: String, text: { type: String, required: true }, saidBy: { type: String, required: true }, source: Mixed, status: { type: String, required: true, default: "active" }, statusBefore: String, replacedBy: String, edited: Boolean, claimed: Boolean, replaces: String, validUntil: Date, waiting: { type: [String], default: undefined }, files: Mixed, pinned: { type: Boolean, default: false }, lastUsedAt: Date },
    { timestamps: true, versionKey: false },
);
Memory.index({ scopeId: 1, status: 1, kind: 1 });
Memory.index({ scopeId: 1, key: 1 }, { unique: true, partialFilterExpression: { status: "active", key: { $exists: true } } });
Memory.index({ "source.sessionId": 1, "source.n": 1 });

// What happened, short. Level 0: one task; 1: up to 50 tasks; 2: up to 50 of level 1
export const Summary = new mongoose.Schema(
    { s: { type: ObjectId, required: true }, level: { type: Number, required: true }, fromN: { type: Number, required: true }, toN: { type: Number, required: true }, text: { type: String, required: true }, at: { type: Date, default: () => new Date() }, w: ObjectId, asked: String, plain: Boolean }, // w: the chat's project, asked: the start of the prompt; for memory/recall.ts
    { versionKey: false },
);
Summary.index({ s: 1, level: 1, fromN: 1 }, { unique: true });
Summary.index({ w: 1, level: 1, at: -1 }); // a project's newest
Summary.index({ w: 1, text: "text", asked: "text" }, { default_language: "none", partialFilterExpression: { level: 0 } }); // a name in one of the older

// The meaning of an entry or task summary as numbers (binary float32), see services/memory/vectors.ts. w: its scope or project
export const Vector = new mongoose.Schema(
    { ref: { type: String, required: true }, w: { type: String, required: true }, model: String, hash: String, v: Buffer },
    { versionKey: false },
);
Vector.index({ ref: 1 }, { unique: true });
Vector.index({ w: 1, model: 1 });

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

Session.index({ workspace: 1, updatedAt: -1, _id: -1 }); // a project's list, newest first

export const ChatMessageModel = mongoose.model("ChatMessage", ChatMessage, "messages");
export const ChatTaskModel = mongoose.model("ChatTask", ChatTask, "tasks");
export const MemoryModel = mongoose.model("Memory", Memory, "memories");
export const VectorModel = mongoose.model("Vector", Vector, "vectors");
export const SummaryModel = mongoose.model("Summary", Summary, "summaries");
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
