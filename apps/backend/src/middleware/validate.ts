// First validation issue as a readable sentence, e.g. "Invalid add-message request: Message can't be empty"
export function invalid(type: string, error: { issues: { message: string }[] }) {
    return new Error(
        `Invalid ${type} request: ${error.issues[0]?.message ?? "bad payload"}`,
    );
}
