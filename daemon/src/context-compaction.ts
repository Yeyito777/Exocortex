import { voiceTextContent } from "./voice-clips";
import { runsOwnAgentLoop } from "@exocortex/shared/messages";
import { isolatedRoute } from "./provider-proxy/route";
import { streamMessage } from "./api";
import { openAIWireModel } from "@exocortex/shared/daybreak";
import { log } from "./log";
import { findStoredImage, imageIdForBytes, putImageBytes, sniffImage } from "./attachments";
import {
  createModelVisibleSystemNotice,
  isReplayHistoryMessage,
  isModelVisibleSystemNotice,
  isValidActiveContextCached,
  type ActiveContext,
  type ApiContentBlock,
  type ApiMessage,
  type Conversation,
  type EffortLevel,
  type ModelId,
  type ProviderId,
  type TokenTrackingContext,
  type StoredMessage,
} from "./messages";
import {
  ANTHROPIC_IMAGE_MAX_TOKENS, OPENAI_IMAGE_MAX_TOKENS, anthropicImageTokenEstimate,
  contextMessageCharBreakdown, contextMessageChars, sumContextTokenBreakdown,
} from "./context-token-attribution";
import { MAX_OPENAI_INPUT_IMAGES, OMITTED_OLDER_IMAGE_TEXT } from "./providers/openai/constants";
import type { ProviderTurnSession, ServiceTier, StreamCallbacks, StreamOptions, StreamRequestBudget, StreamResult } from "./providers/types";
import { isNonRetryableProviderError, isContextWindowProviderError } from "./providers/errors";
import { assistantProvider, HANDOFF_HEADER, HANDOFF_FOOTER, MAX_HANDOFF_IMAGES, writeHandoff } from "./providers/handoff";
import { isPlainUserMessage } from "./providers/anthropic/prompt";
import { getMaxContext } from "./providers/registry";
import { assertCanonicalMessage, isArchivedMessage, archiveWindow, lacksOlderMessages } from "./conversation-window";

export const AUTO_COMPACTION_FRACTION = 0.9;
const OPENAI_RETAINED_USER_TOKENS = 64_000;
const PLAINTEXT_RETAINED_USER_TOKENS = 20_000;
const SUMMARY_MAX_OUTPUT_TOKENS = 12_000;
// OpenAI sends a summary's text only once all of it is written: 3-4 minutes of
// silence for one segment, over 5 for the merge at high effort (Dec 25 2026).
const SUMMARY_MAX_SILENCE_MS = 15 * 60_000;
// OpenAI's normal transient-error loop allows eight retries after the initial
// request. Native compaction shares one operation-wide budget with that loop.
const NATIVE_REQUEST_MAX_ATTEMPTS = 9;
// Completed but malformed checkpoint responses retain their narrower semantic
// retry policy; they are not transport errors and do not use exponential backoff.
const INVALID_NATIVE_RESPONSE_MAX_ATTEMPTS = 4;

const SUMMARY_SYSTEM_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another language model that will continue the conversation.

Include:
- the user's goals, requirements, and preferences
- important decisions and why they were made
- work already completed and its results
- exact files, commands, APIs, identifiers, and errors that still matter
- current task state and the next concrete steps
- unresolved questions, risks, and constraints

Be concise but preserve operational detail. Do not continue the task. Output only the handoff summary.`;

const IMAGE_REFERENCE_INSTRUCTION = "Images appear as references without their pixels: keep each image's path (or image_id) together with what the conversation says it shows, so it can be opened again.";

const SUMMARY_PREFIX = "Another language model started this task and produced the following continuation checkpoint. Use it as working context while honoring the original user messages that follow or precede it:\n\n";

class InvalidNativeCompactionResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidNativeCompactionResponseError";
  }
}

export type CompactionReason = "pre_turn" | "tool_round" | "context_error" | "provider_switch" | "manual";

export interface ContextCompactionOptions {
  provider: ProviderId;
  model: ModelId;
  system?: string;
  signal?: AbortSignal;
  tools?: unknown[];
  effort?: EffortLevel;
  serviceTier?: ServiceTier;
  cyberAccessProgram?: StreamOptions["cyberAccessProgram"];
  promptCacheKey?: string;
  tracking?: TokenTrackingContext;
  turnSession?: ProviderTurnSession;
  contextLimit?: number | null;
  accountScope?: string;
  codexWindowId?: string;
  codexTurnId?: string;
  codexTurnStartedAtMs?: number;
  reason?: CompactionReason;
  onHeaders?: (headers: Headers) => void;
  /** Native OpenAI retry events; plaintext summary retries remain intentionally hidden. */
  onNativeRetry?: StreamCallbacks["onRetry"];
  /** Called immediately before OpenAI native compaction falls back to plaintext. */
  onPlaintextFallback?: (warning: string) => void;
  /** Test seam for provider streaming. Production always uses streamMessage. */
  streamMessageFn?: typeof streamMessage;
  /** Runs each provider request inside the turn's network, /proxy and usage-limit waits. */
  withProviderWaits?: (provider: ProviderId, request: () => Promise<StreamResult>) => Promise<StreamResult>;
}

function sendCompactionRequest(
  options: ContextCompactionOptions,
  provider: ProviderId,
  request: () => Promise<StreamResult>,
): Promise<StreamResult> {
  return options.withProviderWaits ? options.withProviderWaits(provider, request) : request();
}

export interface ContextCompactionResult {
  messages: ApiMessage[];
  kind: ActiveContext["kind"];
  /** Verified provider account scope that produced an opaque checkpoint. */
  accountScope?: string;
  inputTokens?: number;
  outputTokens?: number;
}

function hasProviderScopedReplayData(messages: ApiMessage[]): boolean {
  return messages.some((message) => {
    const openai = message.providerData?.openai;
    return (openai?.compactionItems?.length ?? 0) > 0
      || (openai?.reasoningItems?.length ?? 0) > 0;
  });
}

function hasProviderScopedReplayDataInMessage(message: ApiMessage | Conversation["messages"][number]): boolean {
  const openai = message.providerData?.openai;
  return (openai?.compactionItems?.length ?? 0) > 0
    || (openai?.reasoningItems?.length ?? 0) > 0;
}

function hasExactOpenAIScope(
  provider: ProviderId,
  model: ModelId,
  accountScope: string | undefined,
  scopedProvider: ProviderId,
  scopedModel: ModelId,
  scopedAccount: string | undefined,
): boolean {
  return provider === "openai"
    && scopedProvider === provider
    && openAIWireModel(scopedModel) === openAIWireModel(model)
    && scopedAccount === accountScope;
}

function isMessageProviderDataCompatible(
  message: ApiMessage | Conversation["messages"][number],
  provider: ProviderId,
  model: ModelId,
  accountScope: string | undefined,
  allowLegacyUnscoped: boolean,
  allowLegacyCompaction = false,
): boolean {
  if (!hasProviderScopedReplayDataInMessage(message)) return true;
  if (provider !== "openai") return false;
  const scope = message.providerData?.openai?.replayScope;
  const compactionOnly = (message.providerData?.openai?.compactionItems?.length ?? 0) > 0
    && (message.providerData?.openai?.reasoningItems?.length ?? 0) === 0;
  if (!scope) return allowLegacyUnscoped || (compactionOnly && allowLegacyCompaction);
  // Native compaction items are portable across OpenAI models on the same
  // account (live-verified Sol -> Astra). Ordinary reasoning items still use
  // their original model scope; do not broaden that separate replay contract.
  return scope.accountScope === accountScope
    && (openAIWireModel(scope.model) === openAIWireModel(model) || (compactionOnly && accountScope != null));
}

/**
 * A value of the transcript for the replay, which must never alias a part of it
 * that can still change. What the hash proofs cover is frozen all the way down
 * (freezeReplayContent), so it is shared: copying it doubled a long chat's
 * memory for every turn. The rest is JSON.
 */
function forReplay<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) return value.map(forReplay) as T;
  if (Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) copy[key] = forReplay((value as Record<string, unknown>)[key]);
  return copy as T;
}

function asApiMessage(
  message: Conversation["messages"][number],
  stripProviderScopedData = false,
  textOnlyVoice = false,
): ApiMessage {
  assertCanonicalMessage(message);
  let content = forReplay(message.content);
  if (textOnlyVoice && message.role === "user" && message.metadata?.audio) {
    content = voiceTextContent(content);
  }
  if (stripProviderScopedData && message.role === "assistant" && Array.isArray(content)) {
    let preservedThinking = false;
    content = content.map((block): ApiContentBlock => {
      if (block.type !== "thinking") return block;
      preservedThinking = true;
      return {
        type: "text",
        text: `[Prior assistant reasoning summary]\n${block.thinking}`,
      };
    });
    if (!preservedThinking) {
      const summaries = message.providerData?.openai?.reasoningItems
        ?.flatMap((item) => item.summaries ?? [])
        .filter(Boolean);
      if (summaries?.length) {
        content.push({
          type: "text",
          text: `[Prior assistant reasoning summary]\n${summaries.join("\n")}`,
        });
      }
    }
  }
  return {
    role: message.role as "user" | "assistant",
    content,
    metadata: forReplay(message.metadata),
    // The legacy JSON format allowed explicit nulls for optional fields and the
    // SQLite importer intentionally preserves that canonical distinction.
    // Provider replay does not: null means "no provider data" and must not be
    // retained inside a derived checkpoint that validates the optional field.
    providerData: stripProviderScopedData || message.providerData == null
      ? undefined
      : forReplay(message.providerData),
    contextTokens: message.contextTokens,
    contextCheckpoint: forReplay(message.contextCheckpoint),
  };
}

/** OpenAI turns run on the Codex harness, which takes history as items it re-ids: plaintext checkpoints only. */
function codexReadsOpenAIContext(provider: ProviderId): boolean {
  return provider === "openai" && runsOwnAgentLoop("openai");
}

export function isActiveContextCompatible(
  active: ActiveContext,
  provider: ProviderId,
  model: ModelId,
  accountScope?: string,
): boolean {
  const exactOpenAIScope = hasExactOpenAIScope(
    provider,
    model,
    accountScope,
    active.provider,
    active.model,
    active.accountScope,
  );
  const sameOpenAIAccount = provider === "openai" && active.provider === provider
    && active.accountScope === accountScope
    && (accountScope != null || openAIWireModel(active.model) === openAIWireModel(model));
  if (active.kind === "openai_native" && !sameOpenAIAccount) return false;
  // Codex re-ids items given to its threads, so an opaque checkpoint never verifies there (docs/codex-harness.md).
  if (active.kind === "openai_native" && codexReadsOpenAIContext(provider)) return false;
  if (!hasProviderScopedReplayData(active.messages)) return true;
  return active.messages.every((message) => isMessageProviderDataCompatible(
    message,
    provider,
    model,
    accountScope,
    // Older checkpoints predate per-message stamps. Their enclosing scope
    // proves reasoning only on an exact match, compaction on the same account.
    exactOpenAIScope,
    sameOpenAIAccount,
  ));
}

/**
 * Build model replay while leaving the complete visible transcript untouched.
 * A chat may be in memory from a recent prompt on (isRecentPart): then `older`
 * is what readOlderMessages gave, or "left out" where a part is enough.
 */
export function buildConversationApiContext(conv: Conversation, accountScope?: string, older?: readonly StoredMessage[] | "left out"): {
  messages: ApiMessage[];
  usedActiveContext: boolean;
  tailMessages: ApiMessage[];
} {
  const active = conv.activeContext;
  const activeValid = active != null && isValidActiveContextCached(active, conv.messages);
  const activeCompatible = active != null && activeValid
    && isActiveContextCompatible(active, conv.provider, conv.model, accountScope);
  if (active && (!activeValid || !activeCompatible)) {
    throw new Error(
      `Cannot replay conversation: its saved checkpoint is ${!activeValid ? "invalid" : "incompatible with the selected provider/account or replay scope"}. `
      + "The checkpoint and transcript have been preserved. Refusing to rebuild or compact the full conversation archive. "
      + "Restore a valid checkpoint or switch back to its original provider/account/model, then /replay.",
    );
  }
  const window = archiveWindow(conv.messages);
  const partial = lacksOlderMessages(conv);
  if (partial && older === undefined) throw new Error("The older messages of this conversation are not loaded; refusing to replay a part of it");
  const before = partial && older !== "left out" ? older! : [];
  if (partial && older !== "left out"
      && before.filter(isReplayHistoryMessage).length < window!.prefixHistoryCount - (active?.transcriptHistoryCount ?? 0)) {
    throw new Error("The older messages of this conversation do not reach those in memory; refusing to replay it with a gap");
  }
  if (!active) {
    if ((window?.sparse && !partial) || conv.messages.some(isArchivedMessage)) {
      throw new Error("Saved compaction checkpoint is missing; refusing archive-header replay");
    }
    // Provider data is scoped independently on every assistant response. This
    // also protects ordinary, never-compacted transcripts after model/account
    // switches and conservatively sanitizes legacy unscoped encrypted data.
    const messages = [...before, ...conv.messages]
      .filter(isReplayHistoryMessage)
      .map((message) => asApiMessage(
        message,
        !isMessageProviderDataCompatible(message, conv.provider, conv.model, accountScope, false),
        conv.provider !== "openai",
      ));
    assertReplayBounded(conv, messages);
    return { messages, usedActiveContext: false, tailMessages: messages };
  }

  const exactActiveScope = hasExactOpenAIScope(
    conv.provider,
    conv.model,
    accountScope,
    active.provider,
    active.model,
    active.accountScope,
  );
  const tailMessages: ApiMessage[] = [];
  let historyIndex = (window?.sparse ? window.prefixHistoryCount : 0) - before.filter(isReplayHistoryMessage).length;
  for (const message of [...before, ...conv.messages]) {
    if (!isReplayHistoryMessage(message)) continue;
    if (historyIndex++ < active.transcriptHistoryCount) continue;
    tailMessages.push(asApiMessage(
      message,
      !isMessageProviderDataCompatible(
        message,
        conv.provider,
        conv.model,
        accountScope,
        // A legacy tail appended under an exact scoped checkpoint is known to
        // have been produced in that same provider session.
        exactActiveScope,
      ),
      conv.provider !== "openai",
    ));
  }
  const retained = partial && older === "left out" ? [] : structuredClone(active.messages);
  if (conv.provider !== "openai") {
    for (const message of retained) {
      if (message.role === "user" && message.metadata?.audio) message.content = voiceTextContent(message.content);
    }
  }
  const messages = retained.length ? [...retained, ...tailMessages] : tailMessages;
  assertReplayBounded(conv, messages);
  return {
    messages,
    usedActiveContext: true,
    tailMessages,
  };
}

/**
 * The whole replayed history is sent only to providers without a session of
 * their own. Claude Code resumes its session and compacts it itself, so for
 * it the orchestrator bounds just the part the session has not seen.
 */
function assertReplayBounded(conv: Conversation, messages: ApiMessage[]): void {
  if (runsOwnAgentLoop(conv.provider)) return;
  assertBoundedContextReplay(estimateContextTokens(messages, conv.provider), getMaxContext(conv.provider, conv.model));
}

/** Claude receives a transcript and then the trailing prompts natively.
 * Count the actual transcript text without allocating it. This excludes
 * hidden thinking and includes the tool and role labels in long histories.
 * Image validation belongs to the request builder: budget conservatively
 * for the placeholders plus at most eight full-size historical images. */
function claudeReplayChars(messages: ApiMessage[]): number {
  let end = messages.length;
  let chars = 0;
  while (end > 0 && isPlainUserMessage(messages[end - 1])) {
    chars += contextMessageChars(messages[--end] as StoredMessage, "anthropic");
    if (end > 0) chars += 2; // joinContent separates adjacent text
  }
  if (end === 0) return chars;
  let transcript = 0;
  let imageTokens = 0;
  const cap = MAX_HANDOFF_IMAGES * ANTHROPIC_IMAGE_MAX_TOKENS;
  writeHandoff({
    validImage: () => true,
    text: text => { transcript += text.length; },
    image: image => {
      transcript += "[image attached]".length;
      if (imageTokens < cap) imageTokens += anthropicImageTokenEstimate(image.mediaType, image.data);
    },
  }, messages, end);
  // A single message is also costed in isolation when budgeting a suffix:
  // the envelope is paid once per transcript, not once per message.
  if (transcript && messages.length > 1) chars += HANDOFF_HEADER.length + HANDOFF_FOOTER.length;
  return chars + transcript + 4 * Math.min(cap, imageTokens);
}

/** Codex injects the older history through the capped Responses builder,
 * then submits all trailing user uploads separately. Bound just the
 * historical pixels without decoding the images to find the valid ones. */
function openAIReplayChars(messages: ApiMessage[]): number {
  let end = messages.length;
  while (end > 0 && isPlainUserMessage(messages[end - 1])) end--;
  let chars = 0;
  let imageChars = 0;
  let uploads = 0;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as StoredMessage;
    if (i < end && message.role === "user" && Array.isArray(message.content)
        && message.content.some(block => block.type === "image" || (block.type === "tool_result" && Array.isArray(block.content)))) {
      const cost = contextMessageCharBreakdown(message, "openai");
      const images = cost.userImage + cost.toolResultImage;
      chars += sumContextTokenBreakdown(cost) - images;
      imageChars += images;
      for (const block of message.content) if (block.type === "image") uploads++;
    } else {
      chars += contextMessageChars(message, "openai");
    }
  }
  const cap = MAX_OPENAI_INPUT_IMAGES * OPENAI_IMAGE_MAX_TOKENS * 4;
  return chars + Math.min(imageChars, cap) + (imageChars > cap ? uploads * OMITTED_OLDER_IMAGE_TEXT.length : 0);
}

export function estimateContextTokens(messages: ApiMessage[], provider: ProviderId): number {
  if (provider === "anthropic") return Math.ceil(claudeReplayChars(messages) / 4);
  if (provider === "openai") return Math.ceil(openAIReplayChars(messages) / 4);
  const chars = messages.reduce((sum, message) => sum + contextMessageChars(message as Conversation["messages"][number], provider), 0);
  return Math.max(0, Math.ceil(chars / 4));
}

function replayCeiling(limit?: number | null): number {
  return 2 * (limit != null && limit > 0 ? limit : 160_000);
}

/** Whether a replay cannot fit the model's window, however far off the estimate is. */
export function exceedsReplayCeiling(projectedTokens: number, limit?: number | null): boolean {
  return !Number.isFinite(projectedTokens) || projectedTokens > replayCeiling(limit);
}

/** Only the text and images of a message, cut to `tokenBudget`; null when nothing is left. */
function dialogueWithin(message: ApiMessage, tokenBudget: number, provider: ProviderId): ApiMessage | null {
  const content = typeof message.content === "string" ? message.content
    : message.content.filter(block => block.type === "text" || block.type === "image");
  if (content.length === 0) return null;
  const dialogue = { ...message, content };
  if (estimateContextTokens([dialogue], provider) <= tokenBudget) return dialogue;
  // Room for the marker. A sliver of a message says too little to keep.
  const chars = tokenBudget * 4 - 100;
  if (chars < 400) return null;
  const text = typeof content === "string" ? content
    : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
  return text ? { ...message, content: `${text.slice(0, chars)}\n[… cut here; the full message is in the transcript]` } : null;
}

/**
 * A long-lived Codex thread or Claude Code session can compact many times
 * without shortening the canonical transcript. If it is lost, or `/model`
 * moved the chat to an agent that never had it, never send the
 * entire archive to either the agent or the summarizer. Keep a recent suffix of complete tool
 * rounds (half a window) and, before it, the dialogue: the opening request,
 * any prior checkpoint and the newest messages that fit in the other half. The result is at most about
 * one window however long the conversation is, so it always passes the
 * ceiling below.
 */
export function lostSessionInput(
  messages: ApiMessage[], projectedTokens: number, limit: number | null, provider: ProviderId, model: ModelId,
): ApiMessage[] {
  const holder = messages.findLast(m => m.providerData?.codex || m.providerData?.anthropic || m.providerData?.gemini)?.providerData;
  if (!exceedsReplayCeiling(projectedTokens, limit) || !holder
      || hasOpaqueCompactionItem(messages)) return messages;

  const half = Math.floor((limit || 160_000) / 2);
  let remaining = half;
  let start = messages.length;
  while (start > 0) {
    remaining -= estimateContextTokens([messages[start - 1]], provider);
    if (remaining < 0) break;
    start--;
  }
  // Never start the verbatim suffix with a result whose call was removed.
  while (start < messages.length && isToolResultMessage(messages[start])) start++;

  const older = messages.slice(0, start);
  const openingIndex = older.findIndex(isRealUserMessage);
  const opening = openingIndex < 0 ? null : dialogueWithin(older[openingIndex], Math.floor(half / 8), provider);
  remaining = half - (opening ? estimateContextTokens([opening], provider) : 0);
  // The prior plaintext checkpoint may be the only record of the entire
  // archived prefix. It can precede the first prompt or follow retained
  // prompts. Reserve its space before filling the rest with recent dialogue.
  const checkpointIndex = older.findIndex(m => m.role === "user" && m.metadata?.system && m.metadata.kind === "context_checkpoint");
  const checkpoint = checkpointIndex < 0 ? null : dialogueWithin(older[checkpointIndex], remaining, provider);
  if (checkpoint) remaining -= estimateContextTokens([checkpoint], provider);
  const recent: ApiMessage[] = [];
  let index = older.length - 1;
  for (; index > openingIndex; index--) {
    if (index === checkpointIndex) {
      if (checkpoint) recent.push(checkpoint);
      continue;
    }
    const dialogue = dialogueWithin(older[index], remaining, provider);
    if (dialogue) {
      recent.push(dialogue);
      remaining -= estimateContextTokens([dialogue], provider);
    }
    if (remaining < 200) break;
  }
  if (checkpoint && checkpointIndex > openingIndex && checkpointIndex <= index) recent.push(checkpoint);
  if (opening) recent.push(opening);
  if (checkpoint && checkpointIndex < openingIndex) recent.push(checkpoint);
  const notice = createModelVisibleSystemNotice(
    `The previous ${holder.codex ? "Codex thread" : holder.anthropic ? "Claude Code session" : "Gemini session"} could not supply its compacted context. Earlier tool calls and results are omitted here`
    + (index > openingIndex ? ", and so are the older messages between the opening request and the recent ones" : "")
    + ". The full transcript remains available via exo history. Preserve this limitation in the handoff.",
    model, "context_checkpoint",
  );
  return [...recent.reverse(), notice, ...messages.slice(start)];
}

/** A safety ceiling, not the normal compaction threshold. Allow estimator
 * error / a tool-round overshoot, never an unbounded archive reconstruction.
 * Unknown-window models get the same bounded fallback as plaintext summaries.
 */
export function assertBoundedContextReplay(projectedTokens: number, contextLimit?: number | null): void {
  if (exceedsReplayCeiling(projectedTokens, contextLimit)) {
    throw new Error(
      `Refusing oversized context replay/compaction (${projectedTokens} estimated tokens; safety limit ${replayCeiling(contextLimit)}). `
      + "No archive will be submitted or automatically re-summarized. Restore a bounded checkpoint, then /replay.",
    );
  }
}

export function shouldAutoCompact(projectedTokens: number, contextLimit: number | null | undefined): boolean {
  return contextLimit != null && contextLimit > 0 && projectedTokens >= Math.floor(contextLimit * AUTO_COMPACTION_FRACTION);
}

export function isContextWindowError(error: unknown): boolean {
  if (isContextWindowProviderError(error)) return true;
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  const value = text.toLowerCase();
  return value.includes("codex ran out of room in the model's context window")
    || value.includes("context_length_exceeded")
    || value.includes("maximum context length")
    || value.includes("too many tokens")
    // Anthropic / Claude Code: "Prompt is too long: 1012345 tokens > 1000000 maximum".
    || value.includes("prompt is too long")
    || (value.includes("context window") && (value.includes("exceed") || value.includes("too large")))
    || (value.includes("input") && value.includes("exceed") && value.includes("context"));
}

function isToolResultMessage(message: ApiMessage): boolean {
  return Array.isArray(message.content) && message.content.some((block) => block.type === "tool_result");
}

function isRealUserMessage(message: ApiMessage): boolean {
  return message.role === "user" && !isToolResultMessage(message)
    && !isModelVisibleSystemNotice(message as Conversation["messages"][number]);
}

function cloneUserMessageForReplay(message: ApiMessage): ApiMessage {
  const cloned = structuredClone(message);
  // See asApiMessage(): imported explicit nulls are canonical transcript detail,
  // not meaningful provider replay data.
  if (cloned.providerData == null) cloned.providerData = undefined;
  return cloned;
}

function truncateUserMessage(message: ApiMessage, tokenBudget: number): ApiMessage | null {
  if (tokenBudget <= 0 || message.role !== "user") return null;
  const charBudget = Math.max(1, tokenBudget * 4);
  if (typeof message.content === "string") {
    return { ...cloneUserMessageForReplay(message), content: message.content.slice(0, charBudget) };
  }

  let remainingChars = charBudget;
  const content: ApiContentBlock[] = [];
  for (const block of message.content) {
    if (block.type === "image") {
      if (remainingChars < 4_420) continue;
      content.push(structuredClone(block));
      remainingChars -= 4_420;
    } else if (block.type === "text" && remainingChars > 0) {
      const text = block.text.slice(0, remainingChars);
      if (text) content.push({ type: "text", text });
      remainingChars -= text.length;
    }
  }
  return content.length > 0 ? { ...cloneUserMessageForReplay(message), content } : null;
}

function retainRecentUserMessages(messages: ApiMessage[], provider: ProviderId, tokenBudget: number): ApiMessage[] {
  const retained: ApiMessage[] = [];
  let remaining = tokenBudget;
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
    const message = messages[index];
    if (!isRealUserMessage(message)) continue;
    const tokens = Math.max(1, estimateContextTokens([message], provider));
    if (tokens <= remaining) {
      retained.push(cloneUserMessageForReplay(message));
      remaining -= tokens;
      continue;
    }
    const partial = truncateUserMessage(message, remaining);
    if (partial) retained.push(partial);
    remaining = 0;
  }
  return retained.reverse();
}

function compactStreamOptions(options: ContextCompactionOptions, extra: Partial<StreamOptions> = {}): StreamOptions {
  return {
    system: options.system,
    signal: options.signal,
    tools: options.tools,
    effort: options.effort,
    serviceTier: options.serviceTier,
    cyberAccessProgram: options.cyberAccessProgram,
    promptCacheKey: options.promptCacheKey,
    tracking: options.tracking,
    turnSession: options.turnSession,
    codexWindowId: options.codexWindowId,
    accountScope: options.accountScope,
    codexTurnId: options.codexTurnId,
    codexTurnStartedAtMs: options.codexTurnStartedAtMs,
    ...extra,
  };
}

async function nativeOpenAICompaction(
  messages: ApiMessage[],
  options: ContextCompactionOptions,
  requestBudget: StreamRequestBudget,
): Promise<ContextCompactionResult> {
  // Production transports consume the shared budget immediately before each
  // request submission. Test seams represent one request per invocation.
  if (options.streamMessageFn) {
    if (requestBudget.attempts >= requestBudget.maxAttempts) {
      throw new Error("OpenAI native compaction request budget exhausted");
    }
    requestBudget.attempts += 1;
  }
  const result = await sendCompactionRequest(options, "openai", () => (options.streamMessageFn ?? streamMessage)("openai", messages, options.model, {
    onText: () => {},
    onThinking: () => {},
    onHeaders: options.onHeaders,
    onRetry: options.onNativeRetry,
  }, compactStreamOptions(options, {
    compaction: true,
    requestBudget,
    compactionMetadata: {
      reason: options.reason === "provider_switch" ? "model_downshift" : "context_limit",
      phase: options.reason === "tool_round" ? "mid_turn" : "pre_turn",
    },
  })));

  // The collector may see unrelated function-call output alongside the single
  // checkpoint. A completed Responses stream reports that as tool_use in the
  // generic parser; compaction ignores those items rather than executing them.
  if (result.stopReason !== "stop" && result.stopReason !== "tool_use") {
    throw new InvalidNativeCompactionResponseError(`OpenAI native compaction did not complete (stopReason=${result.stopReason || "unknown"})`);
  }
  if (result.responseCompleted === false) {
    throw new InvalidNativeCompactionResponseError("OpenAI native compaction ended without response.completed");
  }
  if (result.compactionDoneCount != null && result.compactionDoneCount !== 1) {
    throw new InvalidNativeCompactionResponseError(`OpenAI native compaction observed ${result.compactionDoneCount} completed checkpoint items (expected exactly 1)`);
  }
  if (result.compactionItems?.length !== 1) {
    throw new InvalidNativeCompactionResponseError(`OpenAI native compaction returned ${result.compactionItems?.length ?? 0} checkpoint items (expected exactly 1)`);
  }
  const responseReplayScope = result.assistantProviderData?.openai?.replayScope;
  const checkpointReplayScope = responseReplayScope ?? {
    model: openAIWireModel(options.model),
    ...(options.accountScope ? { accountScope: options.accountScope } : {}),
  };
  const checkpoint: ApiMessage = {
    role: "assistant",
    content: [],
    providerData: {
      openai: {
        replayScope: checkpointReplayScope,
        compactionItems: result.compactionItems,
      },
    },
  };
  return {
    messages: [
      ...retainRecentUserMessages(messages, "openai", OPENAI_RETAINED_USER_TOKENS),
      checkpoint,
    ],
    kind: "openai_native",
    ...(checkpointReplayScope.accountScope ? { accountScope: checkpointReplayScope.accountScope } : {}),
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

function summaryInputBudget(contextLimit?: number | null): number {
  // Unknown custom models still need a bounded emergency path after an actual
  // context error. Reserve output plus request/system overhead instead of
  // filling the entire provider window with summary input.
  const limit = contextLimit && contextLimit > 0 ? contextLimit : 160_000;
  return Math.max(8_000, Math.min(Math.floor(limit * 0.94), limit - SUMMARY_MAX_OUTPUT_TOKENS - 4_000));
}

function hasOpaqueCompactionItem(messages: ApiMessage[]): boolean {
  return messages.some((message) => (message.providerData?.openai?.compactionItems?.length ?? 0) > 0);
}

/**
 * A textual stand-in for an image in hierarchical summary input. The bytes go
 * into the attachment store (content-addressed, idempotent), so the reference
 * stays resolvable: the model can open `path` again and clients can fetch
 * `image_id` with get_image.
 */
function summaryImageReference(source: Record<string, unknown>): Record<string, unknown> {
  const declaredType = typeof source.media_type === "string" ? source.media_type : "unknown";
  const data = typeof source.data === "string" ? source.data : "";
  if (!data) return { type: "image", media_type: declaredType, note: "image omitted from textual checkpoint input" };
  const bytes = Buffer.from(data, "base64");
  const imageId = imageIdForBytes(bytes);
  const sniffed = sniffImage(bytes);
  let path = findStoredImage(imageId)?.path;
  if (!path && sniffed) {
    try {
      putImageBytes(bytes, sniffed.mediaType);
      path = findStoredImage(imageId)?.path;
    } catch (error) {
      log("warn", `context compaction: could not store image ${imageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    type: "image",
    image_id: imageId,
    ...(path ? { path } : {}),
    media_type: sniffed?.mediaType ?? declaredType,
    ...(sniffed ? { width: sniffed.width, height: sniffed.height } : {}),
    byte_length: bytes.length,
    note: path
      ? "image pixels omitted from textual checkpoint input; the file at path shows the image again"
      : "image pixels omitted from textual checkpoint input",
  };
}

function summarySafeUnknown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(summarySafeUnknown);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  // Tool arguments and results can also use type "image" for a search
  // filter or stored reference. Only replace an embedded image payload.
  if (record.type === "image" && record.source && typeof record.source === "object") {
    const source = record.source as Record<string, unknown>;
    if (typeof source.data === "string" && source.data) return summaryImageReference(source);
  }
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, summarySafeUnknown(item)]));
}

function serializeMessagesForHierarchicalSummary(messages: ApiMessage[], provider: ProviderId): string[] {
  return messages.map((message, index) => {
    // Another family's thinking never leaves it (docs/model-switching.md).
    const writer = assistantProvider(message);
    const content = writer !== null && writer !== provider && Array.isArray(message.content)
      ? message.content.filter(block => block.type !== "thinking")
      : message.content;
    const reasoningSummaries = message.providerData?.openai?.reasoningItems
      ?.flatMap((item) => item.summaries ?? [])
      .filter(Boolean);
    return JSON.stringify({
      sequence: index + 1,
      role: message.role,
      content: summarySafeUnknown(content),
      ...(reasoningSummaries?.length ? { provider_reasoning_summaries: reasoningSummaries } : {}),
      ...(message.metadata?.system ? { model_visible_system_notice: true, kind: message.metadata.kind } : {}),
    });
  });
}

function splitTextWithOverlap(text: string, maxChars: number, overlapChars = 512): string[] {
  if (!text) return [""];
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  const overlap = Math.min(overlapChars, Math.max(0, maxChars >> 2));
  const step = Math.max(1, maxChars - overlap);
  for (let offset = 0; offset < text.length; offset += step) {
    parts.push(text.slice(offset, offset + maxChars));
    if (offset + maxChars >= text.length) break;
  }
  return parts;
}

function packSummaryUnits(units: string[], maxChars: number): string[] {
  const segments: string[] = [];
  let current = "";
  for (const unit of units) {
    if (unit.length > maxChars) {
      if (current) segments.push(current);
      current = "";
      segments.push(...splitTextWithOverlap(unit, maxChars));
      continue;
    }
    const candidate = current ? `${current}\n${unit}` : unit;
    if (candidate.length > maxChars) {
      segments.push(current);
      current = unit;
    } else {
      current = candidate;
    }
  }
  if (current) segments.push(current);
  return segments.length > 0 ? segments : [""];
}

interface SummaryAccumulator {
  inputTokens: number;
  outputTokens: number;
  sawInputTokens: boolean;
  sawOutputTokens: boolean;
}

async function requestPlaintextSummary(
  summaryInput: ApiMessage[],
  options: ContextCompactionOptions,
  totals: SummaryAccumulator,
): Promise<string> {
  const summaryRequest: ApiMessage[] = [
    ...summaryInput,
    { role: "user", content: SUMMARY_SYSTEM_PROMPT },
  ];
  const result = await sendCompactionRequest(options, options.provider, () => (options.streamMessageFn ?? streamMessage)(options.provider, summaryRequest, options.model, {
    onText: () => {},
    onThinking: () => {},
    onHeaders: options.onHeaders,
  }, compactStreamOptions(options, {
    system: "Create a faithful continuation checkpoint. Output only the checkpoint.",
    tools: undefined,
    // Reuse the outer OpenAI session so any parked conversation socket is
    // adopted and can be invalidated when the replacement window is installed.
    turnSession: options.provider === "openai" ? options.turnSession : undefined,
    maxTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    maxSilenceMs: SUMMARY_MAX_SILENCE_MS,
    preferHttp: true,
    compaction: false,
    promptCacheKey: options.provider === "openai" && options.turnSession
      ? options.promptCacheKey
      : options.promptCacheKey ? `${options.promptCacheKey}-compact` : undefined,
  })));

  if (result.stopReason !== "stop") {
    throw new Error(`Plaintext compaction did not complete (stopReason=${result.stopReason || "unknown"})`);
  }
  const summary = result.text.trim();
  if (!summary) throw new Error("Plaintext compaction returned an empty checkpoint");
  if (result.inputTokens != null) {
    totals.inputTokens += result.inputTokens;
    totals.sawInputTokens = true;
  }
  if (result.outputTokens != null) {
    totals.outputTokens += result.outputTokens;
    totals.sawOutputTokens = true;
  }
  return summary;
}

async function summarizeTextAdaptively(
  text: string,
  label: string,
  options: ContextCompactionOptions,
  totals: SummaryAccumulator,
  depth = 0,
): Promise<string> {
  try {
    return await requestPlaintextSummary([{
      role: "user",
      content: `${label}\n\n${text}`,
    }], options, totals);
  } catch (error) {
    if (!isContextWindowError(error) || depth >= 12 || text.length < 2_000) throw error;
    const midpoint = Math.floor(text.length / 2);
    const overlap = Math.min(512, Math.floor(text.length / 8));
    const left = text.slice(0, midpoint + overlap);
    const right = text.slice(Math.max(0, midpoint - overlap));
    const leftSummary = await summarizeTextAdaptively(left, `${label} (left continuation)`, options, totals, depth + 1);
    const rightSummary = await summarizeTextAdaptively(right, `${label} (right continuation)`, options, totals, depth + 1);
    return summarizeTextAdaptively(
      `Left summary:\n${leftSummary}\n\nRight summary:\n${rightSummary}`,
      "Merge these overlapping continuation summaries without dropping facts from either side.",
      options,
      totals,
      depth + 1,
    );
  }
}

async function createFaithfulPlaintextSummary(
  messages: ApiMessage[],
  options: ContextCompactionOptions,
  totals: SummaryAccumulator,
): Promise<string> {
  const budget = summaryInputBudget(options.contextLimit);
  const promptTokens = Math.ceil(SUMMARY_SYSTEM_PROMPT.length / 4);
  if (estimateContextTokens(messages, options.provider) + promptTokens <= budget) {
    try {
      return await requestPlaintextSummary(messages, options, totals);
    } catch (error) {
      if (!isContextWindowError(error)) throw error;
      // Fall through to adaptive hierarchy using a provider-independent textual
      // representation. No active replacement has been committed yet.
    }
  }

  // Opaque checkpoints are meaningful only to the provider that created them;
  // converting one to JSON text would silently destroy its represented prefix.
  // A native replay should already be compact enough to fit its creating
  // provider. If it still does not, fail atomically rather than install a lossy
  // plaintext checkpoint.
  if (hasOpaqueCompactionItem(messages)) {
    throw new Error("Plaintext compaction input with an opaque checkpoint exceeds the provider context window");
  }
  // Images cannot travel through textual segments. Each becomes a reference to
  // its stored copy (see summaryImageReference) that the summaries keep; the
  // newest user messages, images included, are retained verbatim beside the
  // checkpoint (retainRecentUserMessages).

  const maxSegmentChars = Math.max(8_000, (budget - promptTokens - 1_000) * 4);
  const segments = packSummaryUnits(serializeMessagesForHierarchicalSummary(messages, options.provider), maxSegmentChars);
  const summaries: string[] = [];
  for (let index = 0; index < segments.length; index++) {
    summaries.push(await summarizeTextAdaptively(
      segments[index],
      `Transcript checkpoint segment ${index + 1}/${segments.length}. Preserve every durable fact, identifier, decision, error, and unfinished task from this segment. ${IMAGE_REFERENCE_INSTRUCTION}`,
      options,
      totals,
    ));
  }
  // A single segment already has a complete checkpoint, including any
  // adaptive split and merge. Re-summarizing it adds a needless failure point.
  if (summaries.length === 1) return summaries[0];
  const combined = summaries
    .map((summary, index) => `Segment summary ${index + 1}/${summaries.length}:\n${summary}`)
    .join("\n\n");
  return summarizeTextAdaptively(
    combined,
    `Merge these ordered segment summaries into one faithful continuation checkpoint. Do not omit information merely because it appears only in an early segment. ${IMAGE_REFERENCE_INSTRUCTION}`,
    options,
    totals,
  );
}

async function plaintextCompaction(messages: ApiMessage[], options: ContextCompactionOptions): Promise<ContextCompactionResult> {
  const totals: SummaryAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    sawInputTokens: false,
    sawOutputTokens: false,
  };
  const summary = await createFaithfulPlaintextSummary(messages, options, totals);
  const checkpoint = createModelVisibleSystemNotice(
    `${SUMMARY_PREFIX}${summary}`,
    options.model,
    "context_checkpoint",
  );
  return {
    messages: [
      ...retainRecentUserMessages(messages, options.provider, PLAINTEXT_RETAINED_USER_TOKENS),
      checkpoint,
    ],
    kind: "plaintext",
    ...(options.provider === "openai" && options.accountScope ? { accountScope: options.accountScope } : {}),
    inputTokens: totals.sawInputTokens ? totals.inputTokens : undefined,
    outputTokens: totals.sawOutputTokens ? totals.outputTokens : undefined,
  };
}

/** Compact one active replay atomically. The caller persists only on success. */
export async function compactContextMessages(
  messages: ApiMessage[],
  options: ContextCompactionOptions,
): Promise<ContextCompactionResult> {
  assertBoundedContextReplay(
    estimateContextTokens(messages, options.provider)
      + Math.ceil(((options.system?.length ?? 0) + JSON.stringify(options.tools ?? []).length) / 4),
    options.contextLimit,
  );
  if (options.provider === "openai" && !isolatedRoute("openai") && !codexReadsOpenAIContext(options.provider)) {
    const requestBudget: StreamRequestBudget = {
      maxAttempts: NATIVE_REQUEST_MAX_ATTEMPTS,
      attempts: 0,
    };
    let nativeFailure: unknown;
    let nativeRetriesExhausted = false;
    while (requestBudget.attempts < requestBudget.maxAttempts) {
      try {
        return await nativeOpenAICompaction(messages, options, requestBudget);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        // A rejected opaque checkpoint cannot be repaired by asking the same
        // model for a plaintext summary of it. Surface the terminal error; never
        // discard the checkpoint or fall back to the canonical archive.
        if (hasOpaqueCompactionItem(messages) && isNonRetryableProviderError(error)
            && !isContextWindowProviderError(error)) throw error;
        nativeFailure = error;
        if (!(error instanceof InvalidNativeCompactionResponseError)) break;
        if (requestBudget.attempts >= INVALID_NATIVE_RESPONSE_MAX_ATTEMPTS) {
          nativeRetriesExhausted = true;
          break;
        }

        const retryNumber = requestBudget.attempts;
        const maxRetries = INVALID_NATIVE_RESPONSE_MAX_ATTEMPTS - 1;

        // A completed but malformed response is not a valid incremental base.
        // Destroy it before retrying the full replay + compaction trigger.
        try {
          await options.turnSession?.resetAfterCompaction?.();
        } catch (resetError) {
          if (options.signal?.aborted) throw resetError;
          nativeFailure = resetError;
          break;
        }
        log(
          "warn",
          `context compaction: OpenAI returned an invalid native checkpoint; retrying cleanly (${retryNumber}/${maxRetries}): ${error.message}`,
        );
        options.onNativeRetry?.(
          retryNumber,
          maxRetries,
          error.message,
          0,
          { kind: "transient" },
        );
      }
    }

    const failure = nativeFailure instanceof Error ? nativeFailure.message : String(nativeFailure);
    const exhausted = nativeRetriesExhausted || requestBudget.attempts >= requestBudget.maxAttempts
      ? " after exhausting its retries"
      : "";
    const warning = `⚠ OpenAI server-side context compaction failed${exhausted}; falling back to a model-generated plaintext checkpoint. ${failure}`;
    log("warn", `context compaction: ${warning}`);
    options.onPlaintextFallback?.(warning);
  }
  return plaintextCompaction(messages, options);
}

/**
 * Whether `active` must be rewritten before `provider`/`model` can replay it:
 * an OpenAI-native checkpoint is opaque to every other provider and account
 * (docs/model-switching.md).
 */
export function needsPortableCheckpoint(
  active: ActiveContext,
  provider: ProviderId,
  model: ModelId,
  accountScope?: string,
): boolean {
  return active.kind === "openai_native" && !isActiveContextCompatible(active, provider, model, accountScope);
}

/**
 * The same checkpoint as plaintext, for a `/model` switch away from the
 * OpenAI account that wrote it. Only that account can read the opaque
 * compaction item, so its model (`active.model`, on `options.accountScope`)
 * summarises the checkpoint; the transcript boundary, window and the replay
 * suffix the checkpoint already carries stay as they are, so the canonical
 * tail after it still applies.
 */
export async function portableCheckpoint(
  active: ActiveContext,
  options: Omit<ContextCompactionOptions, "provider" | "model">,
): Promise<ActiveContext> {
  if (active.kind !== "openai_native") return active;
  // Messages after the fixed compaction boundary are a verbatim suffix of the
  // checkpoint (legacy checkpoints advanced past it): keep them as they are.
  const suffixCount = active.compactionHistoryCount === undefined ? 0 : active.transcriptHistoryCount - active.compactionHistoryCount;
  const core = active.messages.slice(0, active.messages.length - suffixCount);
  const suffix = active.messages.slice(active.messages.length - suffixCount);
  const result = await plaintextCompaction(structuredClone(core), {
    ...options,
    provider: active.provider,
    model: active.model,
  });
  const { accountScope: _scope, ...rest } = active;
  return {
    ...rest,
    kind: "plaintext",
    messages: [...result.messages, ...structuredClone(suffix)].map(message => {
      // Plaintext checkpoints carry no provider-scoped replay data.
      const { providerData: _data, ...plain } = message;
      return plain;
    }),
  };
}
