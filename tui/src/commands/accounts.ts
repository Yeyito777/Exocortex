import { clearPrompt } from "../promptstate";
import type { SlashCommand } from "./types";

/** `/accounts` opens the Accounts screen (also `g a` in normal mode or a click on usage). */
export const ACCOUNTS_COMMAND: SlashCommand = {
  name: "/accounts",
  description: "Show every Claude, OpenAI and Gemini account: sign-in, usage, conversations (g a)",
  handler: (_text, state) => {
    clearPrompt(state);
    return { type: "open_accounts" };
  },
};
