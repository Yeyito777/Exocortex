/**
 * @exocortex/shared — Message and block domain model.
 *
 * The single source of truth for the core data structures shared
 * between the daemon and all clients. Blocks are the atoms of an
 * AI message. Messages are the units of a conversation.
 *
 * Package-specific extensions (ApiMessage, Conversation, helpers)
 * live in each package's own messages.ts and re-export from here.
 */

// ── Providers / Models ──────────────────────────────────────────────

export type ProviderId = "openai" | "anthropic" | "gemini" | "deepseek" | "opencode" | "openrouter";

/** Every provider id, in the default order. */
export const PROVIDER_IDS: readonly ProviderId[] = ["openai", "anthropic", "gemini", "deepseek", "opencode", "openrouter"];

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * Providers backed by an agent CLI that runs its own agent loop and tools
 * (Claude Code for anthropic, Antigravity CLI for gemini). Exocortex appends
 * to their system prompt and offers them only its host tools over MCP.
 */
export function runsOwnAgentLoop(provider: ProviderId | null | undefined): boolean {
  return provider === "anthropic" || provider === "gemini" || (provider === "openai" && openAIRunsOwnAgentLoop());
}

let openAIRunsOwnAgentLoop: () => boolean = () => false;

/**
 * Whether OpenAI turns run in an agent CLI (the Codex harness,
 * `providers.openai.harness`). The daemon installs the check; elsewhere
 * OpenAI runs Exocortex's own loop.
 */
export function setOpenAIRunsOwnAgentLoop(check: () => boolean): void {
  openAIRunsOwnAgentLoop = check;
}

/** Provider-scoped model identifier. */
export type ModelId = string;

/** Retains existing on/off settings; ultrafast is a distinct, opt-in service tier. */
export type FastMode = boolean | "ultrafast";

export function isFastMode(value: unknown): value is FastMode {
  return typeof value === "boolean" || value === "ultrafast";
}

export function fastModeServiceTier(mode: FastMode | undefined): "fast" | "ultrafast" | undefined {
  return mode === "ultrafast" ? "ultrafast" : mode ? "fast" : undefined;
}

export type EffortLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

/** Reserved top-level folder used for autonomous subagent conversations. */
export const SUBAGENTS_FOLDER_NAME = "subagents";

export interface ReasoningEffortInfo {
  effort: EffortLevel;
  description: string;
}

export interface ModelInfo {
  id: ModelId;
  label: string;
  maxContext: number;
  supportedEfforts: ReasoningEffortInfo[];
  defaultEffort: EffortLevel;
  /** Whether the model accepts image inputs. Omitted means "assume yes" for backwards compatibility. */
  supportsImages?: boolean;
  /** False means chat-only: do not offer executable tools. Omitted preserves legacy support. */
  supportsTools?: boolean;
  /** Whether the model supports its provider's fast service tier. Omitted means inherit the provider capability. */
  supportsFastMode?: boolean;
  /** Opt-in only: must be explicitly advertised by the account's model catalog. */
  supportsUltrafastMode?: boolean;
  /** Account-scoped Daybreak Blue support. Missing discovery never grants access. */
  supportsDaybreak?: boolean;
  /** Whether an explicit standard cyber treatment is advertised. */
  supportsStandardCyber?: boolean;
}

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  defaultModel: ModelId;
  allowsCustomModels: boolean;
  supportsFastMode: boolean;
  models: ModelInfo[];
}

/** Preferred provider when the app needs a default selection. */
export const DEFAULT_PROVIDER_ID: ProviderId = "openai";

/** Preferred provider ordering for UI fallbacks and provider registries. */
export const DEFAULT_PROVIDER_ORDER: readonly ProviderId[] = PROVIDER_IDS;

/** Preferred default model per provider when the app needs a fallback selection. */
export const DEFAULT_MODEL_BY_PROVIDER = {
  openai: "gpt-6.2-astra",
  anthropic: "claude-opus-5-6",
  gemini: "gemini-4-neon",
  deepseek: "deepseek-v4-pro",
  opencode: "ox-alpha",
  openrouter: "nousresearch/hermes-4-405b",
} as const satisfies Record<ProviderId, ModelId>;

// ── Effort ─────────────────────────────────────────────────────────

export const EFFORT_LEVELS: readonly EffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
export const DEFAULT_EFFORT: EffortLevel = "high";

/** Default effort fallback when the app only knows the provider/model ids. */
export function defaultEffortForModelId(providerId: ProviderId, model: ModelId): EffortLevel {
  if (providerId === "openrouter") return model.startsWith("nousresearch/hermes-4-") ? "high" : "none";
  if (providerId === "openai" && model === "gpt-6.3-astra") return "medium";
  if (providerId === "openai" && (model === "gpt-6-astra" || model === "gpt-6.1-sol" || model === "gpt-6.1-terra" || /^gpt-6\.2-/.test(model))) return "low";
  if (providerId === "openai" && (model === "gpt-6-sol" || model === "gpt-6-sol-daybreak" || model === "gpt-6-luna")) return "medium";
  if (providerId === "openai" && (/^gpt-5\.6-/.test(model) || /^gpt-5\.5(?:-|$)/.test(model))) return "medium";
  return DEFAULT_EFFORT;
}

export function supportsEffort(model: Pick<ModelInfo, "supportedEfforts"> | null | undefined, effort: EffortLevel): boolean {
  return model?.supportedEfforts.some((candidate) => candidate.effort === effort) ?? false;
}

export function normalizeEffortForModel(
  model: Pick<ModelInfo, "supportedEfforts" | "defaultEffort"> | null | undefined,
  effort: EffortLevel | null | undefined,
): EffortLevel {
  if (effort && supportsEffort(model, effort)) return effort;
  return model?.defaultEffort ?? DEFAULT_EFFORT;
}

export function supportsImageInputsForModel(
  model: Pick<ModelInfo, "supportsImages"> | null | undefined,
): boolean {
  return model?.supportsImages ?? true;
}

/** Maximum context window size in tokens, keyed by model id. */
export const MAX_CONTEXT: Record<string, number> = {
  "claude-fable-5-2": 1_000_000,
  "claude-fable-5-1": 1_000_000,
  "claude-opus-5-6": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-sonnet-5-6": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "gpt-5": 400_000,
  // These OpenAI models run through the ChatGPT Codex backend. Their public
  // API and configurable maximum context windows differ and should be modeled
  // separately if Exocortex adds those modes.
  "gpt-6.3-astra": 272_000,
  "gpt-6.2-astra": 272_000,
  "gpt-6.2-sol": 500_000,
  "gpt-6.1-terra": 500_000,
  "gpt-6-astra": 272_000,
  // Conservative Codex defaults; live model metadata takes precedence.
  "gpt-6-sol": 272_000,
  "gpt-6-sol-daybreak": 272_000,
  "gpt-6-luna": 272_000,
  "gpt-5.6-sol": 372_000,
  "gpt-5.6-terra": 372_000,
  "gpt-5.6-luna": 372_000,
  "gpt-5.5": 272_000,
  "gpt-5.4": 272_000,
  "gpt-5.4-mini": 272_000,
  "gpt-5.3-codex-spark": 128_000,
  "deepseek-v4-pro": 1_000_000,
  "deepseek-v4-flash": 1_000_000,
  "ox-alpha": 1_000_000,
  "gemini-4-neon": 1_048_576,
  "gemini-4-carbon": 1_048_576,
  "gemini-4-hydrogen": 1_048_576,
  "gemini-4-argon": 1_048_576,
  "gemini-3.8-flash": 1_048_576,
};

// ── Image attachments ──────────────────────────────────────────────

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Only on the upload. The transcript and replay keep a small, stable reference. */
export interface VoiceClip {
  id: string;
  base64: string;
  transcript?: string;
}

/** What a client needs to draw a sent recording's player. The audio comes with get_voice_clip. */
export interface VoiceNote {
  id: string;
  ms: number;
  /** One base-36 digit per bar, the loudest `z`. */
  levels: string;
}

export function supportsNativeAudio(provider: string, model: string): boolean {
  return provider === "openai" && model === "gpt-6.3-astra";
}

export function voiceMarker(id: string): string {
  return `[voice:${id}]`;
}

/** A random attachment id, never a client-supplied filename. */
export const VOICE_MARKER = /\[voice:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\]/g;

export function voiceIds(text: string): string[] {
  return text.includes("[voice:") ? Array.from(text.matchAll(VOICE_MARKER), match => match[1]) : [];
}

export interface ImageAttachment {
  mediaType: ImageMediaType;
  base64: string;       // base64-encoded image data
  sizeBytes: number;    // original byte size for display
  /**
   * Content hash of the decoded bytes, set by the daemon's history projection
   * so clients can fetch a display preview after the payload is compacted.
   */
  imageId?: string;
  width?: number;
  height?: number;
}

/**
 * A daemon-stored image shown to the user (for example one the model attached
 * to its message). The bytes live in daemon-managed storage; clients fetch a
 * bounded preview by `id` with the get_image command.
 */
export interface ImageRef {
  /** sha256 (hex) of the stored image bytes. */
  id: string;
  mediaType: ImageMediaType;
  width: number;
  height: number;
  sizeBytes: number;
  /** Original file name, for captions. */
  name?: string;
  /**
   * Poster of a playable attachment. Audio files use a waveform.
   * Older clients still see the preview.
   */
  video?: VideoRef;
  /** Picture of an .ansi drawing. Clients that can draw character cells show the drawing itself. */
  drawing?: DrawingRef;
}

/** An attached .ansi file (docs/inline-images.md). */
export interface DrawingRef {
  /** sha256 (hex) of the copy stored when it was attached. */
  id: string;
  sizeBytes: number;
  /** Size in character cells when it was attached. */
  width: number;
  height: number;
  /** The file itself on the daemon's host: the chat shows what it holds now, while it is there. Empty in an imported chat. */
  path: string;
  /** When it was attached: only a file's newest attachment in a chat follows it. */
  attachedAt: number;
}

/** Containers the attach tool keeps as videos; an animated GIF plays as one. */
export type VideoMediaType = "video/mp4" | "video/quicktime" | "video/webm" | "video/x-matroska" | "image/gif";

export type AudioMediaType = "audio/mpeg" | "audio/wav" | "audio/flac" | "audio/ogg" | "audio/aac"
  | "audio/mp4" | "audio/webm" | "audio/x-matroska" | "audio/aiff";

/** Both kinds use st's a=v transport. Audio-only files have no moving image. */
export interface VideoRef {
  /** sha256 (hex) of the stored file. */
  id: string;
  mediaType: VideoMediaType | AudioMediaType;
  sizeBytes: number;
  /** Absent when the container does not say. */
  durationMs?: number;
  /** Display size (rotation applied), or waveform size for audio. */
  width: number;
  height: number;
  fps?: number;
  hasAudio: boolean;
  /** Primary codec as ffprobe names it. */
  codec?: string;
  /** The stored copy on the daemon's host, for opening it in a player. */
  path: string;
}

// ── Blocks ──────────────────────────────────────────────────────────

/**
 * Where an elided block's content lives: the display entry (absolute history
 * index, as history cursors count) and its block index. A history page for a
 * client that folds turns (`history-folded-elision`) sends the work it hides
 * with its content left out and this reference set; load_display_blocks
 * fetches it. Never persisted.
 */
export interface ElidedBlockRef {
  entry: number;
  block: number;
  /** Chat replaces a run of hidden blocks with one empty thinking block.
   * end is exclusive. Preserve the tool boundary for folding split replies. */
  end?: number;
  tool?: boolean;
}

export interface ThinkingBlock {
  type: "thinking";
  /** Empty while `elided` is set. */
  text: string;
  elided?: ElidedBlockRef;
}

export interface TextBlock {
  type: "text";
  text: string;
}

/** Invocation-local display metadata resolved by the daemon for a tool call. */
export interface ToolCallPresentation {
  /** Bash command styles discovered beside explicitly invoked local executables. */
  bashStyles?: ExternalToolStyle[];
  /** Invocation-local style for a conversation-scoped internal tool. */
  toolStyle?: ToolDisplayInfo;
  /**
   * Detail that depends on state gone after the call, such as the name of the
   * Claude Code agent a message went to. Shown instead of the input's summary.
   */
  detail?: string;
  /**
   * What the call acts on, named from state at call time when its input does
   * not say: a Chrono wait's subagent, task or unit when it has no usable `what`.
   */
  subject?: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  toolCallId: string;
  toolName: string;
  /** Empty (`{}`) while `elided` is set. */
  input: Record<string, unknown>;
  /** Empty while `elided` is set. */
  summary: string;
  /** Snapshotted at invocation time so history never depends on the live filesystem. */
  presentation?: ToolCallPresentation;
  elided?: ElidedBlockRef;
  /** An exo `message` call's: when its round ended (≈ when it was sent). Display only. */
  sentAt?: number;
}

/** What an exo `message` call sends: the target (an id, or "parent") and its text; null for any other block. */
export function exoMessageOf(block: Block): { to: string; text: string } | null {
  if (block.type !== "tool_call" || block.toolName !== "exo") return null;
  const message = block.input.message as { conversation?: unknown; text?: unknown } | undefined;
  if (!message || typeof message.conversation !== "string" || typeof message.text !== "string" || !message.text.trim()) return null;
  return { to: message.conversation, text: message.text };
}

export interface ToolResultBlock {
  type: "tool_result";
  /** Opaque result position in this history, for provider IDs reused across calls. */
  outputRef?: string;
  toolCallId: string;
  toolName: string;
  output: string;
  isError: boolean;
  /** Images this call attached to the assistant message (the attach tool). Shown after its text. */
  images?: ImageRef[];
}

export type Block = ThinkingBlock | TextBlock | ToolCallBlock | ToolResultBlock;

/**
 * Providers may reuse a call ID. A compact window may show just one of its
 * occurrences. For older projections without positions, use chronological
 * order only when the two lists account for the same occurrences.
 */
export function matchToolOutputs<T extends Pick<ToolResultBlock, "toolCallId" | "outputRef" | "output">>(
  blocks: readonly ToolResultBlock[], outputs: readonly T[], apply: (block: ToolResultBlock, output: T) => void,
): void {
  const groups = new Map<string, { bodies: T[]; results: ToolResultBlock[] }>();
  for (const body of outputs) {
    const group = groups.get(body.toolCallId);
    if (group) group.bodies.push(body);
    else groups.set(body.toolCallId, { bodies: [body], results: [] });
  }
  for (const block of blocks) groups.get(block.toolCallId)?.results.push(block);
  for (const { bodies, results } of groups.values()) {
    if (!results.length) continue;
    if (results.length === bodies.length && results.every(({ outputRef }, i) =>
      outputRef === undefined || bodies[i].outputRef === undefined || outputRef === bodies[i].outputRef)) {
      for (let i = 0; i < results.length; i++) apply(results[i], bodies[i]);
    } else {
      const positions = new Map<string, T>();
      for (const body of bodies) if (body.outputRef !== undefined) positions.set(body.outputRef, body);
      for (const block of results) {
        const body = block.outputRef !== undefined && positions.get(block.outputRef);
        if (body) apply(block, body);
      }
    }
  }
}

/** Open calls can span a prompt, a notice, or another split in a live reply. */
export function outstandingToolCallIds(...parts: (readonly Block[])[]): string[] {
  const running = new Set<string>();
  for (const blocks of parts) {
    for (const block of blocks) {
      if (block.type === "tool_call") running.add(block.toolCallId);
      if (block.type === "tool_result") running.delete(block.toolCallId);
    }
  }
  return [...running];
}

export interface ToolCallState {
  open: Map<string, ToolCallBlock>;
  failed: Set<ToolCallBlock>;
  /** The corresponding calls may be on the far side of a page or notice. */
  unmatchedFailures?: Set<ToolResultBlock>;
}

/**
 * Match each result to its call in transcript order. A provider can reuse a
 * call id in a later round, so failures belong to individual blocks. Pass the
 * returned state on to the next fragment when a notice splits a round.
 */
export function trackToolCalls(
  blocks: readonly Block[],
  calls: ToolCallState = { open: new Map(), failed: new Set() },
): ToolCallState {
  for (const block of blocks) {
    if (block.type === "tool_call") calls.open.set(block.toolCallId, block);
    else if (block.type === "tool_result") {
      const call = calls.open.get(block.toolCallId);
      if (block.isError) {
        if (call) calls.failed.add(call);
        else (calls.unmatchedFailures ??= new Set()).add(block);
      }
      calls.open.delete(block.toolCallId);
    }
  }
  return calls;
}

// ── Message metadata ────────────────────────────────────────────────

/** Machine-readable identity and fallback text for persisted compaction dividers. */
export const CONTEXT_COMPACTION_FINISHED_KIND = "context_compaction_finished";
export const CONTEXT_COMPACTION_FINISHED_TEXT = "--- Compaction finished ---";
/**
 * Call start/end markers persisted by the retired realtime-call feature. Old
 * transcripts still contain them; they stay muted and out of message counts so
 * those transcripts render and count exactly as they were stored.
 */
export const LEGACY_CALL_STATUS_KIND = "realtime_call_status";
/** Informational provider notices in the transcript (a Claude account switch, Claude Code compacting its context). */
export const PROVIDER_NOTICE_KIND = "provider_notice";
/**
 * Notices that keep the model up to date on conversation state (the machines
 * client_bash and remote_bash reach, the conversation goal). See isModelNotice.
 */
export const CLIENT_HOST_NOTICE_KIND = "client_host";
export const REMOTE_HOST_NOTICE_KIND = "remote_host";
export const GOAL_NOTICE_KIND = "conversation_goal";
/**
 * A message the agent sent the owner with send_user_message: a display-only
 * system entry whose text is the message. Every view shows it as the agent's
 * message; it is never sent to the model (the model sees its own tool call).
 */
export const SENT_MESSAGE_KIND = "sent_message";
/** The tool that sends one. */
export const SEND_USER_MESSAGE_TOOL = "send_user_message";

/** Where a sent message went: shown in the chat while the owner is at a terminal, or also pushed to his phone. */
export type SentMessageRoute = "terminal" | "phone" | "chat";

export interface SentMessageInfo {
  route: SentMessageRoute;
  /** He was away and the push to his phone failed: it waits in the chat only. */
  pushFailed?: true;
  /** Files sent with it (stored like attach's). */
  images?: ImageRef[];
  /** Its id, which the agent can reply to (send_user_message's result names it). */
  id?: string;
  /** The earlier message it answers, as it read when sent. */
  replyTo?: MessageQuote;
}

/** A quoted earlier message: who wrote it and how it began, kept so it renders without the original. */
export interface MessageQuote {
  id: string;
  author: "owner" | "agent";
  /** Plain text, one line, about 200 characters. */
  excerpt: string;
  at: number;
}

/**
 * The agent reacted to one of the owner's messages (react_to_message): a
 * display-only system entry. Its text reads `reacted 👍 to "…"` for clients
 * that don't know the kind; new ones draw the emoji under the message.
 */
export const REACTION_KIND = "reaction";
/** The tool that reacts. */
export const REACT_TO_MESSAGE_TOOL = "react_to_message";
/** The tools a conversation with a chat talks to the owner with. */
export const OWNER_CHAT_TOOLS: readonly string[] = [SEND_USER_MESSAGE_TOOL, REACT_TO_MESSAGE_TOOL];

/**
 * Legacy: until Dec 12 2026 an `exo message` an agent sent its parent (or a
 * conversation that asked it) also left a display-only system entry with
 * this kind in the SENDER's transcript. No longer written: the exo call shows
 * the message. Old entries stay in transcripts; no view shows them.
 */
export const AGENT_MESSAGE_KIND = "agent_message";

/** A legacy agent_message entry's metadata: the daemon and clients drop it. */
export function isLegacyAgentMessage(metadata: { kind?: string } | null | undefined): boolean {
  return metadata?.kind === AGENT_MESSAGE_KIND;
}

/** A report to a parent, an answer, or a note joining another conversation. */
export type AgentMessageRelation = "parent" | "reply" | "note";

export interface AgentMessageInfo {
  /** The receiving conversation's id. */
  to: string;
  relation: AgentMessageRelation;
}

/**
 * The header line a receiving conversation reads above an agent's message:
 * `[message from exo:ID (title), your subagent; woken by: its task]` or
 * `[reply from exo:ID (title) to your message]`. Clients split it off
 * (splitAgentMessageHeader) and show it as the message's provenance.
 */
export function agentMessageHeader(info: { from: string; title?: string; relation: AgentMessageRelation; wokenBy?: string }): string {
  const title = info.title?.replace(/\s+/g, " ").replace(/[()\]]/g, "").trim().slice(0, 80);
  const who = title ? `exo:${info.from} (${title})` : `exo:${info.from}`;
  if (info.relation === "note") return `[message from ${who}; if replying, use exo message {conversation: "${info.from}"}]`;
  if (info.relation === "reply") return `[reply from ${who} to your message]`;
  return `[message from ${who}, your subagent${info.wokenBy ? `; woken by: ${info.wokenBy.replace(/\]/g, "")}` : ""}]`;
}

export interface AgentMessageHeader {
  from: string;
  title?: string;
  relation: AgentMessageRelation;
  wokenBy?: string;
}

const AGENT_MESSAGE_HEADER = /^\[(message|reply) from exo:([^\s,()\]]+)(?: \(([^()\]]*)\))?(?:, your subagent(?:; woken by: ([^\]]*))?| to your message|(; if replying, use exo message \{conversation: "\2"\}))\]\n*/;

/** An agent message's prompt split into its header (null when it has none) and the message. */
export function splitAgentMessageHeader(text: string): { header: AgentMessageHeader | null; body: string } {
  const match = AGENT_MESSAGE_HEADER.exec(text);
  if (!match) return { header: null, body: text };
  const header: AgentMessageHeader = {
    from: match[2]!,
    relation: match[1] === "reply" ? "reply" : match[5] ? "note" : "parent",
    ...(match[3] ? { title: match[3] } : {}),
    ...(match[4] ? { wokenBy: match[4] } : {}),
  };
  return { header, body: text.slice(match[0].length) };
}

export interface ReactionInfo {
  emoji: string;
  target: MessageQuote;
}

export function isReactionEntry(msg: { role: string; metadata?: Pick<MessageMetadata, "kind"> | null }): boolean {
  return msg.role === "system" && msg.metadata?.kind === REACTION_KIND;
}

/**
 * The id line the daemon adds to a message the owner typed in a conversation
 * with a chat, so the model can reply or react to it. Views never show it.
 */
const OWNER_MESSAGE_ID_LINE = /\n\n\[msg:([a-z0-9]{5})\]$/;

export function withOwnerMessageId(text: string, id: string): string {
  return `${text}\n\n[msg:${id}]`;
}

/**
 * The first line of his chat message that replies to an earlier one, as the
 * model reads it: which message (the ids it already uses for reply_to and
 * react_to_message) and its excerpt. "your" is one the agent sent, "their"
 * one of his own. Views never show it.
 */
export function ownerReplyLine(quote: Pick<MessageQuote, "id" | "author" | "excerpt">): string {
  return `[Replying to ${quote.author === "agent" ? "your" : "their"} message ${quote.id}: "${quote.excerpt}"]`;
}

const OWNER_REPLY_LINE = /^\[Replying to (?:your|their) message [a-z0-9]{5}: ".*"\]\n/;

/** `text` with its reply line first, unless it already starts with one. */
export function withOwnerReply(text: string, quote: Pick<MessageQuote, "id" | "author" | "excerpt">): string {
  return OWNER_REPLY_LINE.test(text) ? text : `${ownerReplyLine(quote)}\n${text}`;
}

/** A typed message's text without its id line (and the reply line before his words), and the id. */
export function splitOwnerMessageId(text: string): { text: string; id: string | null } {
  const match = OWNER_MESSAGE_ID_LINE.exec(text);
  if (!match) return { text, id: null };
  const body = text.slice(0, match.index);
  const reply = OWNER_REPLY_LINE.exec(body);
  return { text: reply ? body.slice(reply[0].length) : body, id: match[1]! };
}

const CHAT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A short id for a typed or sent message: 5 base-36 characters. With a seed
 * (a queue entry's id) the same one every time, so a steer the provider took
 * and the message stored for it agree.
 */
export function chatMessageId(seed?: string): string {
  let state = 0x811c9dc5;
  if (seed !== undefined) {
    for (let index = 0; index < seed.length; index++) state = Math.imul(state ^ seed.charCodeAt(index), 0x01000193) >>> 0;
  }
  let id = "";
  for (let index = 0; index < 5; index++) {
    if (seed === undefined) id += CHAT_ID_ALPHABET[Math.floor(Math.random() * 36)];
    else {
      state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) >>> 0;
      id += CHAT_ID_ALPHABET[state % 36];
    }
  }
  return id;
}

/** `text` with its chat id line, unless it already ends with that line. */
export function ensureOwnerMessageId(text: string, id: string): string {
  return text.endsWith(`\n\n[msg:${id}]`) ? text : withOwnerMessageId(text, id);
}

export function isSentMessageEntry(msg: { role: string; metadata?: Pick<MessageMetadata, "kind"> | null }): boolean {
  return msg.role === "system" && msg.metadata?.kind === SENT_MESSAGE_KIND;
}

/** Tells a subagent moved with exo reparent who its parent is now. */
export const SUBAGENT_PARENT_NOTICE_KIND = "subagent_parent";
/**
 * The other agents working in a conversation's folder (daemon/src/folder-agents.ts),
 * told to the model before a turn-starting message.
 */
export const FOLDER_AGENTS_NOTICE_KIND = "folder_agents";
const MODEL_NOTICE_KINDS: readonly string[] = [
  CLIENT_HOST_NOTICE_KIND, REMOTE_HOST_NOTICE_KIND, GOAL_NOTICE_KIND, SUBAGENT_PARENT_NOTICE_KIND, FOLDER_AGENTS_NOTICE_KIND,
];

/**
 * Whether a system entry is what the model was told and the user was not: a
 * notice before a message (daemon turn-notices.ts), or a reminder the
 * provider's own agent gave it mid-turn. The chat view leaves it out; the
 * messages view and the ones with the turn's work show it as an automated bubble.
 */
export function isModelNotice(metadata: Pick<MessageMetadata, "kind" | "reminder"> | null | undefined): boolean {
  return metadata?.reminder === true || (metadata?.kind !== undefined && MODEL_NOTICE_KINDS.includes(metadata.kind));
}

/** One agent in a folder_agents notice: the set it left the model with. */
export interface FolderAgentRef {
  id: string;
  title: string;
  /** How it relates to the conversation told. */
  relation?: "parent" | "subagent";
  /** Where its turns run, only when that differs from the told conversation's. */
  cwd?: string;
}

/**
 * Transcript notices that only report what happened and needed nothing from
 * the user: a daemon restart or a stop the user asked for (the turn resumes or
 * was meant to end), a retry in progress, a finished compaction, a provider
 * notice. So is what only the model was told (isModelNotice). Folded
 * history hides them with the turn's work (Ctrl+I shows them); the TUI keeps a stop in view until something follows it. Errors (any other `✗ …`), warnings (`⚠ …`) and a wait for a usage-limit
 * reset stay in view.
 */
export function isInformationalNotice(notice: { text: string; metadata?: Pick<MessageMetadata, "kind" | "reminder"> | null }): boolean {
  const kind = notice.metadata?.kind;
  if (kind === CONTEXT_COMPACTION_FINISHED_KIND || kind === PROVIDER_NOTICE_KIND || isModelNotice(notice.metadata)) return true;
  const text = notice.text;
  return text === CONTEXT_COMPACTION_FINISHED_TEXT
    || text === "✗ Daemon restarted"
    || text === "✗ Interrupted"
    || text.startsWith("⟳ ");
}

/**
 * Machine-readable provenance for daemon/model-authored prompts that travel
 * through the same conversation path as user-authored messages.
 *
 * This tag is deliberately independent from MessageMetadata.system: automated
 * prompts remain ordinary model-visible turns unless their producer also marks
 * them as a system notice.
 */
export const USER_MESSAGE_AUTOMATION_KINDS = [
  "external_notification",
  "background_task_completion",
  "chrono_wake",
  "chrono_hard_wake",
  "exo_send",
  "subagent_completion",
  "goal_continuation",
  "daemon_restart",
] as const;

export type UserMessageAutomationKind = typeof USER_MESSAGE_AUTOMATION_KINDS[number];

export interface UserMessageAutomation {
  kind: UserMessageAutomationKind;
  /** Stable producer-specific identity when one is useful for diagnostics. */
  sourceId?: string;
}

/**
 * Automated queue entries that report something that already happened (a
 * finished subagent or task, a fired wake, a notification, a message from
 * another conversation). Nothing will produce them again, so editing history
 * must not discard them the way it discards the user's own queued follow-ups.
 */
export function isQueuedObligation(automation: UserMessageAutomation | undefined): boolean {
  return automation !== undefined
    && automation.kind !== "goal_continuation"
    && automation.kind !== "daemon_restart";
}

export function isUserMessageAutomation(value: unknown): value is UserMessageAutomation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<UserMessageAutomation>;
  return typeof candidate.kind === "string"
    && (USER_MESSAGE_AUTOMATION_KINDS as readonly string[]).includes(candidate.kind)
    && (candidate.sourceId === undefined || typeof candidate.sourceId === "string");
}

/**
 * Prompts delivered before the daemon tagged automated messages (Oct 2026)
 * carry only their text. These prefixes are what their producers wrote then; a
 * person is unlikely to type one, and newer prompts never need it because their
 * metadata says what they are.
 */
const LEGACY_AUTOMATED_PROMPT = /^\[(?:notification\]|chrono (?:hard )?wake[:\]]|external notification\b|[A-Za-z/ ]*Notification\])/;

/**
 * Whether a user-role message is a notification rather than something the
 * user typed: a subagent completion, a wake, a message from another
 * conversation... Clients fold these apart from the user's own messages.
 */
/** Text before a reply's last tool calls that counts as the start of the reply. */
export const SPLIT_REPLY_MIN_CHARS = 200;
/** ...however long the text after the calls is (an answer, then a delegation and its own report). */
export const SPLIT_REPLY_LONG_CHARS = 500;

/** A hidden Chat range containing a tool ends the preceding text just like a whole call or result. */
export function isReplyToolBoundary(block: Block): boolean {
  return block.type === "tool_call" || block.type === "tool_result"
    || (block.type === "thinking" && block.elided?.tool === true);
}

function hasReplyText(block: Block): boolean {
  return block.type === "text" && block.text.trim().length > 0;
}

/** Start of the text before the last run of calls, or just after the calls when none precedes them. */
export function splitReplyTextStart(blocks: readonly Block[], lastTool: number): number {
  let start = lastTool;
  while (start > 0 && !hasReplyText(blocks[start - 1]!)) start--;
  if (start <= 0) return lastTool + 1;
  while (start > 0 && !isReplyToolBoundary(blocks[start - 1]!)) start--;
  return start;
}

/**
 * A reply split by its last tool calls (the answer, then e.g. a scratchpad
 * write, then a line or nothing): the indices of the blocks a folded view shows
 * besides the trailing text, namely the text just before that last run of calls
 * and the run's tool calls, when that text is substantial and longer than the
 * text after it, or long whatever follows. Empty otherwise. Thinking and tool results stay folded. The
 * TUI's fold (tui/src/turncollapse.ts) and the daemon's folded-work elision
 * (daemon/src/history-pagination.ts) both use it, so what one shows the other sends.
 */
export function splitReplyReveal(blocks: readonly Block[]): number[] {
  const chars = (block: Block) => block.type === "text" ? block.text.trim().length : 0;
  let last = -1;
  for (let index = blocks.length - 1; index >= 0; index--) {
    if (isReplyToolBoundary(blocks[index]!)) { last = index; break; }
  }
  if (last < 0) return [];
  let after = 0;
  for (let index = last + 1; index < blocks.length; index++) after += chars(blocks[index]!);
  const textStart = splitReplyTextStart(blocks, last);
  let before = 0;
  for (let index = textStart; index < last; index++) before += chars(blocks[index]!);
  if (before < SPLIT_REPLY_MIN_CHARS || (before <= after && before < SPLIT_REPLY_LONG_CHARS)) return [];
  const reveal: number[] = [];
  for (let index = textStart; index <= last; index++) {
    const block = blocks[index]!;
    if (hasReplyText(block) || block.type === "tool_call") reveal.push(index);
  }
  return reveal;
}

export function isAutomatedUserPrompt(text: string, metadata: Pick<MessageMetadata, "automation"> | null | undefined): boolean {
  return metadata?.automation !== undefined || LEGACY_AUTOMATED_PROMPT.test(text);
}

/**
 * The owner's own words when a notification relays a message they sent (their
 * Discord DM or mention, a WhatsApp /ai command). Publishers mark the
 * triggering line `→ Name <id> [trust] …:` (external-tools/TOOL_STANDARD.md)
 * and follow it with the message and a final `[msg:…]` line; only the first
 * `→` line is the trigger, since message content may contain one. There is no
 * structured owner flag in message metadata, so this reads that standard
 * line. Returns null for anything else, including an owner message with no
 * text (an attachment or a call).
 */
export function ownerRelayedText(text: string, metadata: Pick<MessageMetadata, "automation"> | null | undefined): string | null {
  const automation = metadata?.automation;
  if (automation ? automation.kind !== "external_notification" : !LEGACY_AUTOMATED_PROMPT.test(text)) return null;
  const trigger = /^→ [^\n]*$/m.exec(text);
  if (!trigger) return null;
  // Bracketed tags (`[owner]`, `↳ [reply-to:…]`) are skipped whole, so the
  // colon that ends the line's header is the first one outside them.
  const head = /^→ (?:[^[\n:]|\[[^\]\n]*\])*?\[owner\](?:[^[\n:]|\[[^\]\n]*\])*:(?:[ \t]+(.*))?$/.exec(trigger[0]);
  if (!head) return null;
  const lines = [head[1] ?? ""];
  const rest = text.slice(trigger.index + trigger[0].length + 1).split("\n");
  for (let index = 0; index < rest.length; index++) {
    const line = rest[index]!;
    if (/^\[msg:[^\]]*\]$/.test(line.trim())) break;
    // Without a closing message id, the agent-facing tail still ends the owner's words.
    if (line.trim() === "" && /^(?:Action|Filter output):/.test(rest[index + 1] ?? "")) break;
    lines.push(line);
  }
  return readableRelayBody(lines.join("\n"));
}

/**
 * Whether a prompt is the owner's chat message: one he typed (in a terminal or
 * the phone app). Everything else is automated: a wake, a notification (his
 * own Discord or WhatsApp message relayed by one included: it is answered
 * where it came from), a subagent's report, another conversation's message, a
 * goal continuation or restart prompt.
 */
export function isOwnerPrompt(text: string, metadata: Pick<MessageMetadata, "automation"> | null | undefined): boolean {
  return !isAutomatedUserPrompt(text, metadata);
}

/** How the owner-reply scan reads one transcript entry. */
export type OwnerReplyMark = "owner" | "stamped" | null;

/**
 * The owner-reply scan's reading shared by daemon and clients, given an
 * entry's role, text and metadata: his message waits ("owner"); a turn stamped
 * either way, a message sent to him or a reaction to his message answers
 * ("stamped").
 */
export function ownerReplyMarkOf(
  role: string,
  text: string,
  metadata: MessageMetadata | null | undefined,
  realUser: boolean,
): OwnerReplyMark {
  if (role === "assistant") return metadata?.ownerReply !== undefined ? "stamped" : null;
  if (role === "system") return metadata?.kind === SENT_MESSAGE_KIND || metadata?.kind === REACTION_KIND ? "stamped" : null;
  return role === "user" && realUser && isOwnerPrompt(text, metadata) ? "owner" : null;
}

/**
 * Whether the owner's latest message still waits for a turn to answer it:
 * scanning back from `end`, an owner message ("owner") comes before any turn
 * already stamped with ownerReply ("stamped"). Unstamped turns (interrupted,
 * suspended, older history) don't answer him, so a replay or the next clean
 * finish does. Reaching the start of `messages` answers `startsTranscript`
 * false: only a window cut from a longer transcript may hide his message.
 */
export function ownerAwaitsReply<T>(
  messages: readonly T[],
  end: number,
  mark: (message: T) => OwnerReplyMark,
  startsTranscript: boolean,
): boolean {
  for (let index = Math.min(end, messages.length) - 1; index >= 0; index--) {
    const found = mark(messages[index]!);
    if (found === "owner") return true;
    if (found === "stamped") return false;
  }
  return !startsTranscript;
}

const AUDIO_ATTACHMENT = /(?:^voice-message|\.(?:ogg|oga|opus|m4a|mp3|wav|aac))$/i;

/**
 * The owner's relayed words as they read in a bubble: attachment lines
 * (`[attachment:ID] IMG_1181.png`, `[📎 voice-message.ogg]`) become
 * `📎 IMG_1181.png` / `🎤 voice message`, and the `[message]` placeholder
 * Discord relays for a message with no text goes when attachments say what
 * it was (alone, it reads `📎 attachment`).
 */
function readableRelayBody(raw: string): string | null {
  let attachments = 0;
  const attachment = (name: string) => {
    attachments++;
    const file = name.trim();
    return AUDIO_ATTACHMENT.test(file) ? "🎤 voice message" : `📎 ${file || "attachment"}`;
  };
  const lines = raw.split("\n").map(line => line
    .replace(/^\s*\[attachment:[^\]]*\]\s*(.*)$/, (_, name: string) => attachment(name))
    .replace(/\[📎 ([^\]]*)\]/g, (_, name: string) => attachment(name)));
  const kept = lines.filter(line => !(line.trim() === "[message]" && attachments > 0));
  const body = kept.join("\n").trim();
  if (body === "[message]") return "📎 attachment";
  return body ? body : null;
}

/** Persistent request throughput samples belonging to one assistant message. */
export interface GenerationThroughput {
  provider: ProviderId;
  model: ModelId;
  /** Output tokens / request seconds (TTFT + generation) for this message's last ten API rounds. */
  rates: number[];
}

/** Metadata attached to a message, persisted by the daemon and rendered by clients. */
export interface MessageMetadata {
  /** This user message was submitted as native audio. */
  audio?: true;
  /** Display only, added to history pages: the message's saved recordings, in text order. */
  voice?: VoiceNote[];
  /** Only in live assistant snapshots, for targeting Stop across daemon restarts. */
  streamTurnId?: string;
  /** When the client sent this message. Client-originated. */
  startedAt: number;
  /** When the daemon finished. Null while streaming. */
  endedAt: number | null;
  /**
   * Start of the run's work timer: when the conversation last went from idle
   * to working (or woke from a long sleep). Turns handed off within the run
   * share it. Separate from startedAt, which remains the identity of this
   * provider turn.
   */
  workTimerStartedAt?: number;
  /** Model used. Client-originated (set on creation). */
  model: ModelId;
  /** Accumulated output tokens. Starts at 0, daemon sends periodic updates. */
  tokens: number;
  /** Independent of message/work elapsed time; never derived from accumulated tokens. */
  generationThroughput?: GenerationThroughput;
  /**
   * True for daemon-authored messages that should be visible to the model but
   * treated like system/UI notices instead of real user messages in clients.
   */
  system?: boolean;
  /** Machine-readable subtype for daemon-authored metadata/system notices. */
  kind?: string;
  /** Durable id used to deduplicate an accepted subagent completion notification. */
  subagentNotificationId?: string;
  /** Id for matching a direct send across reconnects, even when another client used the same clock. */
  directSendId?: string;
  /** Durable id used to deduplicate a user message accepted from the persistent queue. */
  queueEntryId?: string;
  /**
   * On a user message accepted from the queue: when its entry was queued
   * (when he sent it), where `startedAt` is when it was delivered. The chat
   * view places, groups and dates his message by it (docs/owner-chat.md).
   */
  queuedAt?: number;
  /** Provenance for a non-human prompt intentionally represented as a user turn. */
  automation?: UserMessageAutomation;
  /**
   * On a client_host or remote_host notice: the one machine client_bash or
   * remote_bash may run on without naming it, as the notice told the model.
   */
  defaultHost?: string;
  /** On a client_host notice: the key of the machine the user last wrote from (daemon client-hosts.ts). */
  clientOrigin?: string;
  /** On a folder_agents notice: the agents the model knows are working in its folder after it. */
  folderAgents?: FolderAgentRef[];
  /**
   * On a provider notice: a reminder the provider's own agent (Claude Code)
   * gave the model mid-turn, in its words. Clients that don't know the field
   * fold it like any provider notice.
   */
  reminder?: true;
  /** Set when the turn ran on API credits instead of a Claude subscription. */
  billing?: MessageBilling;
  /**
   * On a turn's final assistant message in a non-app conversation (owner
   * chat, docs/owner-chat.md): false, its final response is a work-log entry
   * (true only on history from before chat-through-tools). Absent on history
   * from before, on interrupted or suspended turns, in app conversations, and
   * in subagents' turns from before Dec 11 2026 (their final text was then
   * their report).
   */
  ownerReply?: boolean;
  /** On a sent_message entry: how it reached the owner. */
  sent?: SentMessageInfo;
  /** On a reaction entry: the emoji and the message it reacts to. */
  reaction?: ReactionInfo;
  /** On a legacy agent_message entry: where the agent's exo message went. */
  agentMessage?: AgentMessageInfo;
  /** On a message the owner typed in a chat: its id (the `[msg:…]` line the model sees). */
  messageId?: string;
  /** On his chat message that replies to an earlier one (r in the TUI): what it answers, as sent. */
  replyTo?: MessageQuote;
}

export type MessageBilling = "api-credits";

/** Build standard message metadata with sensible defaults. */
export function createMessageMetadata(
  startedAt: number,
  model: ModelId,
  options?: { endedAt?: number | null; tokens?: number },
): MessageMetadata {
  return {
    startedAt,
    endedAt: options?.endedAt ?? null,
    model,
    tokens: options?.tokens ?? 0,
  };
}

/**
 * Combine metadata from adjacent assistant fragments that render as one AI
 * message. This preserves the visible span across goal-continuation turns:
 * the rendered entry starts when the first fragment started, ends when the
 * last finished. Token counts are summed across distinct continuation turns;
 * fragments from the same turn keep the cumulative token count instead.
 */
export function combineMessageMetadata(
  current: MessageMetadata | null | undefined,
  next: MessageMetadata | null | undefined,
): MessageMetadata | null {
  if (!current && !next) return null;
  if (!current) return next ? { ...next } : null;
  if (!next) return { ...current };

  const sameAssistantTurn = current.startedAt === next.startedAt;

  return {
    ...next,
    startedAt: Math.min(current.startedAt, next.startedAt),
    endedAt: current.endedAt == null || next.endedAt == null
      ? null
      : Math.max(current.endedAt, next.endedAt),
    model: next.model,
    // Fragments with the same startedAt are pieces of one assistant turn (for
    // example tool-round salvage on abort), so their token counts are already
    // cumulative. Distinct starts are separate continuation turns and should add.
    tokens: sameAssistantTurn ? Math.max(current.tokens, next.tokens) : current.tokens + next.tokens,
    // A fragment that answered the owner keeps the whole entry a reply.
    ...(current.ownerReply === true || next.ownerReply === true
      ? { ownerReply: true }
      : next.ownerReply === undefined && current.ownerReply !== undefined ? { ownerReply: current.ownerReply } : {}),
  };
}

// ── Messages ────────────────────────────────────────────────────────

export interface UserMessage {
  role: "user";
  text: string;
  images?: ImageAttachment[];
  metadata: MessageMetadata | null;
  /** Daemon-authored identity of this exact transcript boundary for safe unwinds. */
  unwindFingerprint?: string;
  /** Daemon-owned rewind point for Ctrl-W history editing. */
  contextCheckpoint?: UserMessageContextCheckpoint;
}

/** Safe client projection of the context immediately before a user message. */
export interface UserMessageContextCheckpoint {
  /** Last provider-reported (or daemon-estimated) context at this rewind point. */
  contextTokens: number | null;
  /** False when the message is represented by the latest irreversible compaction. */
  editable: boolean;
}

export interface AIMessage {
  role: "assistant";
  blocks: Block[];
  metadata: MessageMetadata | null;
}

/**
 * System messages are daemon-generated notices (errors, status changes).
 * Shown to the user, persisted in the conversation, never sent to the AI.
 */
export interface SystemMessage {
  role: "system";
  text: string;
  color?: string;
  metadata: MessageMetadata | null;
  /** Client-only notice the daemon never stored: not a canonical history entry. */
  localOnly?: true;
}

/**
 * Per-conversation system instructions. Stored as messages[0], appended
 * to the global system prompt before each API call. Never sent as an
 * API message — only used to augment the system prompt string.
 */
export interface SystemInstructionsMessage {
  role: "system_instructions";
  text: string;
  metadata: null;
}

export type Message = UserMessage | AIMessage | SystemMessage | SystemInstructionsMessage;

// ── Conversation BTW panel ─────────────────────────────────────────

/** One question/answer turn inside a durable BTW session. */
export interface ConversationBtwTurn {
  /** Stable mutation identity used to deduplicate follow-up delivery. */
  id: string;
  query: string;
  startedAt: number;
  endedAt: number | null;
  phase: "running" | "complete" | "error";
  /** Assistant display history for this turn. */
  blocks?: Block[];
  /** Plain answer projection retained for compatibility and non-visual consumers. */
  text: string;
  status: string;
}

/** Durable BTW thread owned by a conversation until explicitly closed. */
export interface ConversationBtw {
  /** Stable identity of the retained panel/thread. */
  sessionId: string;
  /** Latest turn projection retained for compatibility with one-shot clients. */
  query: string;
  provider: ProviderId;
  model: ModelId;
  startedAt: number;
  endedAt: number | null;
  phase: "running" | "complete" | "error";
  /**
   * Assistant display history for the isolated turn. New sessions always include
   * this; it remains optional on the wire so panels persisted by older versions
   * can be upgraded from `text` when they are loaded.
   */
  blocks?: Block[];
  /** Plain answer projection retained for compatibility and non-visual consumers. */
  text: string;
  status: string;
  /** Complete BTW question/answer history. Missing on sessions created by older versions. */
  turns?: ConversationBtwTurn[];
}

// ── Conversation goals ───────────────────────────────────────────────

export type ConversationGoalStatus = "active" | "paused" | "blocked" | "complete";

export interface ConversationGoal {
  objective: string;
  status: ConversationGoalStatus;
  /** Legacy data, ignored. New goals never write these permission flags. */
  pausable?: boolean;
  completable?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Number of automatic continuation turns started since the goal was set. */
  turns: number;
  /** Who most recently paused the goal. Older saved goals omit this. */
  pausedBy?: "user" | "controller";
  /** Concise input/completion context retained across client reloads. */
  pauseReason?: string;
  /** Explanation/evidence for the most recent stopped state. */
  reason?: string;
  /** Legacy turn budget, ignored and stripped on load. */
  maxTurns?: number;
  /** Optional limit on active time, across resumes. Work stops when it runs out. */
  maxTimeMs?: number;
  /** Active time from finished active periods; paused/blocked/complete time is excluded. */
  activeMs?: number;
  /** Start of the current active period; set only while active. */
  activeSince?: number;
  /** Consecutive empty successful turns; guards against provider empty-output loops. */
  emptyTurns?: number;
}

// ── Conversation summary ────────────────────────────────────────────

/** Ephemeral work currently owned by a conversation. */
export interface ActiveTaskInfo extends ConversationTaskSummary {
  ownerConversationId: string;
  status: "running" | "stopping";
  toolName?: string;
  pid?: number;
  backgroundedAt?: number;
  outputPath?: string;
  cwd?: string;
}

export interface ConversationTaskSummary {
  /** Child conversation id for subagents, or the tool-owned task id for background work. */
  id: string;
  kind: "subagent" | "background" | "chrono";
  /** Short subagent conversation title or a compact background-command description. */
  title: string;
  /** Unix epoch milliseconds when this work started. */
  startedAt: number;
  /** Next due time for sleeping/scheduled Chrono work. */
  dueAt?: number;
  /** Chrono lifecycle shown by the focused-conversation Tasks UI. */
  chronoMode?: "wait" | "sleep" | "wake";
  /** Original provider id when a collision required a unique Chrono task id. */
  chronoToolCallId?: string;
  /**
   * A Chrono schedule whose occurrence is executing now: `startedAt` is when
   * the run began and `dueAt` is the occurrence it is running.
   */
  chronoRunning?: true;
  /** Tool running background work, e.g. `Agent` for a Claude Code background subagent. */
  toolName?: string;
}

/** How an external notification subscription handles events for its conversation. */
export type ExternalNotificationDelivery = "wake" | "inbox" | "soft";

/** Health of an external notification subscription's source. */
export type ExternalIntegrationStatus = "active" | "offline" | "disabled";

/** Durable external notification route projected into conversation UI. */
export interface ExternalIntegrationSummary {
  /** Stable daemon-owned subscription id. */
  id: string;
  /** External tool manifest name, for example `discord` or `whatsapp`. */
  toolName: string;
  /** Tool-owned opaque source id. */
  sourceId: string;
  /** Display label: the user-set subscription name, else the tool's source label. */
  label: string;
  /** Tool-supplied source label, present only when a user-set name replaces it in `label`. */
  sourceLabel?: string;
  /** Optional longer explanation of which external events this source emits. */
  description?: string;
  delivery: ExternalNotificationDelivery;
  status: ExternalIntegrationStatus;
  createdAt: number;
}

export interface ConversationSummary {
  id: string;
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** Conversation title. The daemon owns automatic title generation. */
  title: string;
  /** Optional persistent objective that can auto-continue while active. */
  goal?: ConversationGoal | null;
  marked: boolean;
  pinned: boolean;
  /** Whether this conversation is explicitly muted. */
  muted?: boolean;
  streaming: boolean;
  /** Active provider turn is waiting for connectivity or capacity. */
  providerWaiting?: boolean;
  /** False for maintenance jobs that must be aborted, but not replayed, across daemon restarts. */
  restartRecoverable?: boolean;
  unread: boolean;
  /**
   * Chat messages since the last read. An unread inbox notice alone has zero.
   * Omitted means one when unread, otherwise none.
   */
  unreadCount?: number;
  /**
   * Daemon-owned attention policy. Muted conversations still report live
   * streaming state, but clients should not emit completion notifications.
   * Omitted means notifications are allowed.
   */
  notificationsMuted?: boolean;
  sortOrder: number;
  /** Folder containing this conversation. Null means the sidebar root. */
  folderId?: string | null;
  /**
   * The conversation that spawned this one as an exo subagent; absent for a
   * top-level conversation. Clients fold a top-level conversation's messages
   * from its subagents like notifications.
   */
  parentConversationId?: string;
  /**
   * The daemon splits this conversation's turns into replies to the owner and
   * quiet work (MessageMetadata.ownerReply) and offers send_user_message:
   * clients may show it as a chat. Subagents have it too (since Dec 11
   * 2026); absent for apps and daemons without owner chat.
   */
  ownerChat?: true;
  /** Ephemeral number of child subagent turns currently running for this conversation. */
  subagentCount?: number;
  /** Ephemeral number of detached background tool processes currently running for this conversation. */
  backgroundTaskCount?: number;
  /** Ephemeral task details used by focused-conversation activity UI. */
  tasks?: ConversationTaskSummary[];
  /** Durable external notification subscriptions targeting this conversation. */
  integrations?: ExternalIntegrationSummary[];
  /**
   * Hash of the conversation's scratchpad.ansi (drawingHash) or scratchpad.md
   * (scratchpadHash); absent when both are missing or blank. Its contents come
   * in scratchpads/scratchpad_updated.
   */
  scratchpad?: string;
  /**
   * Model switch asked for while the conversation streamed: it takes effect
   * when the turn ends, before the next one starts. Absent when none waits.
   */
  pendingModel?: PendingModelSelection;
}

/** A model (and its effort) waiting for the conversation's turn to end. */
export interface PendingModelSelection {
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  /** Absent when the switch should inherit speed at the end of the turn. */
  fastMode?: FastMode;
}

export interface FolderSummary {
  id: string;
  name: string;
  /** Parent folder. Null means the sidebar root. */
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  /** Whether this folder explicitly mutes itself and all of its descendants. */
  muted?: boolean;
  sortOrder: number;
  /** Effective parent→child AGENTS.md context for draft chats in this folder. */
  effectiveInstructions?: string;
}

export type SidebarItemRef =
  | { type: "conversation"; id: string }
  | { type: "folder"; id: string };

// ── Conversation sorting ────────────────────────────────────────────

/** Canonical sort: pinned first (by sortOrder), then unpinned (by sortOrder). */
export function sortConversations<T extends Pick<ConversationSummary, "pinned" | "sortOrder">>(list: T[]): T[] {
  return list.sort(compareConversations);
}

/** Comparator for conversation sorting. Usable standalone with Array.sort(). */
export function compareConversations(
  a: Pick<ConversationSummary, "pinned" | "sortOrder">,
  b: Pick<ConversationSummary, "pinned" | "sortOrder">,
): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return a.sortOrder - b.sortOrder;
}

// ── Sort-order placement helpers ────────────────────────────────────
// Used by both daemon (authoritative) and TUI (optimistic) to compute
// where a conversation lands when pinned/unpinned/created.

type SortOrderEntry = Pick<ConversationSummary, "id" | "pinned" | "sortOrder">;

/** sortOrder that places an item at the bottom of the pinned section. */
export function bottomPinnedOrder(items: Iterable<SortOrderEntry>, excludeId: string): number {
  let maxOrder = -Infinity;
  for (const c of items) {
    if (c.pinned && c.id !== excludeId && c.sortOrder > maxOrder) maxOrder = c.sortOrder;
  }
  return maxOrder === -Infinity ? 0 : maxOrder + 1;
}

/** sortOrder that places an item at the top of the unpinned section. */
export function topUnpinnedOrder(items: Iterable<SortOrderEntry>, excludeId?: string): number {
  let minOrder = 0;
  for (const c of items) {
    if (!c.pinned && c.id !== excludeId && c.sortOrder < minOrder) minOrder = c.sortOrder;
  }
  return minOrder - 1;
}

// ── Tool display info (daemon → TUI on connect) ────────────────────

export interface ToolDisplayInfo {
  name: string;     // "bash", "read", etc.
  label: string;    // "$", "Read", etc.
  color: string;    // hex color "#d19a66"
}

/**
 * An MCP tool Claude Code calls as `mcp__<server>__<tool>`. Its label is the
 * server, readable, the way a bash call to an external tool shows that tool's
 * name; the tool itself leads the call's detail. Null for other names.
 */
export function parseMcpToolName(name: string): { label: string; tool: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!match) return null;
  const label = match[1].replace(/^claude_ai_/, "").replace(/_/g, " ").trim() || match[1];
  return { label, tool: match[2] };
}

/** Free text of an `exo` call up to this long, on one line, stays on its header line. */
export const EXO_INLINE_TEXT_MAX = 100;

/**
 * Detail of an `exo` call. Its header names the action and its target
 * (`message: <conversation>`, `subagent (opus)`); free text (a prompt, a
 * message, a restart reason) follows it after `: ` when short, and otherwise
 * on the lines after the header, in full with its line breaks kept, for
 * clients to show as the call's body.
 */
export function exoCallDetail(input: Record<string, unknown>): string {
  const action = (["subagent", "message", "status", "restart", "reparent"] as const).find(key => input[key] !== undefined) ?? "abort";
  const str = (value: unknown) => typeof value === "string" ? value : "";
  let header: string = action;
  let text = str(input[action]);
  if (action === "reparent") {
    const reparent = input.reparent as { conversations?: unknown; parent?: unknown } | undefined;
    const moved = Array.isArray(reparent?.conversations) ? reparent.conversations.map(str).filter(Boolean) : [];
    return `reparent: ${moved.join(", ")} → ${str(reparent?.parent)}`;
  }
  if (action === "message") {
    const message = input.message as { conversation?: unknown; text?: unknown } | undefined;
    header = `message: ${str(message?.conversation)}`;
    text = str(message?.text);
  } else if (action === "subagent") {
    const args = input.args as { model?: unknown; effort?: unknown } | undefined;
    const options = [str(args?.model), str(args?.effort)].filter(Boolean);
    if (options.length) header = `subagent (${options.join(", ")})`;
  }
  text = text.trim();
  if (!text) return header;
  return !text.includes("\n") && text.length <= EXO_INLINE_TEXT_MAX ? `${header}: ${text}` : `${header}\n${text}`;
}

/**
 * Bash command style — maps a command prefix to TUI display properties.
 * Global external-tool styles are sent alongside ToolDisplayInfo; local styles
 * may instead be snapshotted on an individual tool call.
 */
export interface ExternalToolStyle {
  cmd: string;      // command prefix to match (e.g. "gmail")
  label: string;    // TUI label (e.g. "Gmail")
  color: string;    // hex color "#4ddbb7"
}

// ── Usage data ──────────────────────────────────────────────────────

export interface UsageWindow {
  /** Utilization percentage, 0–100. */
  utilization: number;
  /** Unix timestamp (ms) when this window resets. Null if unknown. */
  resetsAt: number | null;
  /**
   * Combined over several accounts: each account's reset time, soonest
   * first (`resetsAt` is the first). Omitted for a single account.
   */
  resets?: number[];
}

/**
 * Claude: an account's Fable allowance, the share of its weekly limit that
 * Fable models may use (a `weekly_scoped` row of Claude Code's usage report):
 * the percent of the allowance used and when it resets. Combined over several
 * accounts it is a plain window on the `capacity` scale, like `sevenDay`.
 */
export interface FableUsage extends UsageWindow {
  /** The allowance as a percent of the weekly limit (50), when the report says. */
  allowanceOfWeekly?: number;
  /**
   * A Fable request was refused for lack of allowance, or moved onto paid
   * extra usage: no Fable turns on this account until this time (ms).
   */
  limitedUntil?: number | null;
}

export interface UsageResetCredits {
  /** Number of earned rate-limit resets currently available. */
  availableCount: number;
  /** Unix timestamp (ms) of the next available reset credit to expire. */
  nextExpiresAt: number | null;
}

/**
 * A weekly-limit reset the provider's staff announced ahead of time ("reset
 * landing tomorrow by 4pm PST"), recorded with `announce_reset`. Cleared once
 * the reset lands or some hours after `landsBy` passes.
 */
export interface AnnouncedReset {
  /** When it is due to have landed (ms). */
  landsBy: number;
  /** When it was recorded (ms). */
  setAt: number;
  /** Where it was announced. */
  url?: string;
  note?: string;
}

export interface UsageData {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  /**
   * Percent that means "full": 100 per account combined into this usage
   * (two Claude accounts: 0–200%). Omitted for a single account (100).
   */
  capacity?: number;
  /**
   * Combined Claude usage with some account that has no 5-hour limit: what
   * means "full" for `fiveHour`, 100 per account that still has one (0: none
   * does). Omitted when no account is known to have lost the limit.
   */
  fiveHourCapacity?: number;
  /**
   * One Claude account: its full `/usage` report had no 5-hour window, so the
   * limit does not apply to it. A null `fiveHour` without this is only unknown.
   */
  noFiveHourLimit?: boolean;
  /**
   * Earned limit resets still available: OpenAI's reset credits, and Claude's
   * reset grants when Claude Code's usage report carries them (`cedar_ember`;
   * combined over accounts: every account's together, the nearest expiry).
   * Omitted for older caches and unsupported providers.
   */
  resetCredits?: UsageResetCredits | null;
  /**
   * OpenAI logged in with an API key: no plan windows (both null), but what
   * the key spent through this daemon, counted from response usage.
   */
  apiKey?: ApiKeyUsage | null;
  /** Claude: the API-credit fallback (providers.anthropic.apiCreditFallback), when it is configured. */
  apiCredits?: ApiCreditsUsage | null;
  /** Claude: the Fable allowance, one account's or combined. Null: the account has none; omitted: not reported. */
  fable?: FableUsage | null;
  /**
   * Combined Claude usage with some account that has no Fable allowance: what
   * means "full" for `fable`, 100 per account that has one (or whose report
   * is not in yet). Omitted when no account is known to be without one.
   */
  fableCapacity?: number;
  /** A weekly reset announced ahead of time; omitted when none is. */
  announcedReset?: AnnouncedReset | null;
}

/** Claude turns running on API credits while every subscription account is at a limit. */
export interface ApiCreditsUsage {
  /** Turns go to API credits now, or one is still running on them. */
  active: boolean;
  /** A key can take a turn now (some subscription account may still be preferred). */
  ready: boolean;
  /** Label of the key new credit turns take now; null when none is left. */
  label: string | null;
  /** Why new credit turns take that key (soonest-expiring credit, config order, …). Omitted by older daemons. */
  labelReason?: string | null;
  /** Estimated spend this billing cycle, every key together, from the local ledger. */
  spentUsd: number;
  /** With no key ready: when one can take turns again (a rate limit ends), if known. */
  resetAt: number | null;
  /** The balance of the key in use (`label`): its organization's, as on the Accounts screen. */
  balanceUsd?: number | null;
  grantedUsd?: number | null;
  /** That balance is only an estimate. */
  approximate?: boolean;
  /**
   * Every configured key's credits together, each Console organization once
   * (the status bar's Credit and Expiry rows). Omitted by older daemons.
   */
  pool?: ApiCreditPool | null;
  /**
   * While every subscription account is at a usage limit: the soonest one can
   * take turns again; null when unknown. Omitted by older daemons.
   */
  subscriptionsBackAt?: number | null;
}

/** API credits pooled over every configured key. */
export interface ApiCreditPool {
  balanceUsd: number;
  grantedUsd: number;
  /** Some of it is only an estimate (never synced from the Console, or synced hours ago). */
  approximate: boolean;
  /** A Console session the balance is read through is signed out. */
  signInNeeded?: boolean;
  /** Each grant that has not expired and what is left of it, soonest expiry first (never-expiring ones last). */
  grants: ApiCreditGrantLeft[];
}

export interface ApiCreditGrantLeft {
  leftUsd: number;
  grantedUsd: number;
  /** When it expires (ms); null: it does not. */
  expiresAt: number | null;
}

/** Spend counted from the usage OpenAI reported for API-key requests. */
export interface ApiKeySpend {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  requests: number;
  /** Published-rate estimate of the priced requests. */
  estimatedCostUsd: number;
  /** Requests whose model has no published per-token rate here (images, audio): counted, not priced. */
  unpricedRequests: number;
}

export interface ApiKeyUsage {
  /** Redacted key, e.g. `sk-proj-…abcd`. */
  label: string;
  /** Local calendar day. */
  today: ApiKeySpend;
  /** Local calendar month so far. */
  month: ApiKeySpend;
  /** `providers.openai.monthlyBudgetUsd`: draws the spend as bars against it; unset shows plain amounts. */
  monthlyBudgetUsd?: number | null;
  /** `providers.openai.credit`: the spend against a prepaid credit grant. Takes precedence over the budget. */
  credit?: ApiKeyCredit | null;
}

/** A prepaid credit grant and what the local ledger has counted against it (an estimate, not OpenAI's balance). */
export interface ApiKeyCredit {
  amountUsd: number;
  /** Local day (YYYY-MM-DD) the grant was credited. */
  since: string;
  /** Local day it expires, if it does. */
  expires: string | null;
  /** The daemon's local day these figures are for. */
  asOf: string;
  /** Estimated spend from `since` through today. */
  usedUsd: number;
  /**
   * First day on or after `since` the ledger has requests for; null when none.
   * Later than `since` means the days between were not tracked.
   */
  firstTrackedDay: string | null;
  /** Estimated spend over the last `paceDays` days (at most 7, today included, not before `firstTrackedDay`). */
  paceUsd: number;
  paceDays: number;
}

// ── Token stats ─────────────────────────────────────────────────────

export const TOKEN_USAGE_SOURCES = [
  "conversation",
  // Historical accounting only; new goal turns use "conversation".
  "goal_controller",
  "btw",
  "llm_complete",
  "title_generation",
  "browse_summary",
  "context_summary",
  "context_compaction",
  // Historical accounting only; next-message suggestions were removed.
  "next_message_suggestion",
] as const;

export type TokenUsageSource = typeof TOKEN_USAGE_SOURCES[number];

export interface TokenTrackingContext {
  source: TokenUsageSource;
  conversationId?: string;
}

export interface TokenUsageTotals {
  inputTokens: number;
  /** Provider-reported cache hits/reads. */
  cachedInputTokens: number;
  /** Provider-reported cache misses/writes (OpenAI `cache_write_tokens`). */
  cacheMissInputTokens: number;
  /** Input explicitly known to be neither a cache hit nor a cache miss/write. */
  uncachedInputTokens: number;
  /** Residual input whose cache category was not fully reported. */
  unmeasuredInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  requests: number;
  /** API-price estimate captured with the exact request rate class; excludes unpriceable input. */
  estimatedInputCostUsd: number;
  /** API-price estimate captured with the exact request rate class. */
  estimatedOutputCostUsd: number;
  /** Input tokens covered by estimatedInputCostUsd. */
  pricedInputTokens: number;
  /** Output tokens covered by estimatedOutputCostUsd. */
  pricedOutputTokens: number;
}

export interface TokenStatsBucket extends TokenUsageTotals {
  byProvider: Partial<Record<ProviderId, TokenUsageTotals>>;
  byModel: Record<ModelId, TokenUsageTotals>;
  bySource: Partial<Record<TokenUsageSource, TokenUsageTotals>>;
}

export interface TokenStatsDay extends TokenStatsBucket {
  /** Local calendar day in YYYY-MM-DD form. */
  day: string;
}

export interface TokenStatsSnapshot {
  /** Last time the backing stats store changed, or null if empty. */
  updatedAt: number | null;
  /** Today bucket in local time. Always present, zeroed when unused. */
  today: TokenStatsDay;
  /** Lifetime totals across all recorded days. */
  lifetime: TokenStatsBucket;
  /** Active days only, newest first. */
  days: TokenStatsDay[];
}

export function createTokenUsageTotals(): TokenUsageTotals {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheMissInputTokens: 0,
    uncachedInputTokens: 0,
    unmeasuredInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    requests: 0,
    estimatedInputCostUsd: 0,
    estimatedOutputCostUsd: 0,
    pricedInputTokens: 0,
    pricedOutputTokens: 0,
  };
}

export function createTokenStatsBucket(): TokenStatsBucket {
  return {
    ...createTokenUsageTotals(),
    byProvider: {},
    byModel: {},
    bySource: {},
  };
}

export function createTokenStatsDay(day: string): TokenStatsDay {
  return {
    day,
    ...createTokenStatsBucket(),
  };
}
