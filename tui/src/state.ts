import { createResourcesBreakdownCache, type ResourcesBreakdownCache, type ResourcesPanelState } from "./resourcespanel";
import type { ProvisionalOpen } from "./cachedopen";
import type { FastMode } from "@exocortex/shared/messages";
/**
 * TUI render state.
 *
 * Owns the shape of the UI state that drives rendering.
 * Message and block types live in messages.ts.
 */

import { createEmptyProviderAuthInfo } from "@exocortex/shared/auth";
import { productConversationDefaults, type ConversationDefaults } from "@exocortex/shared/config";
import type { ProviderId, ProviderInfo, ModelId, EffortLevel, UsageData, ToolDisplayInfo, ExternalToolStyle, ImageAttachment, ModelInfo, TokenStatsSnapshot, UserMessage } from "./messages";
import { supportsImageInputsForModel } from "./messages";
import type { Message, AIMessage, SystemMessage, Block, ConversationSummary, ToolResultBlock } from "./messages";
import { conversationById, createSidebarState, replaceConversationAt } from "./sidebar/state";
import { loadHideSensitiveInfoPreference } from "./privacy";
import { readConfig } from "./configfile";
import { loadClockPreference, type ClockFormat } from "./clock";
import { loadBubbleSidePreference, type BubbleSide } from "./chatbubbles";
import { loadAllMessagesPreference, loadDiagnosticsPreference, loadTurnWorkPreference } from "./diagnostics";
import { theme } from "./theme";
import type { MessageBound, RenderLineAnchor } from "./conversation";
import type { ModelLadderState } from "./modelladder";
import type { WrapCopyLine } from "./textwrap";
import type { PanelFocus } from "./focus";
import type { ChatFocus } from "./chat";
import type { SidebarState } from "./sidebar";
import { loadSidebarFolderViewPreference } from "./sidebar/folderview";
import type { VimState } from "./vim";
import { createVimState } from "./vim/types";
import { createHistoryCursor, type HistoryCursor } from "./historymotions";
import type { FailedSend, UnconfirmedSend } from "./sendecho";
import type { ChatNewBelow } from "./chatnewbelow";
import type { SearchDirection } from "./search";
import type { UndoState } from "./undo";
import { commitInsertSession, createUndoState, markInsertEntry } from "./undo";
import type { AutocompleteState } from "./autocomplete";
import { DEFAULT_RESOURCES_SHAPE, type ResourcesShape } from "./machine-resources";
import { ScratchpadStore } from "./scratchpadstore";
import type { SideCard } from "./sidecards";
import type { AccountsSnapshot, ConversationDefaultsSnapshot, MachineResources, ConversationGoal, MacroEnvironment, ProviderAuthInfo, UserMacro, ProviderProxyInfo, QueuedCommandInvocation, QueueTiming, QueueWaitTarget as ProtocolQueueWaitTarget, UserMessageAutomation } from "./protocol";
import type { VoiceChatMessageState, VoicePromptState } from "./voice";
import type { TokenStatsView } from "./commands/tokens";
import type { BtwPanelState } from "./btw/state";
import { createConversationScrollState, type ConversationScrollState } from "./conversationscroll/types";
import type { InlineImageTarget } from "./inlineimages";
import type { PromptImage } from "./imagepaste";
import type { ImageModalState } from "./imagemodal";
import type { AccountsOpenRequest, AccountsScreenState } from "./accountsscreen";
import type { InstructionsModalState } from "./instructions/state";
import { createInstructionsStore, type InstructionsStore } from "./instructions/store";
import { createUserMacroStore, type UserMacroStore } from "./usermacros/store";
import type { UserTextSpan } from "./usertextcells";

// ── Queue types ────────────────────────────────────────────────────

export type { QueueTiming } from "./protocol";

export type QueueWaitTarget = ProtocolQueueWaitTarget;

export interface QueuedMessage {
  /** Stable daemon queue identity. Optional only for transient test/voice placeholders. */
  id?: string;
  /** Local shadow awaiting its first authoritative daemon snapshot. */
  optimistic?: boolean;
  /** Its chat was refused before this enqueue settled. Recover on a blank draft. */
  creationRefused?: true;
  /** Sent from the chat view: shown as delivered; a refusal stays on its bubble (failedSends). */
  fromChat?: true;
  convId: string;
  text: string;
  /** A queued command to execute instead of sending text as a user message. */
  command?: QueuedCommandInvocation;
  timing: QueueTiming;
  images?: ImageAttachment[];
  /** The chat id of the message his replies to (QueuedMessageInfo.replyTo). */
  replyTo?: string;
  /** Local excerpt for a reply whose target has scrolled out of loaded history. */
  replyQuote?: import("./messages").MessageQuote;
  /**
   * The daemon owns both stream-relative delivery and the global-idle `/queue`
   * FIFO. The TUI retains only an optimistic/display projection.
   */
  source?: "daemon" | "global-idle";
  /** Machine-readable provenance for daemon/model-authored queued prompts. */
  automation?: UserMessageAutomation;
  /** New-conversation /queue entries reserve a client conversation id here. */
  target?: "conversation" | "new-conversation";
  /** Captured draft settings for target === "new-conversation". */
  provider?: ProviderId;
  model?: ModelId;
  effort?: EffortLevel;
  fastMode?: FastMode;
  folderId?: string | null;
  /** Daemon-evaluated dependency that must be idle before delivery. */
  waitTarget?: QueueWaitTarget;
  createdAt?: number;
}

export interface QueuePromptState {
  /** Original buffer when trimming or inline commands changed the submitted text. */
  rawText?: string;
  text: string;            // the message text being queued
  selection: QueueTiming;  // which option is highlighted
  images?: ImageAttachment[];
  /** Automatically confirmed in the chat view. */
  fromChat?: true;
}

export interface AuthQueuedMessage {
  convId: string | null;
  echo: UserMessage;
  /** A blank chat has no id yet. Its waiting messages share this destination. */
  draft?: { provider: ProviderId; model: ModelId; effort: EffortLevel; fastMode: FastMode; folderId: string | null };
}

// ── Edit message modal types ──────────────────────────────────────

/** Sentinel index for queued messages in the edit message modal. */
export const EDIT_INDEX_QUEUED = -1;

export interface EditMessageItem {
  /** Index counting only user messages (0-based). -1 for queued. */
  userMessageIndex: number;
  text: string;
  isQueued: boolean;
  waitingForSignIn?: true;
  keptDraft?: true;
  images?: ImageAttachment[];
  /** Original local message object, when this item represents a rendered user message. */
  message?: UserMessage;
  /** Actual object from state.messages before any canonicalization. */
  sourceMessage?: UserMessage;
  /** Original local queue object, when this item represents a queued message. */
  queuedMessage?: QueuedMessage;
}

export interface EditMessageState {
  items: EditMessageItem[];
  /** Includes compact prompts that cannot themselves be chosen for editing. */
  reviewedPrompts?: { firstIndex: number; messages: UserMessage[] };
  selection: number;        // index into items[]
  scrollOffset: number;     // for scrolling long lists
}

/** Cached layout values — set by the renderer, read by scroll and mouse functions. */
export interface LayoutCache {
  totalLines: number;      // total rendered message lines
  messageAreaHeight: number; // visible rows for messages
  /** Width used only for history rows vertically beside a right-hand task panel. */
  historyWidth: number;
  /** Width history is laid out at (totalLines counts rows of this width). */
  chatWidth: number;
  /** Screen rectangle occupied by the task panel; clicks there never reach the history under it. */
  taskPanelRect: { top: number; bottom: number; left: number; right: number } | null;
  /** Rows the expanded task panel can scroll; 0 when everything fits or it is collapsed. */
  taskPanelMaxScroll: number;
  /** A click on the task panel toggles its expansion: false while the collapsed card already shows everything. */
  taskPanelToggleable: boolean;
  /** Screen cells of the task panel's subagent rows, each opening its child conversation on Shift+click. */
  taskPanelLinks: Array<{ row: number; left: number; right: number; convId: string }>;
  /** Screen rectangle of the Subscriptions card below the Tasks panel; like taskPanelRect. */
  subscriptionsRect: { top: number; bottom: number; left: number; right: number } | null;
  /** Rows the expanded Subscriptions card can scroll; 0 when everything fits or it is collapsed. */
  subscriptionsMaxScroll: number;
  /** A click on the Subscriptions card toggles its expansion: false while the collapsed card already shows everything. */
  subscriptionsToggleable: boolean;
  /** Screen rectangle of the Scratchpad card below the Subscriptions card; like taskPanelRect. */
  scratchpadRect: { top: number; bottom: number; left: number; right: number } | null;
  /** Rows the expanded Scratchpad card can scroll; 0 when everything fits or it is collapsed. */
  scratchpadMaxScroll: number;
  /** A click on the Scratchpad card toggles its expansion: false while the collapsed card already shows everything. */
  scratchpadToggleable: boolean;
  /** The Scratchpad card is a drawing (scratchpaddrawing.ts): it has no header, all of it is the fold target. */
  scratchpadDrawn: boolean;
  /** Screen rectangle of the status line's usage block; a click there opens the Accounts screen. */
  usageBlockRect: { top: number; bottom: number; left: number; right: number } | null;
  /** Screen rectangle of the status line's resources block; a click there opens or closes the resources breakdown. */
  resourcesBlockRect?: { top: number; bottom: number; left: number; right: number } | null;
  /** Canonical history row and source/display offsets rendered on each message-area row. */
  historyViewportRows: Array<{ lineIndex: number; startCol: number; displayPrefixWidth: number; endCol?: number; userText?: UserTextSpan } | null>;
  chatCol: number;         // 1-based column where chat area starts
  sepAbove: number;        // first row below the message area (search bar or separator)
  firstInputRow: number;   // row number of first input line
  sepBelow: number;        // row number of separator below prompt
}

export interface DeferredHistoryRenderState {
  convId: string | null;
  width: number;
  /** First message index currently included in the rendered suffix. */
  startMessageIndex: number;
  /** Incremented when a new deferred render generation starts. */
  generation: number;
  /** True once the full conversation has been rendered. */
  complete: boolean;
}

export interface SearchState {
  barOpen: boolean;
  barMode: "search" | "command";
  direction: SearchDirection;
  query: string;
  barInput: string;
  barCursorPos: number;
  highlightsVisible: boolean;
  savedScrollOffset: number;
  savedViewportHeight: number;
  savedHistoryCursor: HistoryCursor;
  originChatFocus: ChatFocus;
}

export interface RenderState {
  messages: Message[];
  /** Absolute index of the oldest currently loaded non-instructions display entry. */
  historyStartIndex: number;
  /**
   * First loaded block of the entry at historyStartIndex. Nonzero when only the
   * tail of a long AI entry is loaded; that entry is still a single message.
   */
  historyStartBlockIndex: number;
  /** Absolute index of the first user message in the loaded window. */
  historyStartUserIndex: number;
  /** Total non-instructions display entries reported by the latest canonical snapshot. */
  historyTotalEntries: number;
  /** Whether another page exists before historyStartIndex. */
  historyHasOlder: boolean;
  /** Revision on the last accepted open, for reusing output bodies across compact reloads. */
  loadedHistoryRev?: string;
  /**
   * The folded history Ctrl+I or Ctrl+Shift+I's unfold dropped above the view
   * (events/history-trim.ts), put back when the view folds again.
   */
  historyTrimmedAboveView: import("./events/history-trim").TrimmedHistory | null;
  /** True while an older-history page request is in flight. */
  historyLoadingOlder: boolean;
  /** Start time used to animate the older-history loading row. */
  historyLoadingStartedAt: number | null;
  /** Request id of the one older-history page currently in flight. */
  historyLoadingRequestId: string | null;
  /** Whether older history is needed was asked before the history had a layout (olderHistoryDue). */
  historyFillAwaitsLayout: boolean;
  /** Navigation to resume after older history is prepended. */
  pendingHistoryNavigation: import("./keybinds").Action | null;
  /** The AI message currently being streamed (not yet finalized). */
  pendingAI: AIMessage | null;
  /** Start time for the transient native context-compaction spinner. */
  contextCompactionStartedAt: number | null;
  /** When the streaming turn started waiting for the network to return (see network-wait.ts). */
  connectionWaitStartedAt: number | null;
  /** The link to the daemon is down (between a lost connection and the reconnect). */
  daemonLinkDown: boolean;
  connectionWaitLabel: string | null;
  /** The daemon's shared connectivity monitor: offline since when, or null while online. */
  daemonOfflineSince: number | null;
  /** True when pendingAI was hydrated from a daemon snapshot rather than live local chunks. */
  pendingAIHydratedFromSnapshot: boolean;
  /**
   * Started-at timestamp for a metadata-only pendingAI whose metadata should be
   * hidden while waiting for the matching terminal streaming_stopped. This is
   * set when a terminal stream notice (interrupt/error) arrives before any
   * visible assistant content, and cleared for every new assistant turn.
   */
  suppressPendingAIMetadataStartedAt: number | null;
  provider: ProviderId;
  hasChosenProvider: boolean;
  /** Connection-scoped cache received from the daemon; never read from local config. */
  conversationDefaults: ConversationDefaultsSnapshot | null;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
  goal: ConversationGoal | null;
  convId: string | null;
  /** Conversation opened ahead of its canonical load (remote routes); shown as a spinner. */
  conversationLoading: {
    convId: string;
    startedAt: number;
    preview?: { reqId: string; messages: Message[]; pendingAI: AIMessage | null; hasOlder: boolean };
  } | null;
  /**
   * The open conversation is painted from the on-disk view cache (over /ssh)
   * until the open's own answer confirms or replaces it (cachedopen.ts).
   */
  provisionalOpen: ProvisionalOpen | null;
  /**
   * Latest load_conversation this TUI still wants applied. A load for another
   * conversation navigates only when it answers this request; starting a draft
   * replaces it with NO_CONVERSATION_OPEN so
   * late or replayed opens cannot yank the user back. Null means untracked
   * (nothing opened through the tracked path yet; loads apply as before).
   */
  conversationOpenRequest: { reqId: string | null; convId: string | null } | null;
  /** Opens awaiting the daemon, including ones superseded by a faster switch. */
  pendingReads: Map<string, string>;
  /** A conversation the user marked unread (`M`) since this TUI last opened one; open, it keeps the mark. */
  keptUnreadConvId: string | null;
  /**
   * Conversations this TUI stopped (Ctrl+Q, or an edit that cut a running
   * turn) and shows as stopped before the daemon confirms. Summaries still
   * saying streaming are shown as stopped until the daemon's stop lands, a
   * new turn starts, or LOCAL_STOP_HOLD_MS passes.
   */
  locallyStopped: Map<string, { startedAt: number | null; at: number }>;
  /** Freeze only this reply until its stop arrives or a different turn takes over. */
  pendingLocalInterrupt: { convId: string; startedAt: number | null; turnId?: string } | null;
  /** Selected remote daemon route. Null means the local daemon. */
  sshRemote: { alias: string; connected: boolean } | null;
  macroEnvironment: MacroEnvironment | null;
  /** The daemon's user macros with this TUI's unconfirmed changes (see usermacros/store). */
  macroStore: UserMacroStore;
  /** The macro this TUI last deleted, for /macro undo. */
  lastDeletedMacro: UserMacro | null;
  /** When the prompt text last changed by typing (ms epoch), so /macro can hold errors briefly. */
  promptEditedAt: number;
  /** Route transition UI is independent of chat messages and startup loads. */
  sshConnecting: { phase: "probing" | "loading"; message: string } | null;
  /** Folder captured when the current blank draft was started. Sidebar browsing must not retarget it. */
  draftFolderId: string | null;
  inputBuffer: string;
  cursorPos: number;
  /** Preferred prompt column for repeated vertical movement (Vim curswant). */
  promptCurswant: number | null;
  cols: number;
  rows: number;
  scrollOffset: number;
  /** TUI-local per-conversation position memory and response-scroll policy. */
  conversationScroll: ConversationScrollState;
  /** Chat view: messages to him that landed below while he reads further up (chatnewbelow.ts). */
  chatNewBelow: ChatNewBelow | null;
  /** Whether each provider currently has configured credentials. */
  authByProvider: Record<ProviderId, boolean>;
  /** Rich auth metadata for each provider, reported by the daemon. */
  authInfoByProvider: Record<ProviderId, ProviderAuthInfo>;
  /** Rate-limit usage data keyed by provider. Null until first update per provider. */
  usageByProvider: Record<ProviderId, UsageData | null>;
  /** The connected daemon's machine (the remote's over /ssh); null until its first sample or while disconnected. */
  machineResources: MachineResources | null;
  /** The resources block's layout, drawn empty until a sample fills it; null: the daemon sends none (machine-resources.ts). */
  machineResourcesShape: ResourcesShape | null;
  /** A sample came on this connection. */
  machineResourcesSeen: boolean;
  /** Providers the daemon sends through /proxy; null when the daemon predates /proxy. */
  providerProxies: ProviderProxyInfo[] | null;
  /** Persistent token-accounting snapshot from the daemon. */
  tokenStats: TokenStatsSnapshot | null;
  /** A /tokens report waiting for the get_token_stats reply with this reqId. */
  pendingTokenStatsView: (TokenStatsView & { reqId: string }) | null;
  /** Input tokens from the latest API round. Zero for a blank chat; null when unknown. */
  contextTokens: number | null;
  /** Which panel has focus — sidebar or chat. */
  panelFocus: PanelFocus;
  /** Which sub-panel within chat has focus — prompt, chat history, or BTW history. */
  chatFocus: ChatFocus;
  /** Conversations sidebar state. */
  sidebar: SidebarState;
  /** The user opened or closed the sidebar this session: saved and restored views no longer do. */
  sidebarOpenChosen: boolean;
  /** Vim keybind engine state. */
  vim: VimState;
  /** Cached layout values — updated each render, read by scroll functions. */
  layout: LayoutCache;
  /** Progressive chat-history render state used to paint large conversations quickly. */
  deferredHistoryRender: DeferredHistoryRenderState | null;
  /** Pending message to send after conversation is created. */
  pendingSend: { active: boolean; text: string; images?: ImageAttachment[] };
  /** Direct sends shown before the daemon confirmed them (see sendecho.ts). */
  unconfirmedSends: UnconfirmedSend[];
  /** Messages blocked on login; auto-sent after successful authentication. */
  pendingAuthQueue: AuthQueuedMessage[];
  /** Unsent prompts for manual recall on this route, by chat (null for a blank draft). */
  keptDrafts: Map<UserMessage, string | null>;
  /** Unconfirmed messages kept locally on leaving this daemon. */
  routeDrafts: Map<UserMessage, string | null>;
  routeNotices: string[];
  /** Pending system instructions to apply after a conversation is created. */
  pendingSystemInstructions: string | null;
  /** Whether a just-created conversation should auto-generate its title. */
  pendingGenerateTitleOnCreate: boolean;
  /** Reserved id for a queued draft conversation that is still awaiting daemon creation. */
  pendingQueuedDraftConvId: string | null;
  /**
   * User-invoked notices buffered while streaming.
   *
   * These render as a live tail after the active AI message so slash-command
   * feedback stays visible at the bottom. Daemon-originated stream notices are
   * inserted inline instead.
   */
  streamingTailMessages: SystemMessage[];
  /** Canonical active-turn blocks already committed into state.messages. */
  pendingAIBlockOffset: number;
  /** Local active-turn blocks already committed into messages, including partial blocks. */
  pendingAIPartialCommittedBlocks: Block[];
  /**
   * Index of an assistant message that was committed inline before the daemon
   * sent streaming_stopped. Used to reconcile persisted abort/error blocks at
   * the correct history position instead of appending a second assistant turn.
   */
  pendingAICommittedIndex: number | null;
  /** Canonical block offset of pendingAICommittedIndex within the active turn. */
  pendingAICommittedBlockOffset: number | null;
  /** Index in pendingAIPartialCommittedBlocks immediately before that message. */
  pendingAICommittedLocalBlockIndex: number | null;
  /** Last daemon streamSeq observed per conversation, used to diagnose missed stream events. */
  lastStreamSeqByConv: Record<string, number | undefined>;
  /** Available tools reported by the daemon on connect. */
  toolRegistry: ToolDisplayInfo[];
  /** This route's daemon sent tools_available: its tool styles are known. */
  toolsAvailableReceived: boolean;
  /** Available providers and models reported by the daemon on connect. */
  providerRegistry: ProviderInfo[];
  /** Shift+Up/Down model ladder: its top-bar animation and the step on its way to the daemon. */
  modelLadder: ModelLadderState | null;
  /** External tool styles for bash sub-command matching (from daemon). */
  externalToolStyles: ExternalToolStyle[];
  /** Detailed view: tool result output and every turn's work are visible. Toggled with Ctrl+Shift+I. */
  showToolOutput: boolean;
  /** Every turn's work and every notification are visible (otherwise they fold). Ctrl+I; saved in config.tui.showTurnWork. */
  showTurnWork: boolean;
  /**
   * Folded, every turn's final response shows (Ctrl+O, the messages view);
   * otherwise only the chat with the owner: his messages, the replies to them
   * and what the agent sent him. Saved in config.tui.showAllMessages.
   */
  showAllMessages: boolean;
  /** Whether user-identifying auth/account labels should be censored in the UI. */
  hideSensitiveInfo: boolean;
  /** Whether output-token counts are shown in AI metadata. TUI-only /diagnostics. */
  showDiagnostics: boolean;
  /** Clock style of the finish time in AI metadata. TUI-only /clock. */
  clock: ClockFormat;
  /** Where his message bubbles sit. TUI-only /chat-bubbles. */
  chatBubbles: BubbleSide;
  /** Whether a tool-output fetch is currently in flight for the active conversation. */
  toolOutputsLoading: boolean;
  /** Daemon reqId of the newest in-flight tool-output fetch (null when unknown or idle). */
  toolOutputsRequestId: string | null;
  /** Older requests still valid for this transcript while a newer fetch runs or has settled. */
  supersededToolOutputRequests: Set<string>;
  /** Tool results awaiting an answer or already requested without a body. */
  requestedToolOutputIds: Set<string>;
  /** Older pages have no position, and a backfill can reveal another occurrence. */
  requestedLegacyOutputBlocks: WeakSet<ToolResultBlock>;
  /** Whether Ctrl+Shift+I should auto-expand once the in-flight tool-output fetch completes. */
  showToolOutputAfterLoad: boolean;
  /** Daemon reqId of the in-flight elided-block fetch (events/elided-blocks.ts), and what it asked for. */
  elidedBlocksRequestId: string | null;
  elidedBlocksRequestRanges: Array<{ entry: number; start: number; end: number }>;
  /** Elided blocks (`entry:block`) the daemon could not supply; they are not asked for again. */
  elidedBlocksUnavailable: Set<string>;
  /** Ctrl+I or Ctrl+Shift+I pressed while folded work was still elided: applied once it arrives. */
  unfoldAfterElidedLoad: "turn_work" | "tool_output" | null;
  /** What Ctrl+O switches showAllMessages to, once it is laid out. */
  allMessagesAfterLayout: boolean | null;
  /** Work about to show off-screen is being laid out in slices (prepareLayout): go on at the next tick. */
  preparingLayout: boolean;
  /** Blocks that arrived and go into the history once their layout is prepared; their request still counts as in flight. */
  preparingBlocks: Extract<import("./protocol").Event, { type: "display_blocks_loaded" }> | null;
  /** A search that may land in folded work, run once its elided blocks arrive. */
  searchAfterElidedLoad: { direction: SearchDirection; fromPrompt: boolean } | null;
  /** Cursor position in chat history (active when chatFocus === "history"). */
  historyCursor: HistoryCursor;
  /** Preferred history column for repeated j/k movement (Vim curswant). */
  historyCurswant: number | null;
  /** Visual mode anchor in chat history (row, col). Set when entering visual. */
  historyVisualAnchor: HistoryCursor;
  /** Cached rendered lines for history cursor navigation (ANSI included). */
  historyLines: string[];
  /** true for visual lines that are word-wrap continuations of the previous logical line. */
  historyWrapContinuation: boolean[];
  /** separator to reinsert before each continuation line when copying/yanking. */
  historyWrapJoiners: string[];
  /** Per-rendered-line source projection for vim yanks/copies. */
  historyCopyLines: Array<WrapCopyLine | null>;
  /** Per-message row ranges into historyLines (set by renderer). */
  historyMessageBounds: MessageBound[];
  /** Per-rendered-line semantic anchors into historyLines (set by renderer). */
  historyLineAnchors: RenderLineAnchor[];
  /** Undo/redo state for the prompt line. */
  undo: UndoState;
  /** Autocomplete popup state (command or path completion). */
  autocomplete: AutocompleteState | null;
  /** Scroll offset for the prompt input area (vim-style: only scrolls when cursor leaves viewport). */
  promptScrollOffset: number;
  /** Queue prompt overlay — non-null when the modal is showing. */
  queuePrompt: QueuePromptState | null;
  /** Durable read-only aside thread owned by the active conversation until closed. */
  btw: BtwPanelState | null;
  /** Chat-history search state for vim-style / and ? search. */
  search: SearchState | null;
  /** Messages queued for delivery at a specific timing. */
  queuedMessages: QueuedMessage[];
  /**
   * Messages the daemon refused in the chat view: each is a local entry in
   * the history where he sent it (sendecho.ts FailedSend), marked not
   * delivered, until his next send in that conversation (the text goes back
   * to the prompt to retry).
   */
  failedSends: FailedSend[];
  /** Optimistic unqueues awaiting an authoritative settled snapshot. */
  pendingQueueRemovalIds: Set<string>;
  /** Queued entries the daemon delivers at once (their turn sleeps in Chrono): shown as sent until their echo arrives. */
  deliveringQueueIds: Set<string>;
  /** Edit message modal — non-null when the modal is showing. */
  editMessagePrompt: EditMessageState | null;
  /** Images pasted from clipboard, waiting to be sent with the next message. */
  pendingImages: PromptImage[];
  /** The chat message his next message replies to (r in the history; chatreply.ts). */
  replyTarget: import("./chatreply").ReplyTarget | null;
  /** Active hold-to-talk placeholder rendered inline in the prompt, if any. */
  voicePrompt: VoicePromptState | null;
  /** Completed recordings still being transcribed inline in the prompt. */
  voicePromptJobs: VoicePromptState[];
  /** Unedited dictation in this exact prompt, including a recalled refusal. */
  voiceDraft?: { buffer: string; convId: string | null; spans: import("./voicedraft").DictationSpan[] };
  nativeAudio: boolean;
  voiceTranscript?: (id: string) => string | undefined;
  /** Submitted voice transcription placeholder rendered as a local user message. */
  voiceMessage: VoiceChatMessageState | null;
  /** The /instructions picker and editor, drawn over everything while open. */
  instructionsModal: InstructionsModalState | null;
  /** Every instruction scope's text as the TUI has it, and saves on their way. */
  instructionsStore: InstructionsStore;
  /** Current mouse cursor shape — used to avoid redundant cursor shape OSC writes. */
  mouseCursor: "pointer" | "text" | "hand";
  /** Last reported pointer cell, so the shape can follow content that moves under a still mouse. */
  mousePosition?: { col: number; row: number } | null;
  /** Whether the last mouse report held Shift; the cursor shape follows it. */
  mouseShift?: boolean;
  /**
   * The pointer cell and Shift as the task panel's hover sees them: from mouse
   * reports, and from st's modifier reports, which change nothing else.
   */
  taskPanelPointer?: { col: number; row: number; shift: boolean } | null;
  /** The subagent whose task panel rows the last frame drew highlighted under the pointer. */
  taskPanelHover?: string | null;
  /** Open only on release at the original link, never when dragging to select. */
  mouseLinkPress?: { row: number; col: number; target: string } | null;
  /** Left press on an inline image; a release on the same cell opens the viewer. */
  mouseImagePress?: { row: number; col: number; image: InlineImageTarget } | null;
  /** Full-size image viewer opened from history (Enter or click on a thumbnail). */
  imageModal: ImageModalState | null;
  /** Accounts screen (/accounts, `g a`), live while open. */
  accountsScreen: AccountsScreenState | null;
  /** The resources block's breakdown card, live while open. */
  resourcesPanel: ResourcesPanelState | null;
  /** The connected daemon's last breakdown, which the card opens with. */
  resourcesBreakdownCache: ResourcesBreakdownCache;
  /** An `accounts` request whose answer opens the screen (or explains why it cannot). */
  accountsOpenRequest: AccountsOpenRequest | null;
  /** Last `accounts` snapshot seen, shown at once when the screen opens. */
  accountsSnapshotCache: AccountsSnapshot | null;
  /** An unanswered `accounts` ask sent ahead of opening the screen. */
  accountsPrefetchReqId: string | null;
  /** Claude account each conversation last ran on, as the snapshots said (null: none yet); highlights it before the daemon answers. */
  claudeConversationAccounts: Map<string, string | null>;
  /**
   * The Tasks panel expanded by a click to list every entry, with its
   * scroll offset in panel rows. Session-only and tied to one conversation:
   * the panel collapses when another conversation is shown.
   */
  taskPanelExpansion: { convId: string; scroll: number } | null;
  /** Scratchpad contents held, by the hash conversation summaries name them with (scratchpadstore.ts). */
  scratchpads: ScratchpadStore;
  /** The Subscriptions card expanded by a click, like taskPanelExpansion; at most one card is expanded. */
  subscriptionsExpansion: { convId: string; scroll: number } | null;
  /** The Scratchpad card expanded by a click, like taskPanelExpansion; at most one card is expanded. */
  scratchpadExpansion: { convId: string; scroll: number } | null;
  /** Cards each conversation keeps folded to their header (sidecards.ts); saved with the route's view. */
  foldedCards: Map<string, Set<SideCard>>;
}

/** The open conversation's sidebar summary (conversationById: no scan). */
export function focusedConversation(state: { convId: string | null; sidebar?: { conversations: ConversationSummary[] } }): ConversationSummary | undefined {
  return conversationById(state.sidebar, state.convId);
}

/**
 * The open conversation can show as a chat: the daemon splits its turns into
 * replies and quiet work (top-level conversations, not subagents or apps).
 */
export function offersChatView(state: { convId: string | null; sidebar?: { conversations: ConversationSummary[] } }): boolean {
  return focusedConversation(state)?.ownerChat === true;
}

/** The chat view is showing: folded history without the quiet work. */
export function chatViewActive(state: RenderState): boolean {
  return !state.showTurnWork && !state.showToolOutput && !state.showAllMessages && offersChatView(state);
}

/**
 * Chat shows streaming dots and unread counts in the sidebar.
 * The new-chat screen has no conversation yet: it follows the chat the
 * new one opens as, which it is when the daemon gives chats
 * (sidebar/optimisticconversations.ts).
 */
export function sidebarChatView(state: RenderState): boolean {
  if (state.convId !== null) return chatViewActive(state);
  return !state.showTurnWork && !state.showToolOutput && !state.showAllMessages
    && state.sidebar.conversations.some(conv => conv.ownerChat === true);
}

/** The daemon's streaming bit also covers handoffs between ordinary turns. */
export function isStreaming(state: RenderState): boolean {
  return state.pendingAI !== null || focusedConversation(state)?.streaming === true;
}

/** Stop also applies to active goals suspended in a durable Chrono sleep. */
export function canInterrupt(state: RenderState): boolean {
  return isStreaming(state) || state.goal?.status === "active";
}

/** Clear pending AI state — always use this instead of setting pendingAI = null directly. */
export function clearPendingAI(state: RenderState): void {
  state.pendingAI = null;
  state.contextCompactionStartedAt = null;
  state.connectionWaitStartedAt = null;
  state.connectionWaitLabel = null;
  state.pendingAIHydratedFromSnapshot = false;
  state.pendingAICommittedIndex = null;
  state.pendingAICommittedBlockOffset = null;
  state.pendingAICommittedLocalBlockIndex = null;
  state.pendingAIBlockOffset = 0;
  state.pendingAIPartialCommittedBlocks = [];
  state.suppressPendingAIMetadataStartedAt = null;
}

/** Whether the active conversation is still waiting for its first canonical load. */
/** Every earlier open is unwanted: the user started a draft or a folder document. */
export function noConversationOpen(): { reqId: null; convId: null } {
  return { reqId: null, convId: null };
}

/** Record the load_conversation request the user currently wants applied. */
export function noteConversationOpenRequest(state: RenderState, convId: string, reqId: string): void {
  state.conversationOpenRequest = { reqId, convId };
  state.keptUnreadConvId = null;
  state.pendingReads.set(convId, reqId);
  // The daemon clears unread when this open lands. Over /ssh that is a round
  // trip away: drop the sidebar's unread mark now.
  clearUnreadLocally(state, convId);
}

/** How long a local stop hides a summary that still says streaming, if the daemon never confirms it. */
export const LOCAL_STOP_HOLD_MS = 15_000;

/** Show `convId` as stopped now; the daemon's own stop arrives a round trip later. */
export function markStoppedLocally(state: RenderState, convId: string, startedAt: number | null, now = Date.now()): void {
  state.locallyStopped.set(convId, { startedAt, at: now });
  reapplyLocalStops(state, now);
}

/** A summary as this TUI shows it: still streaming only if no local stop is holding it. */
export function withLocalStop(state: RenderState, summary: ConversationSummary, now = Date.now()): ConversationSummary {
  const stop = state.locallyStopped.get(summary.id);
  if (!stop) return summary;
  if (!summary.streaming || now - stop.at >= LOCAL_STOP_HOLD_MS) {
    state.locallyStopped.delete(summary.id);
    return summary;
  }
  return { ...summary, streaming: false };
}

/** Re-apply local stops to the sidebar's summaries (after a list replaced them). */
export function reapplyLocalStops(state: RenderState, now = Date.now()): void {
  if (state.locallyStopped.size === 0) return;
  const conversations = state.sidebar.conversations;
  for (const convId of [...state.locallyStopped.keys()]) {
    const index = conversations.findIndex(conversation => conversation.id === convId);
    if (index === -1) continue;
    const shown = withLocalStop(state, conversations[index], now);
    if (shown !== conversations[index]) replaceConversationAt(state.sidebar, index, shown);
  }
}

/** The daemon stopped `convId`'s turn, or started a different one: local stops no longer apply. */
export function releaseLocalStop(state: RenderState, convId: string, startedAt?: number): void {
  const stop = state.locallyStopped.get(convId);
  if (!stop) return;
  if (startedAt === undefined || stop.startedAt === null || startedAt !== stop.startedAt) state.locallyStopped.delete(convId);
}

/** Whether `convId` is the open this TUI last asked the daemon for, which clears its unread. */
export function isOpenRequested(state: RenderState, convId: string): boolean {
  return state.conversationOpenRequest?.convId === convId;
}

/** Only a real daemon answer settles a read. A cached paint uses the same request id. */
export function settleConversationRead(state: RenderState, convId: string, reqId: string): void {
  if (state.pendingReads.get(convId) === reqId) state.pendingReads.delete(convId);
}

/** An update sent before the daemon processed an open can still carry its old badge. */
export function hidesUnread(state: RenderState, convId: string): boolean {
  return (isOpenRequested(state, convId) || state.pendingReads.has(convId)) && state.keptUnreadConvId !== convId;
}

/** Apply the same read overlay after a sidebar snapshot or structural patch. */
export function reapplyLocalReads(state: RenderState): void {
  for (const id of state.pendingReads.keys()) {
    if (hidesUnread(state, id)) clearUnreadLocally(state, id);
  }
  const open = state.conversationOpenRequest?.convId;
  if (open && !state.pendingReads.has(open) && hidesUnread(state, open)) clearUnreadLocally(state, open);
}

/** The user marked `convId` unread or read (`M`): an open conversation keeps an unread mark from then on. */
export function noteUnreadMarked(state: RenderState, convId: string, unread: boolean): void {
  state.pendingReads.delete(convId);
  if (unread) state.keptUnreadConvId = convId;
  else if (state.keptUnreadConvId === convId) state.keptUnreadConvId = null;
}

/** Show `convId` as read without waiting for the daemon's summary. */
export function clearUnreadLocally(state: RenderState, convId: string): void {
  const conversations = state.sidebar.conversations;
  const index = conversations.findIndex(conversation => conversation.id === convId);
  if (index !== -1 && conversations[index].unread) replaceConversationAt(state.sidebar, index, { ...conversations[index], unread: false });
}

/** Whether the open conversation is a cached copy not yet known to be current (cachedopen.ts). */
export function isProvisionalStale(state: RenderState): boolean {
  const provisional = state.provisionalOpen;
  return provisional !== null && provisional.convId === state.convId && !provisional.current;
}

export function isActiveConversationLoading(state: RenderState): boolean {
  return state.conversationLoading != null && state.conversationLoading.convId === state.convId;
}

/** Clear the live streaming tail used for user-invoked notices. */
export function clearStreamingTailMessages(state: RenderState): void {
  state.streamingTailMessages = [];
}

/** Fresh navigation supersedes jumps waiting for an older page or folded work. */
export function cancelPendingHistoryNavigation(state: RenderState): void {
  state.pendingHistoryNavigation = null;
  state.searchAfterElidedLoad = null;
}

export function resetHistoryPagination(state: RenderState): void {
  state.loadedHistoryRev = undefined;
  state.historyStartIndex = 0;
  state.historyStartBlockIndex = 0;
  state.historyStartUserIndex = 0;
  state.historyTotalEntries = 0;
  state.historyHasOlder = false;
  state.historyTrimmedAboveView = null;
  state.historyLoadingOlder = false;
  state.pendingHistoryNavigation = null;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  state.historyFillAwaitsLayout = false;
  state.deferredHistoryRender = null;
}

/** Fully reset historical tool-output state (used when clearing/switching chats). */
export function resetToolOutputState(state: RenderState): void {
  // Ctrl+Shift+I is per view; Ctrl+I (showTurnWork) is a saved preference and stays.
  state.showToolOutput = false;
  clearToolOutputRequests(state);
  state.unfoldAfterElidedLoad = null;
  state.allMessagesAfterLayout = null;
  state.searchAfterElidedLoad = null;
}

/**
 * Forget fetch bookkeeping when a transcript is reloaded. An in-flight reply may
 * never arrive (reconnects), and loaded bodies are carried over separately.
 */
export function clearToolOutputRequests(state: RenderState): void {
  // A refresh invalidates the old request, but the reader still wants the rows expanded.
  if (state.showToolOutputAfterLoad) state.unfoldAfterElidedLoad = "tool_output";
  state.toolOutputsLoading = false;
  state.toolOutputsRequestId = null;
  state.supersededToolOutputRequests.clear();
  state.requestedToolOutputIds.clear();
  state.requestedLegacyOutputBlocks = new WeakSet();
  state.showToolOutputAfterLoad = false;
  clearElidedBlockRequests(state);
}

/** Elided references name positions in a particular snapshot of history. */
export function clearElidedBlockRequests(state: RenderState): void {
  state.elidedBlocksRequestId = null;
  state.elidedBlocksRequestRanges = [];
  state.elidedBlocksUnavailable.clear();
  state.preparingLayout = false;
  state.preparingBlocks = null;
}

/** Semantic system-notice colors accepted by TUI call sites and daemon events. */
export type SystemNoticeColorName = "muted" | "warning" | "error" | "success";

/**
 * Normalize a system-notice color into a concrete ANSI style.
 *
 * Accepts either a semantic color name (e.g. "warning") or an already-resolved
 * theme escape sequence (e.g. theme.warning). Unknown strings are passed
 * through unchanged so custom ANSI styles still work.
 */
export function resolveSystemMessageColor(color?: SystemNoticeColorName | string): string | undefined {
  if (color === "error") return theme.error;
  if (color === "warning") return theme.warning;
  if (color === "muted") return theme.muted;
  if (color === "success") return theme.success;
  return color;
}

/**
 * Add a user-invoked system notice to the UI.
 *
 * While an assistant response is actively streaming, these notices are kept in
 * the live tail so command feedback stays visible at the bottom. Daemon-
 * originated stream notices should bypass this helper and be inserted inline.
 *
 * The color may be either a semantic notice color name ("warning", "error",
 * "muted", "success") or an already-resolved ANSI style string.
 */
/** A client-only notice, not one of the daemon's display entries. */
export function isLocalOnlyMessage(message: Message): boolean {
  return message.role === "system" && message.localOnly === true;
}

export function pushSystemMessage(state: RenderState, text: string, color?: SystemNoticeColorName | string): void {
  const msg: SystemMessage = { role: "system", text, color: resolveSystemMessageColor(color), metadata: null, localOnly: true };
  if (isStreaming(state)) {
    state.streamingTailMessages.push(msg);
  } else {
    state.messages.push(msg);
  }
}

export function resetDraftConversationState(state: RenderState, folderId = state.sidebar.currentFolderId): void {
  state.convId = null;
  state.conversationLoading = null;
  state.conversationOpenRequest = noConversationOpen();
  // Starting a draft chooses its destination. Navigating the sidebar afterward
  // is only browsing and must not silently move the eventual conversation.
  state.draftFolderId = folderId;
  state.messages = [];
  clearPendingAI(state);
  clearStreamingTailMessages(state);
  state.contextTokens = 0;
  state.goal = null;
  state.btw = null;
  state.voicePrompt = null;
  state.voicePromptJobs = [];
  state.voiceMessage = null;
  resetToolOutputState(state);
  resetNewConversationDefaults(state);
  state.pendingSystemInstructions = null;
  state.pendingGenerateTitleOnCreate = false;
  state.pendingQueuedDraftConvId = null;
  state.scrollOffset = 0;
  resetHistoryPagination(state);
}

export function getProviderInfo(state: RenderState, provider = state.provider): ProviderInfo | null {
  return state.providerRegistry.find((candidate) => candidate.id === provider) ?? null;
}

export function getModelInfo(state: RenderState, provider = state.provider, model = state.model): ModelInfo | null {
  return getProviderInfo(state, provider)?.models.find((candidate) => candidate.id === model) ?? null;
}

export function modelSupportsImages(state: RenderState, provider = state.provider, model = state.model): boolean {
  return supportsImageInputsForModel(getModelInfo(state, provider, model));
}

/** Reset to the connected daemon's defaults, or a temporary bootstrap fallback. */
export function resetNewConversationDefaults(state: RenderState): void {
  const defaults = state.conversationDefaults?.defaults ?? productConversationDefaults();
  state.provider = defaults.provider;
  // Treat the configured default as the selected blank-chat provider so later
  // provider-registry refreshes don't substitute the focused/sole auth provider.
  state.hasChosenProvider = state.conversationDefaults !== null;
  state.model = defaults.model;
  state.effort = defaults.effort;
  state.fastMode = defaults.fastMode;
}

/** Never send the display-only startup fallback as an override of daemon defaults. */
export function newConversationSelection(state: RenderState): Partial<ConversationDefaults> {
  if (!state.conversationDefaults && !state.hasChosenProvider) return {};
  return { provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode };
}

// ── Focus transition helpers ──────────────────────────────────────
// Centralise the mode+focus combos that are repeated across call sites.

function commitFocusedPromptInsert(state: RenderState): void {
  if (state.panelFocus === "chat" && state.chatFocus === "prompt" && state.vim.mode === "insert") {
    commitInsertSession(state.undo, state.inputBuffer);
  }
}

/** Focus the prompt in insert mode. */
export function focusPrompt(state: RenderState): void {
  state.searchAfterElidedLoad = null;
  const alreadyEditingPrompt = state.panelFocus === "chat"
    && state.chatFocus === "prompt"
    && state.vim.mode === "insert";
  state.panelFocus = "chat";
  state.chatFocus = "prompt";
  if (state.vim.mode !== "insert") state.vim.mode = "insert";
  if (!alreadyEditingPrompt) {
    markInsertEntry(state.undo, state.inputBuffer, state.cursorPos);
  }
}

/** Focus chat history in normal mode. */
export function focusHistory(state: RenderState): void {
  commitFocusedPromptInsert(state);
  state.panelFocus = "chat";
  state.chatFocus = "history";
  state.vim.mode = "normal";
}

/** Focus the conversation-owned BTW card using the ordinary history Vim context. */
export function focusBtw(state: RenderState): void {
  state.searchAfterElidedLoad = null;
  if (!state.btw) {
    focusHistory(state);
    return;
  }
  commitFocusedPromptInsert(state);
  state.panelFocus = "chat";
  state.chatFocus = "btw";
  state.vim.mode = "normal";
}

/** Focus the sidebar in normal mode. */
export function focusSidebar(state: RenderState): void {
  state.searchAfterElidedLoad = null;
  commitFocusedPromptInsert(state);
  state.panelFocus = "sidebar";
  state.vim.mode = "normal";
}

export function createInitialState(): RenderState {
  const defaults = productConversationDefaults();
  const provider = defaults.provider;
  const hideSensitiveInfo = loadHideSensitiveInfoPreference();

  const s: RenderState = {
    messages: [],
    historyStartIndex: 0,
    historyStartBlockIndex: 0,
    historyStartUserIndex: 0,
    historyTotalEntries: 0,
    historyHasOlder: false,
    historyTrimmedAboveView: null,
    historyLoadingOlder: false,
    historyFillAwaitsLayout: false,
    pendingHistoryNavigation: null,
    historyLoadingStartedAt: null,
    historyLoadingRequestId: null,
    pendingAI: null,
    contextCompactionStartedAt: null,
    connectionWaitStartedAt: null,
    daemonLinkDown: false,
    connectionWaitLabel: null,
    daemonOfflineSince: null,
    pendingAIHydratedFromSnapshot: false,
    suppressPendingAIMetadataStartedAt: null,
    provider,
    hasChosenProvider: false,
    conversationDefaults: null,
    model: defaults.model,
    effort: defaults.effort,
    fastMode: defaults.fastMode,
    goal: null,
    convId: null,
    conversationLoading: null,
    provisionalOpen: null,
    conversationOpenRequest: null,
    keptUnreadConvId: null,
    pendingReads: new Map(),
    locallyStopped: new Map(),
    pendingLocalInterrupt: null,
    sshRemote: null,
    macroEnvironment: null,
    macroStore: createUserMacroStore(),
    lastDeletedMacro: null,
    promptEditedAt: 0,
    sshConnecting: null,
    draftFolderId: null,
    inputBuffer: "",
    cursorPos: 0,
    promptCurswant: null,
    cols: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
    scrollOffset: 0,
    conversationScroll: createConversationScrollState(),
    chatNewBelow: null,
    authByProvider: {
      openai: false,
      deepseek: false,
      opencode: false,
      openrouter: false,
      anthropic: false,
      gemini: false,
    },
    authInfoByProvider: {
      openai: createEmptyProviderAuthInfo(),
      deepseek: createEmptyProviderAuthInfo(),
      opencode: createEmptyProviderAuthInfo(),
      openrouter: createEmptyProviderAuthInfo(),
      anthropic: createEmptyProviderAuthInfo(),
      gemini: createEmptyProviderAuthInfo(),
    },
    usageByProvider: {
      openai: null,
      deepseek: null,
      opencode: null,
      openrouter: null,
      anthropic: null,
      gemini: null,
    },
    machineResources: null,
    machineResourcesShape: DEFAULT_RESOURCES_SHAPE,
    machineResourcesSeen: false,
    providerProxies: null,
    tokenStats: null,
    pendingTokenStatsView: null,
    contextTokens: 0,
    panelFocus: "chat",
    chatFocus: "prompt",
    sidebar: createSidebarState(loadSidebarFolderViewPreference()),
    sidebarOpenChosen: false,
    vim: createVimState(),
    layout: { totalLines: 0, messageAreaHeight: 0, historyWidth: 0, chatWidth: 0, taskPanelRect: null, taskPanelMaxScroll: 0, taskPanelToggleable: false, taskPanelLinks: [], subscriptionsRect: null, subscriptionsMaxScroll: 0, subscriptionsToggleable: false, scratchpadRect: null, scratchpadMaxScroll: 0, scratchpadToggleable: false, scratchpadDrawn: false, usageBlockRect: null, resourcesBlockRect: null, historyViewportRows: [], chatCol: 1, sepAbove: 0, firstInputRow: 0, sepBelow: 0 },
    deferredHistoryRender: null,
    pendingSend: { active: false, text: "" },
    unconfirmedSends: [],
    pendingAuthQueue: [],
    keptDrafts: new Map(),
    routeDrafts: new Map(),
    routeNotices: [],
    pendingSystemInstructions: null,
    pendingGenerateTitleOnCreate: false,
    pendingQueuedDraftConvId: null,
    streamingTailMessages: [],
    pendingAIBlockOffset: 0,
    pendingAIPartialCommittedBlocks: [],
    pendingAICommittedIndex: null,
    pendingAICommittedBlockOffset: null,
    pendingAICommittedLocalBlockIndex: null,
    lastStreamSeqByConv: {},
    toolRegistry: [],
    toolsAvailableReceived: false,
    providerRegistry: [],
    modelLadder: null,
	    externalToolStyles: [],
	    showToolOutput: false,
	    showTurnWork: loadTurnWorkPreference(),
	    showAllMessages: loadAllMessagesPreference(),
	    hideSensitiveInfo,
	    showDiagnostics: loadDiagnosticsPreference(),
	    clock: loadClockPreference(),
	    chatBubbles: loadBubbleSidePreference(),
    toolOutputsLoading: false,
    toolOutputsRequestId: null,
    supersededToolOutputRequests: new Set(),
    requestedToolOutputIds: new Set(),
    requestedLegacyOutputBlocks: new WeakSet(),
    showToolOutputAfterLoad: false,
    elidedBlocksRequestId: null,
    elidedBlocksRequestRanges: [],
    elidedBlocksUnavailable: new Set(),
    unfoldAfterElidedLoad: null,
    allMessagesAfterLayout: null,
    preparingLayout: false,
    preparingBlocks: null,
    searchAfterElidedLoad: null,
    historyCursor: createHistoryCursor(),
    historyCurswant: null,
    historyVisualAnchor: createHistoryCursor(),
    historyLines: [],
    historyWrapContinuation: [],
    historyWrapJoiners: [],
    historyCopyLines: [],
    historyMessageBounds: [],
    historyLineAnchors: [],
    imageModal: null,
    accountsScreen: null,
    resourcesPanel: null,
    resourcesBreakdownCache: createResourcesBreakdownCache(),
    accountsOpenRequest: null,
    accountsSnapshotCache: null,
    accountsPrefetchReqId: null,
    claudeConversationAccounts: new Map(),
    taskPanelExpansion: null,
    scratchpads: new ScratchpadStore(),
    subscriptionsExpansion: null,
    scratchpadExpansion: null,
    foldedCards: new Map(),
    undo: createUndoState(),
    autocomplete: null,
    promptScrollOffset: 0,
    queuePrompt: null,
    btw: null,
    search: null,
    queuedMessages: [],
    failedSends: [],
    pendingQueueRemovalIds: new Set(),
    deliveringQueueIds: new Set(),
    editMessagePrompt: null,
    pendingImages: [],
    replyTarget: null,
    voicePrompt: null,
    voicePromptJobs: [],
    nativeAudio: readConfig().tui?.nativeAudio ?? true,
    voiceMessage: null,
    instructionsModal: null,
    instructionsStore: createInstructionsStore(),
    mouseCursor: "pointer",
  };
  // App starts in insert mode — mark entry so first Esc commits the session
  markInsertEntry(s.undo, s.inputBuffer, s.cursorPos);
  return s;
}
