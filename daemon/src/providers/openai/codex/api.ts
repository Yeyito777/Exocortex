/**
 * The OpenAI provider's Codex harness entry (docs/codex-harness.md): which
 * requests run on Codex, and running them on the API key.
 *
 * Conversation turns (a conversation, Exocortex's tool surface) run on Codex
 * when `providers.openai.harness` is "codex". Everything else stays on the
 * native provider: helper calls (titles, summaries), native compaction, app
 * conversations, and the Daybreak model.
 */

import { isDaybreakModelId } from "@exocortex/shared/daybreak";
import { getAppRecord } from "../../../app-registry";
import { createAbortError } from "../../../abort";
import type { ApiMessage, ModelId } from "../../../messages";
import { NonRetryableProviderError } from "../../errors";
import type { StreamCallbacks, StreamOptions, StreamResult } from "../../types";
import { getVerifiedSession } from "../auth";
import { usesCodexHarness } from "./binary";
import { runCodexTurn } from "./turn";

export function codexHandlesRequest(model: ModelId, options: StreamOptions): boolean {
  if (!usesCodexHarness()) return false;
  const convId = options.tracking?.source === "conversation" ? options.tracking.conversationId : undefined;
  if (!convId || !Array.isArray(options.tools) || options.tools.length === 0) return false;
  if (options.compaction || options.preferHttp || options.claudeCodeApp) return false;
  if (isDaybreakModelId(model)) return false;
  return !getAppRecord(convId);
}

export const CODEX_NEEDS_API_KEY = "The Codex harness runs on an OpenAI API key, and none is set. Log in with `/login openai key <api-key>`, or set providers.openai.harness to \"native\".";

export async function streamCodexMessage(
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions,
): Promise<StreamResult> {
  const convId = options.tracking!.conversationId!;
  const session = await getVerifiedSession();
  if (options.signal?.aborted) throw createAbortError();
  if (session.kind !== "api_key") throw new NonRetryableProviderError(CODEX_NEEDS_API_KEY);
  return runCodexTurn(convId, messages, model, callbacks, options, { apiKey: session.accessToken, accountKey: session.accountKey ?? null });
}
