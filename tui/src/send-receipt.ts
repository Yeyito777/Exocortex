import { sameAttachments } from "./image-identity";
import type { ImageAttachment, UserMessage } from "./messages";
import type { UserMessageEvent } from "./protocol";

interface Prompt {
  text: string;
  images?: ImageAttachment[];
  replyTo?: string | { id: string };
  metadata?: { replyTo?: { id: string } } | null;
}

function replyId(prompt: Prompt): string | undefined {
  return typeof prompt.replyTo === "string" ? prompt.replyTo : (prompt.replyTo ?? prompt.metadata?.replyTo)?.id;
}

/** For daemons without direct send ids a clock match is only a candidate.
 * An echo can omit the pasted bytes and carry their content ids instead. */
export function samePrompt(a: Prompt, b: Prompt): boolean {
  if (a.text !== b.text) return false;
  const left = replyId(a), right = replyId(b);
  return (!left || !right || left === right) && sameAttachments(a.images, b.images);
}

/** The conversation and sending clock have already been matched. */
export function admitsPrompt(sent: Prompt, id: string | undefined, event: UserMessageEvent): boolean {
  if (event.queueId || event.automation || id !== event.directSendId) return false;
  return id !== undefined || samePrompt(sent, event);
}

/** Compare a retained copy with a user row from the incoming history. */
export function sameHistoryPrompt(a: UserMessage, b: UserMessage, allowLegacyMatch = true): boolean {
  const left = a.metadata, right = b.metadata;
  if (!left || !right) return false;
  if (left.queueEntryId || right.queueEntryId) return left.queueEntryId === right.queueEntryId;
  if (left.startedAt !== right.startedAt) return false;
  if (left.directSendId || right.directSendId) return left.directSendId === right.directSendId;
  if (left.messageId && right.messageId) return left.messageId === right.messageId;
  return allowLegacyMatch && left.automation?.kind === right.automation?.kind && samePrompt(a, b);
}
