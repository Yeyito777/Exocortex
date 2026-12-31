import { updateConfig } from "../configfile";
import { clearPrompt } from "../promptstate";
import { pushSystemMessage } from "../state";
import type { SlashCommand } from "./types";

export const AUDIO_COMMAND: SlashCommand = {
  name: "/audio",
  description: "Send recordings directly to Astra 6.3 and transcribe for history",
  args: [
    { name: "on", desc: "Send native voice messages when supported" },
    { name: "off", desc: "Send only the transcript" },
  ],
  handler: (text, state) => {
    const [, arg, extra] = text.trim().toLowerCase().split(/\s+/);
    if (extra || (arg && arg !== "on" && arg !== "off")) {
      pushSystemMessage(state, "Usage: /audio [on|off]");
    } else {
      const enabled = arg ? arg === "on" : !state.nativeAudio;
      updateConfig(config => { config.tui = { ...config.tui, nativeAudio: enabled }; });
      state.nativeAudio = enabled;
      pushSystemMessage(state, enabled ? "Native audio on for Astra 6.3." : "Native audio off.");
    }
    clearPrompt(state);
    return { type: "handled" };
  },
};
