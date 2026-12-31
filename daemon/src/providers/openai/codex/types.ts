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
    /** Instructions and host tools the thread was started with, or the instructions it was given since. */
    fingerprint: string;
    /** The same without the wording of tool descriptions (codexShape). Absent on marks from before Dec 21 2026. */
    shape?: string;
    /** The host tools and account alone (codexToolShape). Absent on marks from before Dec 25 2026. */
    toolShape?: string;
    /** A thread containing audio must be replayed as text for models that cannot hear it. */
    hasNativeAudio?: boolean;
  };
}
