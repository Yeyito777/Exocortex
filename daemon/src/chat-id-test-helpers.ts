/**
 * Tests that read a top-level conversation's user messages: his typed text
 * ends with a chat id line the model reads (owner-chat.ts ownerChatPrompt);
 * compare what he typed.
 */
import { splitOwnerMessageId } from "@exocortex/shared/messages";

export function withoutChatId<T>(content: T): T {
  if (typeof content === "string") return splitOwnerMessageId(content).text as T;
  if (Array.isArray(content)) {
    return content.map(block => block && typeof block === "object" && block.type === "text" && typeof block.text === "string"
      ? { ...block, text: splitOwnerMessageId(block.text).text }
      : block) as T;
  }
  return content;
}
