
// Sessions with an agent run in progress -> the controller that stops it. Shared across connections.
// ponytail: in-memory, so it only works with a single backend process
export const runningSessions = new Map<string, AbortController>();

// Projects where an undo, redo or integration change is working: no run may start there meanwhile
// ponytail: in-memory, so it only works with a single backend process
export const busyWorkspaces = new Set<string>();
