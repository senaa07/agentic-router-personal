import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CreateSkillSchema, ListSkillsSchema, type AgentId, type IncomingMessgageType, type OutgoingMessageType, type SkillInfo } from "commons/types";
import { SessionModel, WorkspaceModel } from "db/client";
import { resolveIntegrations } from "../services/marketplace/resolve";
import { invalid } from "../middleware/validate";
import { getAdapter } from "../adapters/index";

// Skills the session's agent sees in its workspace, including enabled plugins' skills
async function loadSkills(sessionId: string): Promise<{ agent: AgentId; skills: SkillInfo[] }> {
    const session = await SessionModel.findById(sessionId);
    if (!session)
        throw new Error("Session not found. It may have been deleted.");
    const workspace = await WorkspaceModel.findById(session.workspace);
    if (!workspace)
        throw new Error("This session's workspace no longer exists.");
    const adapter = getAdapter(session.agent as AgentId);
    const agent = session.agent as AgentId;
    return { agent, skills: adapter.capabilities.skills ? await adapter.listCommands(workspace.path, await resolveIntegrations(workspace._id)) : [] };
}

export async function listSkills(msg: Extract<IncomingMessgageType, { type: "list-skills" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = ListSkillsSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    return {
        type: "skills",
        payload: {
            sessionId: data.sessionId,
            ...(await loadSkills(data.sessionId)),
        },
    };
}

export async function createSkill(msg: Extract<IncomingMessgageType, { type: "create-skill" }>): Promise<OutgoingMessageType> {
    const { success, data, error } = CreateSkillSchema.safeParse(
        msg.payload,
    );
    if (!success) {
        throw invalid(msg.type, error);
    }

    const session = await SessionModel.findById(data.sessionId);
    if (!session) {
        throw new Error("Session not found. It may have been deleted.");
    }
    const workspace = await WorkspaceModel.findById(session.workspace);
    if (!workspace) {
        throw new Error("This session's workspace no longer exists.");
    }

    // The session's agent's own project-skill folder (Claude: .claude/skills,
    // Codex: .agents/skills), so it also works in that agent's own CLI
    const adapter = getAdapter(session.agent as AgentId);
    if (!adapter.capabilities.skills) {
        throw new Error(`${adapter.name} doesn't support skills.`);
    }
    const dir = adapter.skillDir(workspace.path, data.name);
    const file = join(dir, "SKILL.md");
    if (await stat(file).catch(() => null)) {
        throw new Error(
            `A skill named "${data.name}" already exists in this workspace.`,
        );
    }
    await mkdir(dir, { recursive: true });
    // JSON strings are valid YAML, so the description can't break the frontmatter
    await writeFile(
        file,
        `---\nname: ${data.name}\ndescription: ${JSON.stringify(data.description)}\n---\n\n${data.body}\n`,
    );

    return {
        type: "skills",
        payload: {
            sessionId: data.sessionId,
            ...(await loadSkills(data.sessionId)),
        },
    };
}
