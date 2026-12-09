import { DEFAULT_MODEL_BY_PROVIDER } from "@exocortex/shared/messages";
import { createOpenAITurnSession, prewarmOpenAIConversation, streamMessage } from "./api";
import { ensureAuthenticated, hasConfiguredCredentials, login, logout, refreshTokens, verifyAuth } from "./auth";
import { FALLBACK_OPENAI_MODELS, fetchOpenAIModels } from "./models";
import { clearUsage, consumeUsageReset, getLastUsage, handleUsageHeaders, refreshRemoteUsage, refreshUsage } from "./usage";
import type { ProviderAdapter } from "../types";
import { setOpenAIRunsOwnAgentLoop } from "@exocortex/shared/messages";
import { usesCodexHarness } from "./codex/binary";

// On the Codex harness, Codex runs OpenAI conversations' agent loop (docs/codex-harness.md).
setOpenAIRunsOwnAgentLoop(usesCodexHarness);

export const openaiProvider: ProviderAdapter = {
  id: "openai",
  label: "OpenAI",
  defaultModel: DEFAULT_MODEL_BY_PROVIDER.openai,
  allowsCustomModels: true,
  supportsFastMode: true,
  models: {
    fallbackModels: FALLBACK_OPENAI_MODELS,
    fetch: fetchOpenAIModels,
  },
  auth: {
    login,
    ensureAuthenticated,
    refreshTokens,
    verifyAuth: (accessToken) => verifyAuth(accessToken),
    clearAuth: logout,
    hasConfiguredCredentials,
  },
  usage: {
    getLastUsage,
    refreshUsage,
    refreshRemoteUsage,
    consumeReset: consumeUsageReset,
    handleUsageHeaders,
    clearUsage,
  },
  streamMessage,
  createTurnSession: createOpenAITurnSession,
  prewarmConversation: prewarmOpenAIConversation,
};
