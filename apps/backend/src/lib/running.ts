
// Sessions with an agent run in progress -> the controller that stops it. Shared across connections.
// ponytail: in-memory, so it only works with a single backend process
export const runningSessions = new Map<string, AbortController>();

// Projects where an undo, redo or integration change is working: no run may start there meanwhile
// ponytail: in-memory, so it only works with a single backend process
export const busyWorkspaces = new Set<string>();

// The local model of each run in progress, once per run: such a model can't be deleted
export const modelsInUse: string[] = [];
// Set by the server: the page shows which models are in use
export const onModelUse: { changed?: () => void } = {};
