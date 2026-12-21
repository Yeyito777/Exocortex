export interface CodexAssistantProviderData {
  codex: {
    /** Codex app-server thread that holds this point of the conversation. */
    threadId: string;
    /** Unique per committed point; the thread continues only from its newest (prompt.ts). */
    mark: string;
    /** Only final assistant messages can anchor a fork. Tool rounds are inside a turn. */
    completedTurnId?: string;
    /** Threads run in their workspace. */
    cwd: string;
    /** Instructions and host tools the thread was started with (a thread keeps them). */
    fingerprint: string;
    /** The same without the wording of tool descriptions (codexShape). Absent on marks from before Dec 21 2026. */
    shape?: string;
  };
}
