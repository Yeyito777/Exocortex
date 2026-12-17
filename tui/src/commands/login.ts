import { clearPrompt } from "../promptstate";
import { pushSystemMessage } from "../state";
import { buildLoginInfoMessage } from "../logininfo";
import { setChosenProvider } from "../providerselection";
import { DEFAULT_PROVIDER_ORDER, type ProviderId } from "../messages";
import type { OpenAILoginMethod } from "../protocol";
import { availableProviders, defaultModelForProvider, normalizeStateEffort, providerCompletionItems, providerSupportsFastMode } from "./shared";
import type { SlashCommand } from "./types";

function loginDescription(provider: ProviderId): string {
  switch (provider) {
    case "openai": return "Sign in with a ChatGPT account or an OpenAI API key";
    case "deepseek": return "Save a DeepSeek API key";
    case "opencode": return "Check public OpenCode Zen access";
    case "openrouter": return "Save an OpenRouter API key";
    case "anthropic": return "Sign in with a Claude subscription";
    case "gemini": return "Sign in with Google (Google AI Pro/Ultra) via the Antigravity CLI";
  }
}

function deepSeekLoginInstruction(): string {
  return [
    "DeepSeek uses API-key login.",
    "1. Create or copy an API key at https://platform.deepseek.com/api_keys",
    "2. Run: /login deepseek <api-key>",
  ].join("\n");
}

function openAILoginInstruction(): string {
  return [
    "OpenAI login commands:",
    "  /login openai [browser|code]      ChatGPT account (plan usage)",
    "  /login openai key <api-key>       OpenAI API key (billed to the API)",
    "  /login openai add [browser|code]",
    "  /login openai remove <email>",
    "",
    "Use code login on remote or headless machines. Browser login remains the default.",
    "Naming browser or code signs the current account in again even if it is still logged in.",
    "The most recent login is the one in use; /login shows which.",
    "Use /account to list or switch OpenAI accounts.",
  ].join("\n");
}

const OPENAI_ACCOUNT_ACTIONS = [
  { name: "key", desc: "Log in with an OpenAI API key (billed to the API)" },
  { name: "add", desc: "Connect another OpenAI account" },
  { name: "remove", desc: "Remove a connected OpenAI account", exact: true },
] as const;

const OPENAI_LOGIN_METHODS = [
  { name: "browser", desc: "Authenticate with a localhost browser callback" },
  { name: "code", desc: "Authenticate on any device with a one-time code" },
] as const;

function parseOpenAILoginMethod(value: string): OpenAILoginMethod | null {
  if (value === "browser") return "browser";
  if (value === "code") return "code";
  return null;
}

export const LOGIN_COMMAND: SlashCommand = {
  name: "/login",
  description: "Show login status or authenticate with a provider",
  args: [...DEFAULT_PROVIDER_ORDER].map((provider) => ({
    name: provider,
    desc: loginDescription(provider),
  })),
  getArgs: (state) => ({
    "/login": providerCompletionItems(state),
    "/login openai": [...OPENAI_LOGIN_METHODS, ...OPENAI_ACCOUNT_ACTIONS],
    "/login openai add": [...OPENAI_LOGIN_METHODS],
  }),
  handler: (text, state) => {
    const parts = text.trim().split(/\s+/).filter(Boolean);
    const providers = availableProviders(state);

    if (parts.length > 4) {
      pushSystemMessage(state, `Usage: /login [${providers.join("|")}]${providers.includes("deepseek") ? " or /login deepseek <api-key>" : ""}`);
      clearPrompt(state);
      return { type: "handled" };
    }

    const provider = parts[1] as ProviderId | undefined;
    const arg = parts[2];
    const extra = parts[3];
    if (!provider) {
      pushSystemMessage(state, buildLoginInfoMessage(state));
      clearPrompt(state);
      return { type: "handled" };
    }

    if (!providers.includes(provider)) {
      pushSystemMessage(state, `Unknown provider: ${provider}. Available: ${providers.join(", ")}`);
      clearPrompt(state);
      return { type: "handled" };
    }

    let apiKey: string | undefined;
    let action: "add" | "remove" | undefined;
    let target: string | undefined;
    let method: OpenAILoginMethod | undefined;

    if (provider === "deepseek" || provider === "openrouter") {
      apiKey = arg;
      if (!apiKey) {
        pushSystemMessage(state, provider === "deepseek" ? deepSeekLoginInstruction() : "Create a key at https://openrouter.ai/settings/keys, then run /login openrouter <api-key>.");
        clearPrompt(state);
        return { type: "handled" };
      }
      if (extra) {
        pushSystemMessage(state, `Usage: /login ${provider} <api-key>`);
        clearPrompt(state);
        return { type: "handled" };
      }
    } else if (provider === "openai") {
      if (arg === "key") {
        apiKey = extra;
        if (!apiKey) {
          pushSystemMessage(state, "Create a key at https://platform.openai.com/api-keys, then run /login openai key <api-key>.");
          clearPrompt(state);
          return { type: "handled" };
        }
      } else if (arg) {
        const directMethod = parseOpenAILoginMethod(arg);
        if (directMethod) {
          if (extra) {
            pushSystemMessage(state, openAILoginInstruction());
            clearPrompt(state);
            return { type: "handled" };
          }
          method = directMethod;
        } else if (arg !== "add" && arg !== "remove") {
          pushSystemMessage(state, openAILoginInstruction());
          clearPrompt(state);
          return { type: "handled" };
        } else {
          action = arg;
          if (action === "add" && extra) {
            const addMethod = parseOpenAILoginMethod(extra);
            if (!addMethod) {
              pushSystemMessage(state, openAILoginInstruction());
              clearPrompt(state);
              return { type: "handled" };
            }
            method = addMethod;
          } else if (action === "remove") {
            target = extra;
          }
        }
      }
    } else if (arg) {
      pushSystemMessage(state, `Extra arguments are only supported for OpenAI account management and DeepSeek API-key login. Use /login ${provider}.`);
      clearPrompt(state);
      return { type: "handled" };
    }

    if (!state.convId && action !== "remove") {
      setChosenProvider(state, provider);
      const nextModel = defaultModelForProvider(state, provider) ?? state.model;
      state.model = nextModel;
      normalizeStateEffort(state, provider, nextModel);
      if (!providerSupportsFastMode(state, provider)) state.fastMode = false;
    }

    clearPrompt(state);
    return { type: "login", provider, ...(apiKey ? { apiKey } : {}), ...(action ? { action } : {}), ...(target ? { target } : {}), ...(method ? { method } : {}) };
  },
};
