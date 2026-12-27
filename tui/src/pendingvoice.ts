import type { UserMessage } from "./messages";
import type { QueuedMessage, RenderState } from "./state";
import type { SubmittedVoiceTranscription } from "./voiceinput";

const TRANSCRIBING_TEXT = "Transcribing…";
const TRANSCRIBING_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+Transcribing…/g;

export function isPendingVoicePreviewText(text: string | null | undefined): boolean {
  return !!text?.includes(TRANSCRIBING_TEXT);
}

export function normalizePendingVoicePreviewText(text: string): string {
  return text.replace(TRANSCRIBING_SPINNER_RE, "⠿ Transcribing…");
}

export function pendingVoicePreviewTextsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!isPendingVoicePreviewText(a) || !isPendingVoicePreviewText(b)) return false;
  return normalizePendingVoicePreviewText(a!) === normalizePendingVoicePreviewText(b!);
}

/** A stale snapshot can show a different spinner frame. A clock alone
 * can also belong to another client's message. */
export function samePendingVoiceEcho(message: UserMessage, live: UserMessage): boolean {
  if (message === live) return true;
  if (message.metadata?.endedAt != null || message.metadata?.messageId || message.metadata?.directSendId) return false;
  return message.metadata?.startedAt === live.metadata?.startedAt && pendingVoicePreviewTextsMatch(message.text, live.text);
}

export function messageMatchesPendingVoiceSubmission(
  message: UserMessage,
  submission: SubmittedVoiceTranscription,
  aliases: Iterable<UserMessage | null | undefined> = [],
): boolean {
  if (message === submission.message) return true;
  for (const alias of aliases) {
    if (alias && message === alias) return true;
  }

  return samePendingVoiceEcho(message, submission.message);
}

export function queuedMessageMatchesPendingVoiceSubmission(
  queuedMessage: QueuedMessage,
  submission: SubmittedVoiceTranscription,
  aliases: Iterable<QueuedMessage | null | undefined> = [],
): boolean {
  if (submission.queuedMessage && queuedMessage === submission.queuedMessage) return true;
  for (const alias of aliases) {
    if (alias && queuedMessage === alias) return true;
  }

  if (queuedMessage.id || !submission.queuedMessage) return false;
  if (queuedMessage.convId !== submission.queuedMessage.convId) return false;
  return pendingVoicePreviewTextsMatch(queuedMessage.text, submission.queuedMessage.text);
}

export function pendingVoiceSubmissionsMatch(
  candidate: SubmittedVoiceTranscription,
  target: SubmittedVoiceTranscription,
): boolean {
  return candidate === target || (candidate.convId === target.convId
    && candidate.startedAt === target.startedAt && samePendingVoiceEcho(candidate.message, target.message));
}

export function editItemLooksLikePendingVoiceSubmission(
  item: {
    text: string;
    message?: UserMessage;
    sourceMessage?: UserMessage;
    queuedMessage?: QueuedMessage;
  },
  submission: SubmittedVoiceTranscription,
): boolean {
  if (item.queuedMessage) return queuedMessageMatchesPendingVoiceSubmission(item.queuedMessage, submission);
  if (item.message || item.sourceMessage) {
    return !!item.message && messageMatchesPendingVoiceSubmission(item.message, submission)
      || !!item.sourceMessage && messageMatchesPendingVoiceSubmission(item.sourceMessage, submission);
  }
  return pendingVoicePreviewTextsMatch(item.text, submission.message.text);
}

export function removePendingVoiceEchoes(
  state: RenderState,
  submission: SubmittedVoiceTranscription,
  aliases: {
    message?: UserMessage | null;
    sourceMessage?: UserMessage | null;
    queuedMessage?: QueuedMessage | null;
  } = {},
): void {
  const messageAliases = [aliases.message, aliases.sourceMessage];
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const message = state.messages[i];
    if (message?.role !== "user") continue;
    if (messageMatchesPendingVoiceSubmission(message, submission, messageAliases)) {
      state.messages.splice(i, 1);
    }
  }

  if (state.voiceMessage && messageMatchesPendingVoiceSubmission(state.voiceMessage.message, submission, messageAliases)) {
    state.voiceMessage = null;
  }

  const queuedAliases = [aliases.queuedMessage];
  for (let i = state.queuedMessages.length - 1; i >= 0; i--) {
    const queuedMessage = state.queuedMessages[i];
    if (queuedMessageMatchesPendingVoiceSubmission(queuedMessage, submission, queuedAliases)) {
      state.queuedMessages.splice(i, 1);
    }
  }
}
