import { clearPrompt } from "../promptstate";
import { autocompleteAccountLabel } from "../privacy";
import { pushSystemMessage } from "../state";
import type { SlashCommand } from "./types";

function claudeAccountItems(state: Parameters<NonNullable<SlashCommand["getArgs"]>>[0]) {
  return (state.accountsSnapshotCache?.claude.accounts ?? []).map(account => ({ name: account.id, desc: "Claude account" }));
}

function openAIAccountItems(state: Parameters<NonNullable<SlashCommand["getArgs"]>>[0]) {
  const accounts = state.authInfoByProvider.openai.accounts ?? [];
  return accounts.map((account, index) => {
    const label = autocompleteAccountLabel(state, account, index);
    const plan = account.subscriptionType ? ` · ${account.subscriptionType}` : "";
    const current = account.current ? " · current" : "";
    return {
      name: label,
      desc: `OpenAI account${plan}${current}`,
    };
  });
}

/** `/account claude …` and `/account anthropic …` manage Claude accounts. */
const CLAUDE_ALIASES = new Set(["claude", "anthropic"]);

const CLAUDE_ACTIONS = [
  { name: "add", desc: "Register another Claude account (its own Claude Code config dir)" },
  { name: "remove", desc: "Unregister a Claude account (its login is left as is)", exact: true },
  { name: "route", desc: "How new work picks an account: pace, order or prefer <account>" },
  { name: "ends", desc: "Set when an account's subscription ends (YYYY-MM-DD or ISO time), or clear" },
  { name: "pause", desc: "Keep an account out of new work" },
  { name: "resume", desc: "Let a paused account take new work again" },
] as const;

const ROUTE_MODES = [
  { name: "pace", desc: "The account furthest behind its weekly pace (default)" },
  { name: "order", desc: "The first account in order that can take it" },
  { name: "prefer", desc: "One account while it can take it, else by pace" },
] as const;

const CLAUDE_USAGE = "Usage: /account claude [add <name> [config-dir] | remove <name> | route pace|order|prefer <name> | ends <name> <YYYY-MM-DD|ISO time|clear> | pause <name> | resume <name>]";

export const ACCOUNT_COMMAND: SlashCommand = {
  name: "/account",
  description: "List or switch OpenAI accounts; list, add or remove Claude accounts",
  getArgs: (state) => ({
    "/account": [
      { name: "claude", desc: "Claude accounts: status, usage, add/remove" },
      ...openAIAccountItems(state),
    ],
    "/account claude": [...CLAUDE_ACTIONS],
    "/account anthropic": [...CLAUDE_ACTIONS],
    "/account claude route": [...ROUTE_MODES],
    "/account claude route prefer": claudeAccountItems(state),
    "/account claude ends": claudeAccountItems(state),
    "/account claude pause": claudeAccountItems(state),
    "/account claude resume": claudeAccountItems(state),
  }),
  handler: (text, state) => {
    const parts = text.trim().split(/\s+/).filter(Boolean);

    if (parts[1] && CLAUDE_ALIASES.has(parts[1].toLowerCase())) {
      clearPrompt(state);
      const action = parts[2]?.toLowerCase();
      if (!action) return { type: "account", provider: "anthropic" };
      if (action === "route") {
        const mode = parts[3]?.toLowerCase();
        const ok = mode === "prefer" ? parts.length === 5 : (mode === "pace" || mode === "order") && parts.length === 4;
        if (!ok) {
          pushSystemMessage(state, CLAUDE_USAGE);
          return { type: "handled" };
        }
        return { type: "account", provider: "anthropic", action, mode: mode as "pace" | "order" | "prefer", ...(mode === "prefer" ? { target: parts[4] } : {}) };
      }
      if (action === "ends") {
        if (parts.length !== 5) {
          pushSystemMessage(state, CLAUDE_USAGE);
          return { type: "handled" };
        }
        const when = parts[4].toLowerCase() === "clear" ? null : parts[4];
        return { type: "account", provider: "anthropic", action, target: parts[3], endsAt: when };
      }
      if ((action === "pause" || action === "resume") && parts.length === 4) {
        return { type: "account", provider: "anthropic", action, target: parts[3] };
      }
      if ((action !== "add" && action !== "remove") || !parts[3] || parts.length > (action === "add" ? 5 : 4)) {
        pushSystemMessage(state, CLAUDE_USAGE);
        return { type: "handled" };
      }
      return {
        type: "account",
        provider: "anthropic",
        action,
        target: parts[3],
        ...(action === "add" && parts[4] ? { configDir: parts[4] } : {}),
      };
    }

    if (parts.length > 2) {
      clearPrompt(state);
      return { type: "handled" };
    }

    const target = parts[1];
    clearPrompt(state);
    return { type: "account", provider: "openai", ...(target ? { target } : {}) };
  },
};
