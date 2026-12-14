// Who may open a WebSocket to the backend: only the app's own pages, whole origins compared
const DEFAULT_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"];

// `allowed` is the comma-separated APP_ORIGINS; when set it replaces the defaults
export function originAllowed(origin: string | undefined, allowed = process.env.APP_ORIGINS): boolean {
    if (!origin) return false;
    const list = allowed?.trim() ? allowed.split(",").map((o) => o.trim()) : DEFAULT_ORIGINS;
    return list.includes(origin);
}
