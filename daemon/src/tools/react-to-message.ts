/**
 * react_to_message — the agent reacts to one of the owner's messages with an
 * emoji (docs/owner-chat.md): an answer that needs no words, or an
 * acknowledgement before the result. The reaction shows under his message in
 * the chat only; it is never pushed. The orchestrator does it
 * (ToolExecutionContext.reactToMessage), present only where send_user_message is.
 */

import { REACT_TO_MESSAGE_TOOL } from "@exocortex/shared/messages";
import { isSingleEmoji } from "../owner-chat";
import { chatIdArgument, unknownTargetText } from "./send-user-message";
import { toolTextSource } from "./tool-text";
import type { Tool } from "./types";

const TEXT = toolTextSource(REACT_TO_MESSAGE_TOOL);

export const reactToMessage: Tool = {
  name: REACT_TO_MESSAGE_TOOL,
  get description() { return TEXT.description(); },
  get systemHint() { return TEXT.hint(); },
  inputSchema: {
    type: "object",
    properties: {
      message_id: { type: "string", description: "The [msg:ID] after their message." },
      emoji: { type: "string", description: "One emoji." },
    },
    required: ["message_id", "emoji"],
    additionalProperties: false,
  },
  display: { label: "React", color: "#82aaff" },
  summarize(input) {
    const emoji = typeof input.emoji === "string" ? input.emoji.trim() : "";
    return { label: "React", detail: emoji };
  },
  async execute(input, context) {
    const id = typeof input.message_id === "string" ? chatIdArgument(input.message_id) : "";
    if (!id) return { output: "message_id must be the [msg:ID] after their message.", isError: true };
    const emoji = typeof input.emoji === "string" ? input.emoji.trim() : "";
    if (!isSingleEmoji(emoji)) return { output: "Nothing was sent: emoji must be one emoji.", isError: true };
    if (!context?.reactToMessage) {
      return {
        output: "Nothing was sent: this conversation doesn't talk to the user directly. As a subagent, your final response is your report to your parent conversation; use exo message to reach it sooner.",
        isError: true,
      };
    }
    const reacted = await context.reactToMessage({ messageId: id, emoji, ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}) });
    if ("unknownTarget" in reacted) return { output: unknownTargetText(reacted.unknownTarget), isError: true };
    return { output: `Reacted ${emoji} to their message.`, isError: false };
  },
};
