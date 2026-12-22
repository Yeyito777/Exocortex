/**
 * The OpenAI provider's Codex harness entry (docs/codex-harness.md): which
 * requests run on Codex, and running them on the current OpenAI login (the
 * ChatGPT account's tokens, or the API key).
 *
 * Conversation turns (a conversation, Exocortex's tool surface) run on Codex
 * when `providers.openai.harness` is "codex". Everything else stays on the
 * native provider: helper calls (titles, summaries), native compaction, app
 * conversations, the Daybreak model, and everything under /proxy (whose
 * forwarder token only Exocortex's own requests can use).
 */

import { isDaybreakModelId } from "@exocortex/shared/daybreak";
import { getAppRecord } from "../../../app-registry";
import { createAbortError } from "../../../abort";
import type { ApiMessage, ModelId } from "../../../messages";
import { NonRetryableProviderError } from "../../errors";
import type { StreamCallbacks, StreamOptions, StreamResult } from "../../types";
import { providerProxyRoute } from "../../../provider-proxy/route";
import { getVerifiedSession, type VerifiedOpenAISession } from "../auth";
import type { CodexChatGPTTokens } from "./server";
import { usesCodexHarness } from "./binary";
import { shouldRetryOpenAIUsageLimitReset, USAGE_LIMIT_RESET_BUFFER_MS, waitForUsageLimitReset } from "../usage-limit";
import { usageLimitResetAt } from "../usage";
import { CodexUsageLimitError, runCodexTurn } from "./turn";

export function codexHandlesRequest(model: ModelId, options: StreamOptions): boolean {
  if (!usesCodexHarness()) return false;
  const convId = options.tracking?.source === "conversation" ? options.tracking.conversationId : undefined;
  if (!convId || !Array.isArray(options.tools) || options.tools.length === 0) return false;
  if (options.compaction || options.preferHttp || options.claudeCodeApp) return false;
  if (isDaybreakModelId(model)) return false;
  if (providerProxyRoute("openai")) return false;
  return !getAppRecord(convId);
}

export const CODEX_NEEDS_ACCOUNT_ID = "The ChatGPT login has no workspace account id, which the Codex harness needs. Log in again with `/login openai`, or set providers.openai.harness to \"native\".";

function chatGPTTokens(session: VerifiedOpenAISession): CodexChatGPTTokens {
  if (session.kind === "api_key" || !session.accountId) throw new NonRetryableProviderError(CODEX_NEEDS_ACCOUNT_ID);
  return { accessToken: session.accessToken, chatgptAccountId: session.accountId, chatgptPlanType: null };
}

/**
 * Codex's ChatGPT token refresh, answered from Exocortex's own login: the
 * stored token if Exocortex has already replaced the rejected one, otherwise
 * a refresh done by Exocortex (auth.ts), which alone holds the refresh token.
 */
export async function refreshCodexChatGPTTokens(rejectedAccessToken: string): Promise<CodexChatGPTTokens> {
  const current = await getVerifiedSession({ chatgptOnly: true });
  if (current.accessToken !== rejectedAccessToken) return chatGPTTokens(current);
  return chatGPTTokens(await getVerifiedSession({ chatgptOnly: true, forceRefresh: true }));
}

/**
 * Run a conversation turn on Codex. At the ChatGPT plan's usage limit it waits
 * for the reset and goes on: the tool rounds done so far are in `messages` (the
 * agent loop's live array), so the next run continues the thread after them.
 */
export async function streamCodexMessage(
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions,
): Promise<StreamResult> {
  while (true) {
    // Read again after a wait: hours later the login has a new token.
    const session = await getVerifiedSession();
    if (options.signal?.aborted) throw createAbortError();
    try {
      return await runOnLogin(session, messages, model, callbacks, options);
    } catch (error) {
      if (!(error instanceof CodexUsageLimitError) || !shouldRetryOpenAIUsageLimitReset()) throw error;
      const resetAt = await usageLimitResetAt(session);
      if (options.signal?.aborted) throw createAbortError();
      if (resetAt === null) throw error;
      const resetDelayMs = Math.max(0, resetAt - Date.now()) + USAGE_LIMIT_RESET_BUFFER_MS;
      await waitForUsageLimitReset({ message: error.message, resetAt, resetDelayMs }, callbacks, options.signal);
    }
  }
}

function runOnLogin(
  session: VerifiedOpenAISession,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions,
): Promise<StreamResult> {
  const convId = options.tracking!.conversationId!;
  if (session.kind === "api_key") {
    return runCodexTurn(convId, messages, model, callbacks, options, {
      auth: { type: "apiKey", apiKey: session.accessToken }, accountKey: session.accountKey ?? null,
    });
  }
  const tokens = chatGPTTokens(session);
  return runCodexTurn(convId, messages, model, callbacks, options, {
    auth: { type: "chatgptAuthTokens", ...tokens },
    refresher: refreshCodexChatGPTTokens,
    accountKey: null,
    threadScope: `chatgpt:${tokens.chatgptAccountId}`,
  });
}
