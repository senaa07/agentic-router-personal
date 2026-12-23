import { join } from "node:path";

// AGENTICROUTER_ROOT: where tests keep the app's data
export const ROOT = process.env.AGENTICROUTER_ROOT ?? join(import.meta.dir, "../../../../.AgenticRouter");
