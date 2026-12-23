// Told after an undo or a redo has succeeded, so what was remembered from those tasks can follow
export async function onTasksUndone(sessionId: string, ns: number[]): Promise<void> {}
export async function onTasksRestored(sessionId: string, ns: number[]): Promise<void> {}
