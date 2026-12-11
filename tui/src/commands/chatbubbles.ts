import { saveBubbleSidePreference } from "../chatbubbles";
import { clearPrompt } from "../promptstate";
import { pushSystemMessage } from "../state";
import type { SlashCommand } from "./types";

export const CHAT_BUBBLES_COMMAND: SlashCommand = {
  name: "/chat-bubbles",
  description: "Show or set which side your messages sit on (saved locally)",
  args: [
    { name: "right", desc: "At the right, text right-aligned (default)" },
    { name: "left", desc: "At the left, text left-aligned" },
  ],
  handler: (text, state) => {
    const parts = text.trim().split(/\s+/);
    const arg = parts[1]?.toLowerCase();
    if (parts.length > 2 || (arg !== undefined && arg !== "left" && arg !== "right")) {
      pushSystemMessage(state, "Usage: /chat-bubbles [left|right]");
    } else if (arg === undefined) {
      pushSystemMessage(state, `Your messages: ${state.chatBubbles}.`);
    } else {
      saveBubbleSidePreference(arg);
      state.chatBubbles = arg;
      pushSystemMessage(state, `Your messages: ${arg}.`);
    }
    clearPrompt(state);
    return { type: "handled" };
  },
};
