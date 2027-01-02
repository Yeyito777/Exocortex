/**
 * Exocortex TUI — terminal client for exocortexd.
 *
 * Connects to the daemon via Unix socket, displays a conversational UI,
 * and forwards user input. All AI, auth, and streaming logic lives in
 * the daemon — this is purely a presentation layer.
 *
 * Usage: bun run src/main.ts [--ssh <alias>]
 */

import { join } from "node:path";
import { supportsNativeAudio } from "@exocortex/shared/messages";
import { runtimeDir } from "@exocortex/shared/paths";
import { ScratchpadStore } from "./scratchpadstore";
import { randomUUID } from "node:crypto";
import { queryLocalUpdateStatus, UpdateStatusMonitor } from "./update-status";
import { setWireTrace, DaemonClient } from "./client";
import { parseInput, type InputEvent, type KeyEvent, type ModifierEvent, type MouseEvent } from "./input";
import { PresenceTracker, daemonTakesPresence } from "./presence";
import { beginImagePaste, imagesReady, submitAfterPaste, type ImagePasteSink } from "./imagepaste";
import { TerminalClipboardClient, TerminalControlBuffer } from "./terminalclipboard";
import { CELL_SIZE_QUERY, TerminalGraphicsDetector, parseCellSizeResponse } from "./terminalgraphics";
import { imagePreviewDiskFor } from "./imagecache";
import { configureInlineImages, inlineImageCellSize, setInlineImageCellSize, setInlineImageMode, setInlineVideoSupport, withoutInlineImages } from "./inlineimages";
import { activeVideo, configureVideoPlayer, handleVideoEvent, handleVideoTerminalReply, resetVideoPlayer, stopVideo } from "./videoplayer";
import { LocalVideo } from "./localvideo";
import { createPreviewFetcher } from "./imagefetch";
import { setVideoPrefetcher } from "./videoview";
import { handleVideoHistoryKey, handleVideoModalKey } from "./videoview";
import { isAnyHistoryFocused } from "./historysurface";
import { renderLocalPreview } from "./localpreview";
import { disposeHistoryImages, handleHistoryImageResponse, invalidateHistoryImagePlacements } from "./historyimages";
import { configureMathImages, disposeMathImages, mathImagesActive } from "./mathimages";
import { handleImageModalKey } from "./imagemodal";
import { accountsReconnected, closeAccountsScreen, handleAccountsScreenKey, prefetchAccounts, requestAccountsScreen } from "./accountsscreen";
import { closeResourcesPanel, handleResourcesPanelKey, handleResourcesPanelMouse, prefetchResourcesBreakdown, resourcesBreakdownRouteSwitched, resourcesPanelReconnected, toggleResourcesPanel } from "./resourcespanel";
import {
  handleInstructionsModalKey,
  instructionsConnectionLost,
  instructionsReconnected,
  instructionsRouteSwitched,
  openFolderInstructionsEditor,
  openInstructionsPicker,
  openInstructionsScope,
  openToolInstructions,
  prefetchCurrentInstructions,
} from "./instructions/controller";
import { continuesPromptEdit, handleFocusedKey, toggleSidebar, type KeyResult } from "./focus";
import { resolveAction } from "./keybinds";
import { modelLadderFrameDelay, pressModelLadder } from "./modelladder";
import { handleModifierEvent, handleMouseEvent, isInsideResourcesBlock, refreshMouseCursor, trackMouseCursor } from "./mouse";
import { queueContentHash } from "@exocortex/shared/history-delta";
import { clearPrompt, replacePrompt } from "./promptstate";
import { PromptDraftStore } from "./promptdrafts";
import { RouteDraftStore, unconfirmedNotice } from "./routedrafts";
import { MACRO_COMMAND, MACRO_ERROR_DELAY_MS, tryCommand } from "./commands";
import { isMacroCommandText } from "./usermacros/parse";
import { runUserMacroCommand, saveMacroFromEditor, userMacrosConnectionLost } from "./usermacros/controller";
import { expandMacros, macroEnvironmentForState } from "./macros";
import { applyInlineCommands, previewInlineCommands, type InlineCommandApplication } from "./inlineeffort";
import { resolveSubmittedPrompt } from "./slashsearch";
import { advanceDeferredHistoryRender, hasDeferredHistoryRenderWork, invalidateHistoryRenderCache } from "./historylayout";
import { render, workingFadeActive } from "./render";
import { getViewStart, preserveViewportAcrossResize } from "./chatscroll";
import { holdFrames, invalidateFrame, releaseFrames, scrollRegionsEnabled } from "./frame";
import {
  SMOOTH_SCROLL_FRAME_MS, SMOOTH_SCROLL_OFF, SMOOTH_SCROLL_ON, SMOOTH_SCROLL_QUERY,
  SmoothScroller, parseSmoothScrollReport, setSmoothScroller, smoothScrollerFor,
  IMAGE_CLIP_QUERY, parseImageClipReport,
} from "./smoothscroll";
import { enter_alt, leave_alt, hide_cursor, show_cursor, enable_bracketed_paste, disable_bracketed_paste, query_clipboard_paste_events, enable_clipboard_paste_events, disable_clipboard_paste_events, enable_kitty_kbd, disable_kitty_kbd, enable_mouse, disable_mouse, enable_focus_events, disable_focus_events, set_cursor_color, reset_cursor_color } from "./terminal";
import { cancelPendingHistoryNavigation, chatViewActive, createInitialState, isStreaming, canInterrupt, clearPendingAI, clearStreamingTailMessages, markStoppedLocally, isActiveConversationLoading, isProvisionalStale, modelSupportsImages, newConversationSelection, noConversationOpen, noteConversationOpenRequest, settleConversationRead, pushSystemMessage, resetDraftConversationState, resetHistoryPagination, resetNewConversationDefaults, resetToolOutputState } from "./state";
import { invalidateCommittedHistoryCache, workingRowVisible } from "./conversation";
import { createMessageMetadata, createPendingAI, type ImageAttachment, type MessageQuote, type UserMessage } from "./messages";
import { takeReplyTarget } from "./chatreply";
import { bindWaitingDraft, keepRefusedDraft, showLoginRequired, takePendingAuthSend, takeSignedInBackgroundDraft, waitForSignIn } from "./pendingauth";
import { handleEvent } from "./events";
import { wantedDrawings } from "./attacheddrawings";
import { queueIdFromRequestId, unqueueRequestId } from "./request-ids";
import { ignoreStoppedStream, showStoppedLocally } from "./localstop";
import { acceptChatPreview, currentChatPreview } from "./chatpreview";
import { beginConversationLoad, beginOptimisticConversation, discardSupersededConversationLoad } from "./events/conversations";
import { beginProvisionalOpen, cachedOpenEvents, liveCatchup, noteProvisionalPlacement, reconcileProvisionalOpen } from "./cachedopen";
import type { CachedView } from "./viewcache";
import { CONV_SCOPED } from "./events/stream-sequence";
import {
  clearAllQueuedMessagesForConversation,
  isNewConversationQueuedMessage,
  queueDraft,
  queueTimingOptions,
  confirmQueueMessage,
  cancelQueuePrompt,
  enqueueQueuedCommand,
  enqueueGlobalIdleMessage,
  noteImmediateQueuedDeliveries,
  openQueuePrompt,
  removeQueuedMessageByReference,
} from "./queue";
import { flushOfflineSends, holdOfflineSend, noteOwnerSend, noteResentDirectSends, restoreRefusedPrompt, keepUnconfirmedSends, reviewedLastUser, trackDirectSend } from "./sendecho";
import {
  applyOptimisticEditMessageUnwind,
  cancelEditMessage,
  classifyPendingEditMessageUnwindEvent,
  confirmEditMessage,
  type PendingEditMessageUnwind,
} from "./editmessage";
import { generateTitle, PENDING_TITLE } from "./titlegen";
import { theme } from "./theme";
import { RemoteFileLinkController } from "./remote-file-links";
import { msUntilNextElapsedSecond, msUntilStreamFrame } from "./time";
import { activeDurableSleepMetadataStartedAt, focusedInlineSleepStartedAt, inlineSleepMetadataEndedAt } from "./durable-sleep-metadata";
import { msUntilLiveChronoChange } from "./chronocalls";
import type { DaemonShutdownMode, Event, MachineResources, QueueTiming } from "./protocol";
import { createVoiceInputController, type SubmittedVoiceTranscription, type VoiceInputController } from "./voiceinput";
import { keepVoiceDraft, restoreVoiceDraft } from "./voicedraft";
import { prepareVoiceRecorder } from "./voice";
import { editItemLooksLikePendingVoiceSubmission, pendingVoicePreviewTextsMatch, pendingVoiceSubmissionsMatch, removePendingVoiceEchoes } from "./pendingvoice";
import { startReplayConversation } from "./replay";
import { startManualCompaction } from "./compact";
import { runStreamFinishedPing, shouldPingForConversationUpdate } from "./ping";
import { noteChatMessageBelow } from "./chatnewbelow";
import { stripStartupLaunchEcho } from "./startupinput";
import { focusedConversationTasks, msUntilTaskPanelEntryUpdate, taskPanelHoverChanged } from "./activitypanel";
import {
  beginOlderHistoryLoad,
  copyBackfillTurns,
  INITIAL_BUFFER_ADDITIONAL_TURNS,
  olderHistoryPageTurns,
  openingBackfillTurns,
  needsOpeningBackfill,
  openingFolded,
  openingHistoryTurns,
  openingViewport,
  olderHistoryDue,
  olderHistoryDueAfterLayout,
} from "./historypagination";
import { requestToolOutputs, requestVisibleToolOutputs } from "./events/tool-outputs";
import { prefetchBottomScreen, requestElidedBlocksIfNeeded, requestVisibleFoldedCalls } from "./events/elided-blocks";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";
import { log, TUI_LOG_PATH } from "./log";
import { installFatalErrorHandlers } from "./fatal";
import { ConversationPrewarmer } from "./prewarm";
import { FirstTextUX } from "./first-text";
import type { SidebarViewHint } from "@exocortex/shared/sidebar-first-page";
import { applyMachineResources, machineResourcesDisconnected, machineResourcesRouteSwitched, ResourcesShapes } from "./machine-resources";
import { applyTuiStartingState, availableStartingConversationId, applyRouteViewState, captureRouteViewState, captureTuiStartingState, daemonRouteKey, loadTuiStartingState, RouteViewStates, saveTuiStartingState } from "./startingstate";
import { closeBtwSession, keepRefusedBtw, startBtwSession } from "./btw/controller";
import { conversationById, createSidebarState } from "./sidebar/state";
import { DONE_FOLDER_NAME } from "./sidebar/doneaction";
import { addOptimisticConversation, focusConversationById, rememberEnteredConversation, sidebarConversationsOnScreen } from "./sidebar";
import { newConversationFolderId } from "./sidebar/tree";
import { formatConnectionLostNotice } from "./events/notices";
import { RemotePathCompletionController } from "./remote-path-completion";
import {
  completeInitialConversationBackfill,
  conversationScrollRestoreMissingTurns,
  forgetConversationScroll,
  isConversationScrollRestoreWaitingForInitialBackfill,
  leaveConversationView,
  prepareConversationOpen,
} from "./conversationscroll";
import { writeFileSync } from "node:fs";
import { STALL_PROFILE, stallMark, stallSpan } from "./stallprofile";
import { switchFrame, switchReply, type SwitchPaint } from "./switchpaint";
/** History payloads the stall profiler marks on arrival (first content, whole window). */
const HISTORY_PROFILE_EVENTS = new Set(["conversation_loaded", "conversation_history_loaded", "history_updated", "display_blocks_loaded", "tool_outputs_loaded"]);
import { takeEarlySshProcess } from "./early-ssh";
import { closeSshMaster, spawnReusingSshProxy, sshProbeFallback } from "./ssh-mux";
import { applyTuiLaunchOptions, parseTuiLaunchArgs, TUI_USAGE, type TuiLaunchOptions } from "./launchargs";
import { reconnectDelayMs, SSH_BRISK_ATTEMPTS } from "./reconnect-delay";
import { msUntilLocalMidnight } from "./metadata";

// ── State ───────────────────────────────────────────────────────────

let launchOptions: TuiLaunchOptions;
try {
  launchOptions = parseTuiLaunchArgs(process.argv.slice(2));
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n\n${TUI_USAGE}`);
  process.exit(2);
}
if (launchOptions.showHelp) {
  console.log(TUI_USAGE);
  process.exit(0);
}

const savedStartingState = loadTuiStartingState();
const state = createInitialState();
// Scratchpad contents from the last run: the card paints with the first summaries.
state.scratchpads = new ScratchpadStore(join(runtimeDir(), "scratchpad-cache.json"));
// The view is kept per daemon route so `--ssh`/`/ssh` reopens its own
// conversation, sidebar cursor and tree.
const routeViews = new RouteViewStates(savedStartingState);
// Unsent messages are scoped like conversation ids. Keep the actual bubbles
// in this TUI only, out of the saved route views.
const routeSends = new Map<string, Pick<typeof state, "pendingAuthQueue" | "failedSends" | "keptDrafts">>();
let activeRouteKey = daemonRouteKey(null);
if (savedStartingState) applyTuiStartingState(state, savedStartingState, routeViews);
// The prompt a restart or crash left unsent comes back (promptdrafts.ts).
const promptDrafts = new PromptDraftStore(join(runtimeDir(), "prompt-drafts"));
const switchedDrafts = new RouteDraftStore(join(runtimeDir(), "prompt-drafts", "unconfirmed"));
const leavingQuestions: { convId: string; query: string }[] = [];
function restoreLocalDrafts(): void {
  state.routeDrafts = switchedDrafts.forRoute(activeRouteKey);
  if (state.routeDrafts.size) state.routeNotices = [unconfirmedNotice(activeRouteKey, state.routeDrafts.size)];
}
if (!launchOptions.sshAlias) restoreLocalDrafts();
const restoredPromptDraft = promptDrafts.claim();
if (restoredPromptDraft) {
  replacePrompt(state, restoredPromptDraft.text);
  state.cursorPos = restoredPromptDraft.cursor;
}
/** The resources block's last shape per route, so it draws at its final width from the first frame. */
const resourcesShapes = new ResourcesShapes();
state.machineResourcesShape = resourcesShapes.forRoute(daemonRouteKey(launchOptions.sshAlias ?? null));
/**
 * The restored conversation until the route's first conversations list
 * confirms it, and whether that restore placed the sidebar cursor.
 */
let pendingStartingState: { focusedConversationId: string | null; sidebarCursorRestored: boolean } | null = savedStartingState
  ? { focusedConversationId: state.convId, sidebarCursorRestored: state.sidebar.open && routeViews.forRoute(activeRouteKey).sidebarCursor !== null }
  : null;
let startingConversationLoad: { convId: string; reqId: string } | null = null;
/** A route switch's saved conversation, requested in the SSH probe's first flight. */
let sshProbeConversationLoad: { alias: string; convId: string; reqId: string } | null = null;
const STARTUP_PROFILE = process.env.EXOCORTEX_PROFILE_STARTUP === "1" || launchOptions.profileStartup;
const STARTUP_INPUT_SANITIZE_MS = 1000;

type StartupProfileMark = { event: string; elapsedMs: number } & Record<string, unknown>;
const startupProfileMarks: StartupProfileMark[] = [];
let startupProfileReported = false;
let startupProfileConversationCount = 0;

function startupProfileMark(event: string, details: Record<string, unknown> = {}): void {
  if (!STARTUP_PROFILE || startupProfileReported) return;
  startupProfileMarks.push({ event, elapsedMs: Math.round(performance.now() * 1000) / 1000, ...details });
}

startupProfileMark("module_ready");

let running = true;
/** st reported image clip regions (DECRQM ? 2033); applies to the smooth scroller once it exists. */
let imageClipSupported = false;
let daemon: DaemonClient;
/** Whether the owner is at this terminal, for the daemon's phone push (presence.ts). */
const presence = new PresenceTracker(command => daemon?.send(command), () => daemonTakesPresence(state.toolRegistry));
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let renderDueAt = 0;
let streamTickTimer: ReturnType<typeof setTimeout> | null = null;
let deferredHistoryRenderTimer: ReturnType<typeof setTimeout> | null = null;
let layoutPreparation: ReturnType<typeof setImmediate> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wakeTimer: ReturnType<typeof setInterval> | null = null;
let eventLoopLagTimer: ReturnType<typeof setInterval> | null = null;
let standbyRefreshTimer: ReturnType<typeof setInterval> | null = null;
let reconnecting = false;
/** Failed attempts in the current outage; picks the next reconnect delay. */
let failedReconnectAttempts = 0;
let reconnectNavigationTarget: { convId: string; reqId?: string } | null = null;
let daemonRouteSwitchPending = false;
let terminalSetUp = false;
let terminalClipboardClient: TerminalClipboardClient | null = null;
let terminalControlBuffer: TerminalControlBuffer | null = null;
let terminalGraphicsDetector: TerminalGraphicsDetector | null = null;
let voiceInput: VoiceInputController | null = null;
let remotePathCompletion: RemotePathCompletionController | null = null;
let remoteFileLinks: RemoteFileLinkController | null = null;
let localVideo: LocalVideo | null = null;
let pendingVoiceQueuePrompt = false;
let pendingNewConversationConvId: string | null = null;
/** A message typed while its own chat's rewind is in flight. */
type DeferredEditResend = { convId: string; message: UserMessage; startedAt: number };
// A dictated correction needs both its transcript and the edit receipt.
type VoiceCorrection = { submission: SubmittedVoiceTranscription; settle: (failure: string | null) => void };
const voiceReceipts = new WeakMap<SubmittedVoiceTranscription, Promise<string | null>>();
type HeldSubmit = { generation: number; prompt: PromptSnapshot };
const pendingEdits = new Map<string, PendingEditMessageUnwind & {
  resend?: DeferredEditResend; voice?: VoiceCorrection; submit?: HeldSubmit;
}>();
const currentEdit = () => state.convId ? pendingEdits.get(state.convId) : undefined;
// Ctrl-W puts the queue entry in the prompt immediately. An Enter typed
// before the reply must not race the delivery it is trying to replace.
function promptSnapshot() {
  const { inputBuffer, cursorPos, pendingImages, replyTarget, voiceDraft } = state;
  return { inputBuffer, cursorPos, pendingImages: pendingImages.slice(), replyTarget, voiceDraft };
}
type PromptSnapshot = ReturnType<typeof promptSnapshot>;
function stillInPrompt(prompt: PromptSnapshot): boolean {
  return !state.voicePrompt && !state.voicePromptJobs.length
    && state.inputBuffer === prompt.inputBuffer && state.replyTarget === prompt.replyTarget
    && state.pendingImages.length === prompt.pendingImages.length
    && state.pendingImages.every((image, i) => image === prompt.pendingImages[i]);
}
interface Pullback {
  convId: string | null;
  queueId: string;
  before: PromptSnapshot;
  recalled: PromptSnapshot;
  restoreRecall?: () => boolean;
  disconnected?: true;
  awaitingEnqueue?: boolean;
  voice?: VoiceCorrection;
  submit?: HeldSubmit;
}
const pullbacks = new Map<string, Pullback>();
const currentPullback = () => pullbacks.values().find(p => p.convId === state.convId);
let instructionsPrefetchTimer: ReturnType<typeof setTimeout> | null = null;
let instructionsPrefetchFor = "";
// Local-only user-message echoes whose audio jobs are still transcribing. They
// are intentionally withheld from the daemon until the TUI has final text.
const pendingVoiceSubmissions = new Set<SubmittedVoiceTranscription>();
const awaitingVoiceCorrection = (pending?: { voice?: VoiceCorrection }) =>
  pending?.voice && pendingVoiceSubmissions.has(pending.voice.submission);
const conversationPrewarmer = new ConversationPrewarmer(
  (convId, draft) => daemon.prewarmConversation(convId, draft), generateClientConversationId,
);
const firstTextUX = new FirstTextUX(PERFORMANCE_PROFILING_ENABLED
  ? timing => log("info", `perf: first_text_frame ${JSON.stringify(timing)}`)
  : undefined);

function generateClientConversationId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Ctrl+Q shows the stop at once instead of a round trip later
 * (showStoppedLocally). The rest of that turn's stream is dropped. The daemon
 * keeps what it had when the abort reached it, which may run a few words
 * further; a reopen shows it.
 */
function stopLocally(convId: string, startedAt: number | null): void {
  clearStreamTick();
  showStoppedLocally(state, convId, startedAt);
}

// ── Render scheduling ───────────────────────────────────────────────

/**
 * Startup profiling: the first presented frame showing each part of the first
 * screen, on the route the TUI was launched for (--ssh: the remote). Reports
 * and exits once all of them are on screen, or after the profile timeout.
 */
const STARTUP_PROFILE_TIMEOUT_MS = Number(process.env.EXOCORTEX_PROFILE_STARTUP_TIMEOUT_MS ?? 20_000);
const startupProfileConvId = routeViews.forRoute(daemonRouteKey(launchOptions.sshAlias)).focusedConversationId;
const startupProfileShown = new Map<string, number>();
const startupProfileWire: Record<string, unknown>[] = [];
let startupProfileRouteData = { tools: false, sidebar: false, conversation: false };
let startupProfileUsageProviders = new Set<string>();

function startupProfileComponents(): Record<string, boolean> {
  const onTargetRoute = (daemon?.remoteAlias ?? null) === launchOptions.sshAlias
    && (!launchOptions.sshAlias || state.sshRemote?.connected === true);
  // The SSH progress view covers whatever has already arrived.
  const drawn = onTargetRoute && !state.sshConnecting;
  const update = state.sidebar.updateStatus;
  return {
    ui: drawn,
    sidebarComplete: drawn && startupProfileRouteData.sidebar && state.sidebar.partial === null,
    tools: drawn && startupProfileRouteData.tools,
    sidebar: drawn && startupProfileRouteData.sidebar,
    conversation: !startupProfileConvId || (drawn && startupProfileRouteData.conversation
      && state.convId === startupProfileConvId && !isActiveConversationLoading(state) && state.messages.length > 0),
    usage: onTargetRoute && startupProfileUsageProviders.size > 0,
    accounts: onTargetRoute && state.accountsSnapshotCache !== null,
    updateLocal: update !== undefined && update.local !== "checking",
    updateRemote: !launchOptions.sshAlias || (update?.remote != null && update.remote !== "checking"),
  };
}

function startupProfileEvent(event: Event): void {
  if (!STARTUP_PROFILE) return;
  if (event.type === "ssh_status") startupProfileMark("ssh_status", { state: event.state, switched: event.switched, message: event.message });
  if (event.type === "ssh_status" && event.state === "connected" && event.switched) {
    startupProfileRouteData = { tools: false, sidebar: false, conversation: false };
    startupProfileUsageProviders = new Set();
  }
  if (event.type === "tools_available") startupProfileRouteData.tools = true;
  if (event.type === "conversations_list") startupProfileRouteData.sidebar = true;
  if (event.type === "conversation_loaded" && event.convId === state.convId) startupProfileRouteData.conversation = true;
  if (event.type === "usage_update" && event.usage) startupProfileUsageProviders.add(event.provider);
}

function maybeReportStartupProfile(finalRenderMs: number): void {
  if (!STARTUP_PROFILE || startupProfileReported) return;
  const now = Math.round(performance.now() * 10) / 10;
  const components = startupProfileComponents();
  for (const [name, shown] of Object.entries(components)) {
    if (shown && !startupProfileShown.has(name)) startupProfileShown.set(name, now);
  }
  if (Object.values(components).every(Boolean)) reportStartupProfile("complete", finalRenderMs);
}

function reportStartupProfile(outcome: "complete" | "timeout", finalRenderMs = 0): void {
  if (startupProfileReported) return;
  startupProfileReported = true;
  const report = JSON.stringify({
    process: "tui",
    outcome,
    route: launchOptions.sshAlias ? `ssh:${launchOptions.sshAlias}` : "local",
    readyMs: Math.round(performance.now() * 10) / 10,
    lastRenderMs: Math.round(finalRenderMs * 10) / 10,
    conversationCount: startupProfileConversationCount,
    firstFrameWith: Object.fromEntries(startupProfileShown),
    missing: Object.entries(startupProfileComponents()).filter(([, shown]) => !shown).map(([name]) => name),
    marks: startupProfileMarks,
    wire: startupProfileWire,
  });
  const out = process.env.EXOCORTEX_PROFILE_STARTUP_OUT;
  if (out) writeFileSync(out, report + "\n");
  else console.error(`[startup-profile] ${report}`);
  cleanup();
}

function clearRenderTimer(): void {
  if (!renderTimer) return;
  clearTimeout(renderTimer);
  renderTimer = null;
  renderDueAt = 0;
}

function clearStreamTick(): void {
  if (!streamTickTimer) return;
  clearTimeout(streamTickTimer);
  streamTickTimer = null;
}

function resetPrewarmer(): void {
  conversationPrewarmer.reset();
}

function clearDeferredHistoryRenderTimer(): void {
  if (!deferredHistoryRenderTimer) return;
  clearTimeout(deferredHistoryRenderTimer);
  deferredHistoryRenderTimer = null;
}

function scheduleDeferredHistoryRenderWork(): void {
  if (!hasDeferredHistoryRenderWork(state) || deferredHistoryRenderTimer) return;
  deferredHistoryRenderTimer = setTimeout(() => {
    deferredHistoryRenderTimer = null;
    if (!advanceDeferredHistoryRender(state)) return;
    performRender();
  }, 0);
}

/** Fetch folded work a view needs, or go on preparing its layout, a slice per tick: only input comes between two. */
function advanceFoldedWork(): void {
  if (requestElidedBlocksIfNeeded(state, daemon)) scheduleRender(0);
  if (!state.preparingLayout || layoutPreparation) return;
  layoutPreparation = setImmediate(() => {
    layoutPreparation = null;
    advanceFoldedWork();
  });
}

function unsubscribeConversation(convId: string): void {
  daemon.unsubscribe(convId);
}

function isBackgroundConversationScopedEvent(event: Event): boolean {
  if (!CONV_SCOPED.has(event.type) || !("convId" in event)) return false;
  if (event.convId === state.convId) return false;
  return true;
}

function clearReconnectTimer(): void {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

const FRAME_DELAY_MS = 16;
let lastFrameStartedAt = -Infinity;
const EVENT_LOOP_CHECK_INTERVAL_MS = 1_000;
const WAKE_CHECK_INTERVAL_MS = 1_000;
const EVENT_LOOP_LAG_WARN_MS = 250;

/**
 * Once a conversation (or draft) has stayed open a moment, fetch what
 * /instructions would show so it opens instantly. The pause keeps sidebar
 * browsing from loading every conversation it passes.
 */
const INSTRUCTIONS_PREFETCH_DELAY_MS = 1_000;

function scheduleInstructionsPrefetch(): void {
  if (!daemon) return;
  const target = `${state.convId ?? ""}|${state.draftFolderId ?? ""}|${daemon.connected}`;
  if (target === instructionsPrefetchFor) return;
  instructionsPrefetchFor = target;
  if (instructionsPrefetchTimer) clearTimeout(instructionsPrefetchTimer);
  instructionsPrefetchTimer = setTimeout(() => {
    instructionsPrefetchTimer = null;
    if (running && daemon.connected) prefetchCurrentInstructions(state, daemon);
  }, INSTRUCTIONS_PREFETCH_DELAY_MS);
  instructionsPrefetchTimer.unref?.();
}

/**
 * Render a frame. When it starts a glide whose next row is due at once
 * (content that moved by itself, the bottom growing or shrinking while
 * followed, is laid out where it ends up and glides from where it was), lay
 * that row out too and send both frames in one write: drawn alone, the first
 * shows the rows beside the Tasks panel displaced by the whole move.
 */
function renderFrames(): boolean {
  const preview = currentChatPreview(state);
  if (preview) {
    // Keep layout, click targets and scroll anchors off the live state.
    // The terminal is shared. Diff the next preview or real page against
    // what we just painted instead of clearing and rewriting every row.
    return withoutInlineImages(() => render(preview, state));
  }
  const smooth = smoothScrollerFor(state);
  if (!smooth) return render(state);
  holdFrames();
  try {
    const presented = render(state);
    if (presented && smooth.needsLayout()) render(state);
    return presented;
  } finally {
    releaseFrames();
  }
}

const cpuMs = () => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
/**
 * A stretch this long with next to no CPU is a stopped process (SIGSTOP, a
 * suspended machine, a terminal that reads nothing), not slow code: Dec 14 2026
 * logged a render of 45 hours.
 */
const wasStopped = (wallMs: number, usedMs: number) => wallMs >= 10_000 && usedMs < wallMs / 100;

/** Conversations of the scratchpad drawings that came since the last frame and want an answer. */
const drawingsToShow: string[] = [];
/** The same for attached drawings, by key. */
const attachedDrawingsToShow: string[] = [];

function performRender(): number {
  scheduleInstructionsPrefetch();
  const cpuBefore = PERFORMANCE_PROFILING_ENABLED ? cpuMs() : 0;
  const renderStartedAt = performance.now();
  const framePresented = stallSpan("render", renderFrames);
  if (drawingsToShow.length > 0 || attachedDrawingsToShow.length > 0) daemon?.drawingsShown(drawingsToShow.splice(0), attachedDrawingsToShow.splice(0));
  daemon?.watchDrawings(wantedDrawings());
  switchedDrafts.observePrompt(promptDrafts, state);
  const renderMs = performance.now() - renderStartedAt;
  // A page that landed before the history had a layout keeps paging from its first frame.
  if (olderHistoryDueAfterLayout(state)) requestOlderHistory(olderHistoryPageTurns(state));
  if (STALL_PROFILE) stallMark(`${framePresented ? "frame" : "held"} ${state.convId} msgs=${state.messages.length}${isActiveConversationLoading(state) ? " loading" : ""}${state.provisionalOpen ? isProvisionalStale(state) ? " cached-stale" : " cached" : ""} live=${state.pendingAI?.blocks.length ?? "-"} off=${state.scrollOffset} lines=${state.layout.totalLines}/${state.layout.messageAreaHeight} w=${state.layout.chatWidth} view=${state.showToolOutput ? "detail" : state.showTurnWork ? "work" : "folded"}`);
  if (!framePresented) return renderMs;
  lastFrameStartedAt = renderStartedAt;
  noteSwitchPainted();
  // The conversation the sidebar selection rests on: its copy is fetched ahead of a click (viewcache.ts).
  const selected = state.sidebar.open && state.sidebar.selectedItem?.type === "conversation" ? state.sidebar.selectedItem.id : null;
  daemon?.viewCache.selected(selected, openingFolded(state));
  // Scrolling, streaming and overlays move what is under a still pointer.
  refreshMouseCursor(state);
  const startedAt = state.pendingAI?.metadata?.startedAt;
  if (state.convId && startedAt != null && state.scrollOffset === 0) {
    firstTextUX.onFrame(state.convId, startedAt);
  }
  const renderCpuMs = PERFORMANCE_PROFILING_ENABLED && renderMs >= 100 ? cpuMs() - cpuBefore : 0;
  if (PERFORMANCE_PROFILING_ENABLED && renderMs >= 100 && !wasStopped(renderMs, renderCpuMs)) {
    log("warn", `perf: tui_slow_render ${JSON.stringify({
      convId: state.convId,
      renderMs,
      cpuMs: renderCpuMs,
      messages: state.messages.length,
      pendingAI: state.pendingAI !== null,
      scrollOffset: state.scrollOffset,
      historyFocus: state.panelFocus === "chat" && state.chatFocus === "history",
      showToolOutput: state.showToolOutput,
    })}`);
  }
  requestVisibleToolOutputs(state, daemon);
  requestVisibleFoldedCalls(state, daemon);
  advanceFoldedWork();
  scheduleSmoothScrollFrame();
  resetStreamTick();
  if (STARTUP_PROFILE && !startupProfileReported) startupProfileMark("frame", { renderMs: Math.round(renderMs * 10) / 10 });
  maybeReportStartupProfile(renderMs);
  scheduleDeferredHistoryRenderWork();
  return renderMs;
}

let smoothScrollTimer: ReturnType<typeof setTimeout> | null = null;
let smoothScrollWasBusy = false;

/** While a smooth scroll moves, lay out each row it is about to cross. */
function scheduleSmoothScrollFrame(): void {
  const smooth = smoothScrollerFor(state);
  if (smoothScrollTimer || !smooth) return;
  if (!smooth.busy()) {
    // At rest again: one more frame crops images back to the pane.
    if (smoothScrollWasBusy) {
      smoothScrollWasBusy = false;
      renderImmediately();
    }
    return;
  }
  smoothScrollWasBusy = true;
  smoothScrollTimer = setTimeout(() => {
    smoothScrollTimer = null;
    if (!running || smoothScrollerFor(state) !== smooth) return;
    // st draws every frame of the glide itself; the TUI only lays out each
    // row the glide is about to cross.
    if (smooth.needsLayout()) {
      renderImmediately();
      return;
    }
    scheduleSmoothScrollFrame();
  }, Math.max(1, smooth.msUntilLayout(SMOOTH_SCROLL_FRAME_MS)));
}

function renderImmediately(): number {
  clearRenderTimer();
  return performRender();
}

function renderAfterLocalUiMutation(): number {
  // IMPORTANT: do not replace this with scheduleRender(). Local keyboard/mouse
  // mutations (prompt edits, chat-history cursor/scroll, focus changes) must be
  // visible immediately. Waiting for the 16ms daemon/stream frame scheduler makes
  // chat-history navigation feel laggy and can reintroduce visible tty tearing.
  // Retained-frame diffing keeps these immediate local paints cheap.
  return renderImmediately();
}

/** Schedule a render. Shorter-delay callers can pull an existing timer earlier. */
function scheduleRender(delayMs = FRAME_DELAY_MS): void {
  const dueAt = Date.now() + delayMs;
  if (renderTimer) {
    if (dueAt >= renderDueAt) return;
    clearTimeout(renderTimer);
  }

  renderDueAt = dueAt;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderDueAt = 0;
    performRender();
  }, Math.max(0, dueAt - Date.now()));
}

function renderDelayForEvent(event: Event): number {
  switch (event.type) {
    case "text_chunk":
    case "thinking_chunk":
    case "streaming_sync":
    case "tokens_update":
    case "btw_text_chunk":
    case "btw_thinking_chunk":
    case "btw_content":
      return msUntilStreamFrame(lastFrameStartedAt);
    // What a key or the view asked for.
    case "display_blocks_loaded":
    case "tool_outputs_loaded":
    // A script's drawing: the daemon sends the next once this frame is out.
    case "scratchpad_updated":
    case "attached_drawing":
      return 0;
    default:
      return FRAME_DELAY_MS;
  }
}

/** Re-render active stream/task durations on the next exact second boundary. */
function resetStreamTick(): void {
  clearStreamTick();
  // The model ladder and the Working row's fade share this tick.
  const ladderDelay = modelLadderFrameDelay(state);
  const animationDelay = workingFadeActive(state) ? Math.min(ladderDelay ?? Infinity, FRAME_DELAY_MS) : ladderDelay;
  if (state.sshConnecting || state.contextCompactionStartedAt != null || state.connectionWaitStartedAt != null
      || (state.historyLoadingOlder && getViewStart(state) === 0)
      || isActiveConversationLoading(state)
      || workingRowVisible(state)) {
    streamTickTimer = setTimeout(() => scheduleRender(0), Math.min(80, animationDelay ?? 80));
    return;
  }
  const tickDelays: number[] = [];
  if (animationDelay !== null) tickDelays.push(animationDelay);
  const startedAt = state.pendingAI?.metadata?.workTimerStartedAt ?? state.pendingAI?.metadata?.startedAt;
  if (isStreaming(state) && typeof startedAt === "number" && inlineSleepMetadataEndedAt(state) === null) {
    tickDelays.push(msUntilNextElapsedSecond(startedAt));
  }
  const durableSleepStartedAt = activeDurableSleepMetadataStartedAt(state);
  if (durableSleepStartedAt !== null) {
    tickDelays.push(msUntilNextElapsedSecond(durableSleepStartedAt));
  }
  for (const task of focusedConversationTasks(state)) {
    const delay = msUntilTaskPanelEntryUpdate(task);
    if (delay !== null) tickDelays.push(delay);
  }
  const chronoDelay = msUntilLiveChronoChange(state);
  if (chronoDelay !== null) tickDelays.push(chronoDelay);
  if (tickDelays.length > 0) {
    const delay = Math.min(...tickDelays);
    streamTickTimer = setTimeout(() => scheduleRender(0), delay);
  }
}

/** Metadata finish times say "yesterday"/dates; repaint just after local midnight so an idle TUI stays right. */
function scheduleDayRolloverRender(): void {
  const timer = setTimeout(() => {
    scheduleRender();
    scheduleDayRolloverRender();
  }, msUntilLocalMidnight(Date.now()) + 1_000);
  timer.unref?.();
}

/**
 * Load the page before the oldest loaded entry. `pushedReqId` is a page the
 * daemon already sends unasked (a load's initialBackfill): wait for it instead.
 */
function requestOlderHistory(turns: number, requestSource: "initial-backfill" | "viewport" = "viewport", pushedReqId?: string): boolean {
  // A cached copy's cursors may be stale: older pages wait for the open's answer.
  if (!pushedReqId && isProvisionalStale(state)) return false;
  const request = beginOlderHistoryLoad(state, turns);
  if (!request) return false;
  const throughUserIndex = isConversationScrollRestoreWaitingForInitialBackfill(state) && conversationScrollRestoreMissingTurns(state) > 0
    ? state.conversationScroll.pendingRestore!.anchor!.userIndex : undefined;
  if (throughUserIndex !== undefined) requestSource = "initial-backfill";
  // Automatic pages that fill a short Chat are part of its opening, even
  // when layout discovers the gap after the first page has arrived.
  if (!state.pendingHistoryNavigation && state.scrollOffset === 0 && chatViewActive(state)
      && state.layout.totalLines < state.layout.messageAreaHeight) requestSource = "initial-backfill";
  const viewport = request.viewport ?? openingViewport(state);
  state.historyLoadingRequestId = pushedReqId ?? daemon.loadConversationHistory(
    request.convId,
    request.beforeEntryIndex,
    request.turns,
    requestSource,
    request.beforeBlockIndex,
    viewport.folded === true,
    chatViewActive(state) ? viewport : undefined,
    throughUserIndex ?? request.throughUserIndex,
  );
  return true;
}

/** Open (or reload) a conversation with a window sized to fill this screen. */
function loadConversationWindow(convId: string, chatPreview = false, backfillTurns = openingBackfillTurns(state, convId)): string {
  const reqId = daemon.loadConversation(convId, openingHistoryTurns(state.rows), openingViewport(state), backfillTurns, chatPreview);
  noteConversationOpenRequest(state, convId, reqId);
  // A reload (reconnect, reopen) of a cached copy still on screen: this answer settles it.
  const provisional = state.provisionalOpen;
  if (provisional?.convId === convId) {
    provisional.reqId = reqId;
    provisional.confirmed = null;
  }
  return reqId;
}

function maybeRequestOlderHistory(): void {
  if (olderHistoryDue(state) && requestOlderHistory(olderHistoryPageTurns(state))) scheduleRender(0);
}

// ── Event handler (daemon → TUI) ───────────────────────────────────

/** A switch or exit drops the client's replay queue. Leave the owner's
 * pending prompts on their original route for manual recall only. */
function keepPendingPrompts(questions: Iterable<{ convId: string; query: string }>): void {
  const reserved = state.sidebar.optimisticConversations;
  // Enter on a correction can still be waiting for removal or rewind.
  // Its photos and reply belong with the caption on the original daemon.
  const held = currentPullback()?.submit ?? currentEdit()?.submit;
  if (held && stillInPrompt(held.prompt) && imagesReady(state.pendingImages)) {
    const quote = takeReplyTarget(state);
    const metadata = quote ? { ...createMessageMetadata(Date.now(), state.model), replyTo: quote } : null;
    const images = state.pendingImages.length ? state.pendingImages : undefined;
    const convId = state.convId && reserved.has(state.convId) ? null : state.convId;
    state.routeDrafts.set({ role: "user", text: state.inputBuffer, images, metadata }, convId);
    clearPrompt(state);
    state.pendingImages = [];
  }
  voiceInput?.cleanup((submission, text) => { submission.message.text = text; });
  // Also cover completed transcripts still waiting for an edit receipt.
  // Only the old route can recall them. No command goes to the new daemon.
  for (const submission of pendingVoiceSubmissions) {
    removePendingVoiceEcho(submission);
    const blank = !submission.convId || reserved.has(submission.convId) || voiceChatGone(submission);
    state.routeDrafts.set(submission.message, blank ? null : submission.convId);
  }
  pendingVoiceSubmissions.clear();
  for (const { resend } of pendingEdits.values()) {
    if (resend) state.routeDrafts.set(resend.message, resend.convId);
  }
  for (const first of reserved.values()) {
    if (first) state.routeDrafts.set(first, null);
  }
  keepUnconfirmedSends(state);
  for (const queued of state.queuedMessages) {
    if (!queued.optimistic || !queued.id || queued.command || queued.automation) continue;
    const blank = queued.creationRefused || isNewConversationQueuedMessage(queued) || reserved.has(queued.convId);
    state.routeDrafts.set(queueDraft(state, queued), blank ? null : queued.convId);
  }
  for (const { convId, query } of questions) {
    state.routeDrafts.set({ role: "user", text: `/btw ${query}`, metadata: null }, reserved.has(convId) ? null : convId);
  }
}

function resetForDaemonRouteSwitch(newRouteKey: string): void {
  // A video plays from the old endpoint.
  stopVideo();
  // The Accounts screen showed the old endpoint's accounts; the resources breakdown its machine.
  state.accountsScreen = null;
  resourcesBreakdownRouteSwitched(state);
  state.accountsOpenRequest = null;
  state.accountsSnapshotCache = null;
  state.accountsPrefetchReqId = null;
  state.claudeConversationAccounts.clear();
  // Its scopes belonged to the old endpoint too.
  state.instructionsModal = null;
  instructionsRouteSwitched(state);
  const previousCount = state.routeDrafts.size;
  clearStreamTick();
  resetPrewarmer();
  clearDeferredHistoryRenderTimer();
  pendingNewConversationConvId = null;
  state.pendingLocalInterrupt = null;
  state.locallyStopped.clear();
  state.pendingReads.clear();
  reconnectNavigationTarget = null;
  pendingStartingState = null;
  startingConversationLoad = null;

  const sidebarOpen = state.sidebar.open;
  const updateStatus = state.sidebar.updateStatus;
  // Folder ids belong to the old daemon; the folder view preference does not.
  const leaving = captureRouteViewState(state);
  keepPendingPrompts(leavingQuestions.splice(0));
  pullbacks.clear();
  pendingEdits.clear();
  const reserved = state.sidebar.optimisticConversations;
  for (const id of reserved.keys()) {
    keepRefusedDraft(state, id);
    if (leaving.focusedConversationId === id) leaving.focusedConversationId = null;
  }
  const added = state.routeDrafts.size - previousCount;
  state.routeNotices = [];
  if (added) {
    switchedDrafts.save();
    state.routeNotices.push(unconfirmedNotice(activeRouteKey, added));
  }
  state.routeDrafts = switchedDrafts.forRoute(newRouteKey);
  if (state.routeDrafts.size) state.routeNotices.push(unconfirmedNotice(newRouteKey, state.routeDrafts.size));
  routeViews.remember(activeRouteKey, leaving);
  leaveConversationView(state);
  state.sidebar = createSidebarState(state.sidebar.folderView);
  state.sidebar.open = sidebarOpen;
  state.sidebar.updateStatus = updateStatus;
  state.queuedMessages = [];
  state.pendingQueueRemovalIds.clear();
  if (state.pendingAuthQueue.length || state.failedSends.length || state.keptDrafts.size) {
    routeSends.set(activeRouteKey, { pendingAuthQueue: state.pendingAuthQueue, failedSends: state.failedSends, keptDrafts: state.keptDrafts });
  }
  const returning = routeSends.get(newRouteKey);
  routeSends.delete(newRouteKey);
  state.pendingAuthQueue = returning?.pendingAuthQueue ?? [];
  state.failedSends = returning?.failedSends ?? [];
  state.keptDrafts = returning?.keptDrafts ?? new Map();
  state.replyTarget = null;
  state.pendingSend = { active: false, text: "" };
  state.pendingImages = [];
  state.toolRegistry = [];
  state.toolsAvailableReceived = false;
  state.externalToolStyles = [];
  state.tokenStats = null;
  state.pendingTokenStatsView = null;
  machineResourcesRouteSwitched(state, resourcesShapes.forRoute(newRouteKey));
  state.lastStreamSeqByConv = {};
  state.conversationDefaults = null;
  resetDraftConversationState(state);
  // Reopen what this route showed last; its reconnect loads the conversation.
  activeRouteKey = newRouteKey;
  const view = routeViews.forRoute(activeRouteKey);
  applyRouteViewState(state, view);
  pendingStartingState = { focusedConversationId: state.convId, sidebarCursorRestored: state.sidebar.open && view.sidebarCursor !== null };
}

// Live echoes, queues and cached pages can all predate transcription.
// Resolve a missing transcript once per connection, even after a restart.
const voiceTranscripts = new Map<string, string>();
const requestedVoice = new Set<string>();

function onDaemonEvent(event: Event): void {
  const eventStartedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() : 0;
  if (event.type === "scratchpad_updated" && event.ack) drawingsToShow.push(event.convId);
  if (event.type === "attached_drawing") attachedDrawingsToShow.push(event.key);
  let interruptedDictation = false;
  if (event.type === "ssh_status" && event.state === "connected" && event.switched) {
    voiceTranscripts.clear();
    requestedVoice.clear();
    interruptedDictation = pendingVoiceSubmissions.size > 0;
    remoteFileLinks?.cancel();
    daemonRouteSwitchPending = true;
    resetForDaemonRouteSwitch(daemonRouteKey(event.mode === "remote" ? event.alias ?? null : null));
  }
  // The switched status is the final frame from the old endpoint. Ignore any
  // already-in-flight old-route events until a fresh local socket reconnects.
  if (daemonRouteSwitchPending && event.type !== "ssh_status") return;
  if (PERFORMANCE_PROFILING_ENABLED && switchPaint && event.type === "error") switchPaint = switchReply(switchPaint, event);
  if (event.type === "voice_transcript") {
    requestedVoice.delete(event.id);
    voiceTranscripts.set(event.id, event.text);
    invalidateCommittedHistoryCache(state);
    invalidateHistoryRenderCache(state);
    scheduleRender();
    return;
  }
  if (event.type === "pong" && state.daemonLinkDown) {
    requestedVoice.clear();
    invalidateCommittedHistoryCache(state);
    invalidateHistoryRenderCache(state);
    state.daemonLinkDown = false;
    // Only now do we know whether this socket supports direct send ids.
    // Previously written sends were already replayed with their original id.
    flushOfflineSends(state, (...args) => {
      const [convId, , startedAt] = args;
      firstTextUX.start(convId, startedAt);
      return daemon.sendMessage(...args);
    });
  }
  // Settle even superseded opens, before filtering their pages. A local
  // cached paint bypasses onDaemonEvent and cannot confirm a remote read.
  if ((event.type === "conversation_loaded" || event.type === "error") && event.convId && event.reqId) {
    settleConversationRead(state, event.convId, event.reqId);
  }
  localVideo?.observe(event);
  if (handleVideoEvent(event)) return;
  if (remoteFileLinks?.handleEvent(event)) return;
  if (event.type === "ssh_status") {
    // A failed or cancelled switch: the probe's first-flight load was never
    // adopted, and the TUI stays where it was.
    const switchAbandoned = event.state === "failed" || (event.state === "connected" && !event.switched && !event.silent);
    if (switchAbandoned) sshProbeConversationLoad = null;
    if (localBootstrapDeferred && event.state === "connected" && event.switched) localBootstrapDeferred = false;
    // The --ssh launch didn't reach its host: the local daemon needs its own bootstrap.
    if (localBootstrapDeferred && switchAbandoned && !daemon.remoteAlias) requestLocalBootstrap();
  }
  if (event.type === "update_status") {
    updateMonitor?.pushed(event.status);
    return;
  }
  if (event.type === "path_directory_entries" || event.type === "error") {
    const pathResult = remotePathCompletion?.handleEvent(event, state);
    if (pathResult?.consumed) {
      if (pathResult.uiChanged) renderAfterLocalUiMutation();
      return;
    }
  }
  if (event.type === "error" && startingConversationLoad && event.reqId === startingConversationLoad.reqId) {
    // A saved conversation can be deleted while the TUI is closed. Its
    // speculative startup load is intentionally silent; the authoritative
    // conversations_list reconciles the saved state. The load stays recorded
    // past that list: after an /ssh switch the list (requested by the probe)
    // arrives before this error.
    startingConversationLoad = null;
    return;
  }
  let flushAfterEvent: DeferredEditResend | undefined;
  let submitAfterEvent: HeldSubmit | undefined;
  const pending = "convId" in event && event.convId ? pendingEdits.get(event.convId) : undefined;
  if (pending) {
    const unwindEvent = classifyPendingEditMessageUnwindEvent(pending, event, state.conversationOpenRequest?.reqId ?? null);
    if (unwindEvent === "ignore") return;
    if (unwindEvent === "complete") {
      pendingEdits.delete(pending.convId);
      pending.voice?.settle(null);
      if (state.convId === pending.convId) submitAfterEvent = pending.submit;
      if (pending.resend && state.convId !== pending.convId) {
        // A legacy conversation_loaded may be discarded below when the
        // owner has navigated away. Its receipt still releases this send.
        flushDeferredEditResend(pending.resend);
      } else flushAfterEvent = pending.resend;
      if (state.pendingLocalInterrupt?.convId === pending.convId) state.pendingLocalInterrupt = null;
      // A replay receipt proves the cut committed, but newer turns may have been
      // appended before reconnect. Its original suffix boundary cannot reconcile
      // that transcript, so load the current canonical window.
      if (event.type === "conversation_unwound"
          && event.status === "already_applied"
          && state.convId === pending.convId) {
        loadConversationWindow(pending.convId);
      }
      // The targeted event patches the sidebar everywhere but mutates transcript
      // state only when this conversation is still open, so it cannot navigate
      // back to a conversation the user left during abort cleanup.
    } else if (unwindEvent === "failed") {
      pendingEdits.delete(pending.convId);
      const reason = event.type === "error" ? event.message : "Rewind failed";
      pending.voice?.settle(reason);
      restoreDeferredEditResend(pending.resend, reason);
      // The local transcript was only an optimistic projection. Restore the
      // daemon's untouched canonical history when validation or abort cleanup
      // made the durable unwind fail.
      if (state.convId === pending.convId) {
        cancelPendingVoiceQueuePrompt();
        loadConversationWindow(pending.convId);
      }
    }
  }
  if (reconnectNavigationTarget && (event.type === "conversation_loaded" || event.type === "error")
      && event.convId === reconnectNavigationTarget.convId && event.reqId === reconnectNavigationTarget.reqId) {
    // A queued open may have been deleted before reconnect. Restore the
    // previous subscription only if the user hasn't chosen another chat.
    reconnectNavigationTarget = null;
    if (event.type === "error" && state.convId && state.convId !== event.convId
        && state.conversationOpenRequest?.reqId === event.reqId) loadConversationWindow(state.convId);
  }

  if (event.type === "conversation_created" && event.convId === pendingNewConversationConvId) {
    if (state.pendingQueuedDraftConvId === event.convId) state.pendingQueuedDraftConvId = null;
    pendingNewConversationConvId = null;
  } else if (event.type === "error" && pendingNewConversationConvId) {
    // Leave the entry itself for handleEvent to recover. A different
    // request for this reserved chat cannot settle its first prompt.
    const id = queueIdFromRequestId(event.reqId);
    if (id && state.queuedMessages.some(row => row.id === id && row.convId === pendingNewConversationConvId)) {
      if (state.pendingQueuedDraftConvId === pendingNewConversationConvId) state.pendingQueuedDraftConvId = null;
      pendingNewConversationConvId = null;
    }
  }

  if (ignoreStoppedStream(state, event)) return;

  if (event.type === "chat_preview") {
    if (acceptChatPreview(state, event)) renderAfterLocalUiMutation();
    return;
  }
  if (event.type === "conversation_loaded") {
    if (discardSupersededConversationLoad(event, state, daemon)) return;
    clearDeferredHistoryRenderTimer();
  }

  if (event.type === "conversations_list") {
    startupProfileMark("conversations_list_received", { conversationCount: event.conversations.length });
  }

  // The open's answer to a conversation painted from its cached copy.
  if (state.provisionalOpen) {
    const outcome = reconcileProvisionalOpen(state, event);
    if (outcome.kind === "confirmed") {
      // Newer live text than the copy's streams in where it left off, as a catch-up merges it.
      if (outcome.live && event.type === "conversation_loaded") {
        invalidateHistoryRenderCache(state);
        handleEvent(liveCatchup(event, outcome.live, true), state, daemon);
      }
      if (outcome.wasStale) prefetchBottomScreen(state, daemon);
      if (outcome.done) {
        maybeFlushPendingAuthQueue();
        advanceFoldedWork();
        maybeRequestOlderHistory();
      }
      scheduleRender();
      return;
    }
    if (outcome.kind === "reload") {
      loadConversationWindow(outcome.convId);
      return;
    }
    if (outcome.kind === "replace") {
      for (const replacement of outcome.events) onDaemonEvent(replacement);
      return;
    }
  }

  if (isBackgroundConversationScopedEvent(event)) {
    return;
  }

  const activeConvIdBeforeEvent = state.convId;
  const wasUpdatedConversationStreaming = event.type === "conversation_updated" && event.summary
    ? conversationById(state.sidebar, event.summary.id)?.streaming ?? false
    : false;

  // With --ssh the block is the remote's from the first frame; the local daemon's samples don't show.
  if (event.type === "machine_resources" && localBootstrapDeferred) {
    deferredLocalResources = event.resources;
    return;
  }
  invalidateHistoryRenderCache(state, event);
  handleEvent(event, state, daemon);
  if (interruptedDictation) {
    pushSystemMessage(state, "✗ Dictation not sent. Draft kept in this window for the previous daemon.", theme.warning);
  }
  if ((event.type === "machine_resources" || event.type === "tools_available") && !localBootstrapDeferred) {
    resourcesShapes.remember(activeRouteKey, state.machineResourcesShape);
  }
  startupProfileEvent(event);
  // A turn ended: copies of conversations that changed are refreshed in the background.
  if (event.type === "conversation_updated" && wasUpdatedConversationStreaming && !event.summary.streaming) daemon.viewCache.poke();
  if (state.sshConnecting?.phase === "loading" && (event.type === "conversation_loaded" || event.type === "tools_available")
      && state.toolsAvailableReceived && state.convId && !isActiveConversationLoading(state) && state.messages.length > 0) {
    // The conversation and its tool styles are here: draw it without waiting
    // for the sidebar list (an older daemon sends it whole, and last).
    state.sshConnecting = null;
  }
  if (flushAfterEvent) flushDeferredEditResend(flushAfterEvent);
  if (submitAfterEvent && state.convId === pending?.convId && inputGeneration === submitAfterEvent.generation
      && stillInPrompt(submitAfterEvent.prompt)) handleSubmit();
  if ((event.type === "ack" || event.type === "error") && event.reqId) {
    // Ctrl-W can hide a new entry before the daemon accepts or refuses it.
    // Until acceptance, the recalled prompt may be its only remaining copy.
    const queued = event.type === "ack" && queueIdFromRequestId(event.reqId);
    const accepted = queued && pullbacks.get(unqueueRequestId(queued));
    if (accepted) accepted.awaitingEnqueue = false;
    const recall = pullbacks.get(event.reqId);
    if (recall) {
      pullbacks.delete(event.reqId);
      state.pendingQueueRemovalIds.delete(recall.queueId);
      recall.voice?.settle(event.type === "error" ? event.message
        : event.removedQueueId === recall.queueId ? null : "Queue removal unconfirmed.");
      if (state.convId === recall.convId) {
        // Enter already opened the picker. A failed pullback must
        // leave the correction for review even if the clip is still running.
        const cancelledPicker = (event.type === "error" || event.removedQueueId !== recall.queueId) && cancelPendingVoiceQueuePrompt();
        if (event.type === "error") {
          // After a lost reply the original pull may have worked. Never
          // erase that text, or a correction typed before a refusal.
          if (!recall.disconnected && !recall.awaitingEnqueue && stillInPrompt(recall.recalled) && (recall.restoreRecall?.() ?? true)) {
            replacePrompt(state, recall.before.inputBuffer);
            Object.assign(state, recall.before);
          }
        } else if (cancelledPicker || (awaitingVoiceCorrection(recall) && event.removedQueueId !== recall.queueId)) {
          pushSystemMessage(state, "Queue removal unconfirmed. The draft was not sent.", theme.warning);
        } else if (recall.submit && inputGeneration === recall.submit.generation && stillInPrompt(recall.submit.prompt)) {
          if (event.removedQueueId === recall.queueId) handleSubmit();
          else pushSystemMessage(state, "Queue removal unconfirmed. The draft was not sent.", theme.warning);
        }
      }
    }
  }
  maybePrewarmOpenAI();
  let paintFirstText = false;
  if (event.type === "text_chunk" && event.convId === state.convId) {
    const startedAt = state.pendingAI?.metadata?.startedAt;
    paintFirstText = startedAt != null && firstTextUX.onText(event.convId, startedAt, event.text);
  }
  if (event.type === "ssh_status" && (event.state === "connected" || event.state === "failed")) {
    remotePathCompletion?.setRemoteAlias(state.sshRemote?.alias ?? null);
    // The silent status is emitted by the newly active transport. Any prompt
    // typed during reconnect can now resume its non-queued remote prefetch.
    if (event.state === "connected" && event.silent) remotePathCompletion?.transportConnected(state);
  }
  reattachVisiblePendingVoiceSubmissions();
  if (PERFORMANCE_PROFILING_ENABLED && event.type === "tool_outputs_loaded") {
    const applyMs = performance.now() - eventStartedAt;
    log(applyMs >= 100 ? "warn" : "info", `perf: tool_outputs tui_applied ${JSON.stringify({
      reqId: event.reqId ?? null,
      convId: event.convId,
      outputs: event.outputs.length,
      applyMs,
      accepted: event.convId === state.convId,
      expanded: state.showToolOutput,
      historyLines: state.historyLines.length,
    })}`);
  }
  if (PERFORMANCE_PROFILING_ENABLED && event.type === "display_blocks_loaded") {
    log("info", `perf: display_blocks tui_applied ${JSON.stringify({
      reqId: event.reqId ?? null,
      convId: event.convId,
      // The request id ends in when it was asked.
      elapsedMs: Date.now() - Number(event.reqId?.split("_").at(-1)),
      blocks: event.ranges.reduce((sum, range) => sum + range.blocks.length, 0),
      truncated: event.truncated === true,
      applyMs: performance.now() - eventStartedAt,
    })}`);
  }
  if (PERFORMANCE_PROFILING_ENABLED && event.type === "conversation_history_loaded") {
    const applyMs = performance.now() - eventStartedAt;
    log(applyMs >= 100 ? "warn" : "info", `perf: conversation_history tui_applied ${JSON.stringify({
      reqId: event.reqId ?? null,
      convId: event.convId,
      requestSource: event.requestSource ?? null,
      applyMs,
      entries: event.entries.length,
      historyTotalEntries: event.historyTotalEntries,
      accepted: event.convId === state.convId,
    })}`);
  }

  if (event.type === "conversations_list") {
    startupProfileConversationCount = event.conversations.length;
    startupProfileMark("conversations_list_handled", { conversationCount: state.sidebar.conversations.length });
    if (pendingStartingState) {
      const startingState = pendingStartingState;
      pendingStartingState = null;
      const convId = availableStartingConversationId(startingState, event.conversations);
      // Opened before this list (Ctrl+S while starting), the sidebar has no
      // cursor yet: start it on the open conversation, as opening it does.
      if (state.sidebar.open && !startingState.sidebarCursorRestored && state.convId) focusConversationById(state.sidebar, state.convId);
      if (convId && state.convId === convId) {
        if (startingConversationLoad?.convId !== convId) {
          prepareConversationOpen(state, convId);
          loadConversationWindow(convId);
        }
      }
    }
  }

  // The daemon auto-generates titles after the first user message is appended.
  if (event.type === "conversation_created" && state.pendingGenerateTitleOnCreate) {
    state.pendingGenerateTitleOnCreate = false;
  }

  // Clear stream tick on active-conversation streaming_stopped. This TUI may
  // also stay temporarily subscribed to background conversations with queued
  // shadows; their scoped stop events must not disturb active stream timers.
  if (event.type === "streaming_stopped") {
    if (event.convId === state.convId) clearStreamTick();
    // Queue shadows are NOT cleared here — the daemon drains one queued
    // message at a time and re-queues the rest. Each consumed message
    // triggers a user_message event, whose handler in events.ts removes
    // the corresponding shadow individually.
  }

  if (event.type === "conversation_updated" && event.summary) {
    noteChatMessageBelow(state, event);
    if (shouldPingForConversationUpdate(event, state, wasUpdatedConversationStreaming)) {
      // Paint before focus detection or sound setup can do synchronous I/O.
      renderImmediately();
      runStreamFinishedPing({
        completedConvId: event.summary.id,
        activeConvId: activeConvIdBeforeEvent,
        notificationsMuted: event.summary.notificationsMuted === true,
      });
    }
  }

  if (event.type === "tools_available") presence.connected();

  if (maybeFlushPendingAuthQueue()) {
    return;
  }

  if (event.type === "streaming_started" && event.convId === state.convId && event.snapshotKind !== "heartbeat") {
    renderImmediately();
    return;
  }

  if (event.type === "conversation_loaded") {
    // Paint the latest rows immediately. Only a saved scroll position can
    // require older pages before we know which rows the reader should see.
    if (PERFORMANCE_PROFILING_ENABLED && switchPaint) switchReply(switchPaint, event);
    const applyMs = PERFORMANCE_PROFILING_ENABLED ? performance.now() - eventStartedAt : 0;
    const restoreWaitingForBackfill = isConversationScrollRestoreWaitingForInitialBackfill(state);
    let renderMs = renderImmediately();
    // Use a pushed page if present. A bottom-pinned chat asks only if it actually needs more rows.
    const pushedBackfill = event.convId === state.convId ? event.initialBackfillReqId : undefined;
    const backfillTurns = !pushedBackfill && chatViewActive(state) ? olderHistoryPageTurns(state) : INITIAL_BUFFER_ADDITIONAL_TURNS;
    const initialBackfillRequested = needsOpeningBackfill(state, !!pushedBackfill, restoreWaitingForBackfill)
      && requestOlderHistory(backfillTurns, "initial-backfill", pushedBackfill);
    // Folded views outside chat can prefetch a screen for Ctrl+I.
    if (event.convId === state.convId) prefetchBottomScreen(state, daemon);
    if (initialBackfillRequested) {
      if (!restoreWaitingForBackfill) scheduleRender(0);
    } else if (restoreWaitingForBackfill) {
      // Inconsistent/legacy history metadata must not leave frame presentation
      // blocked forever. Restore against the opening window as a safe fallback.
      completeInitialConversationBackfill(state, event.convId);
      renderMs += renderImmediately();
    }
    if (PERFORMANCE_PROFILING_ENABLED) {
      const totalMs = performance.now() - eventStartedAt;
      log(totalMs >= 250 ? "warn" : "info", `perf: conversation_open tui_applied ${JSON.stringify({
        reqId: event.reqId ?? null,
        convId: event.convId,
        applyMs,
        renderMs,
        totalMs,
        entries: event.entries.length,
        historyTotalEntries: event.historyTotalEntries ?? null,
        restoreWaitingForBackfill,
        initialBackfillRequested,
      })}`);
    }
    return;
  }

  if (event.type === "conversation_history_loaded") {
    if (state.pendingHistoryNavigation || isConversationScrollRestoreWaitingForInitialBackfill(state)) {
      maybeRequestOlderHistory();
    } else if (event.entries.length > 0) {
      // Keep paging while the viewport still reaches the top of the loaded
      // window (e.g. a short opening window on a tall screen) instead of
      // waiting for input. The layout must first include the page that just
      // arrived; an empty page cannot advance the cursor, so it never chains.
      renderImmediately();
      maybeRequestOlderHistory();
    }
  }
  if (paintFirstText) renderImmediately();
  else scheduleRender(renderDelayForEvent(event));
}

// ── Input handling ──────────────────────────────────────────────────

function enqueuePendingAuthMessage(messageText: string, images?: ImageAttachment[], replyTo = takeReplyTarget(state)): void {
  const metadata = createMessageMetadata(Date.now(), state.model);
  if (replyTo) metadata.replyTo = replyTo;
  waitForSignIn(state, { role: "user", text: messageText, images, metadata });
}

function removeMessageByReference(message: UserMessage): void {
  const idx = state.messages.indexOf(message);
  if (idx !== -1) state.messages.splice(idx, 1);
}

// A pending creation survives unrelated sidebar updates. If its row vanished
// while the clip was uploading, its id can no longer receive or recover a send.
function voiceChatGone(submission: SubmittedVoiceTranscription): boolean {
  return !!submission.wasOptimistic && !conversationById(state.sidebar, submission.convId);
}

function isPendingVoiceVisible(submission: SubmittedVoiceTranscription): boolean {
  // A second Ctrl-P is also a blank draft. Only the original holds this echo.
  return submission.convId ? submission.convId === state.convId
    : state.convId === null && state.messages.includes(submission.message);
}

function reattachVisiblePendingVoiceSubmissions(): void {
  for (const submission of pendingVoiceSubmissions) {
    if (!isPendingVoiceVisible(submission)) continue;
    if (submission.queuedMessage) {
      if (!state.queuedMessages.includes(submission.queuedMessage)) state.queuedMessages.push(submission.queuedMessage);
      continue;
    }
    if (!state.messages.includes(submission.message)) state.messages.push(submission.message);
    if (!state.voiceMessage || state.voiceMessage.message === submission.message) {
      state.voiceMessage = { message: submission.message, phase: "transcribing", frameIndex: 0 };
    }
  }
}

function removePendingVoiceEcho(
  submission: SubmittedVoiceTranscription,
  aliases: Parameters<typeof removePendingVoiceEchoes>[2] = {},
): void {
  removePendingVoiceEchoes(state, submission, aliases);
}

function deletePendingVoiceSubmissionAliases(target: SubmittedVoiceTranscription): void {
  for (const submission of [...pendingVoiceSubmissions]) {
    if (pendingVoiceSubmissionsMatch(submission, target)) pendingVoiceSubmissions.delete(submission);
  }
}

function selectedEditItemLooksLikePendingVoice(): boolean {
  const selectedEditItem = state.editMessagePrompt?.items[state.editMessagePrompt.selection] ?? null;
  if (!selectedEditItem) return false;
  for (const submission of pendingVoiceSubmissions) {
    if (isPendingVoiceVisible(submission) && editItemLooksLikePendingVoiceSubmission(selectedEditItem, submission)) return true;
  }
  return !selectedEditItem.queuedMessage && !selectedEditItem.sourceMessage
    && pendingVoicePreviewTextsMatch(selectedEditItem.text, state.voiceMessage?.message.text);
}

function maybeFlushPendingAuthQueue(): boolean {
  // While switching daemons the previous route's provider status may
  // still be on screen. Wait for this route's model, auth and open.
  if (!state.pendingAuthQueue.length || daemonRouteSwitchPending || pendingStartingState
      || !state.toolsAvailableReceived || (state.convId && state.pendingReads.has(state.convId))) return false;
  const next = takePendingAuthSend(state, isStreaming(state));
  if (next) {
    const { echo } = next;
    sendDirectly(echo.text, echo.images, { echoMessage: echo, replyTo: echo.metadata?.replyTo });
    return true;
  }
  const left = takeSignedInBackgroundDraft(state);
  if (left) {
    const { draft, echo } = left;
    const convId = generateClientConversationId();
    bindWaitingDraft(state, convId, draft);
    addOptimisticConversation(state.sidebar, { convId, ...draft, title: PENDING_TITLE, firstPrompt: echo });
    daemon.createConversation(draft.provider, draft.model, PENDING_TITLE, draft.effort, draft.fastMode,
      { text: echo.text, images: echo.images, startedAt: Date.now() }, draft.folderId, undefined, convId);
  }
  return false;
}

function canSendImages(images?: ImageAttachment[]): boolean {
  if (!images?.length) return true;
  if (modelSupportsImages(state)) return true;
  pushSystemMessage(state, `✗ Image inputs are not supported by ${state.provider}/${state.model}. Remove the attachment or switch to a vision-capable model.`, theme.error);
  return false;
}

function startTerminalImagePaste(mediaType?: string): ImagePasteSink | null {
  if (state.sshConnecting) return null;
  if (!modelSupportsImages(state)) {
    log("warn", `tui: terminal clipboard image paste failed: image inputs are not supported by ${state.provider}/${state.model}`);
    pushSystemMessage(state, `✗ Image inputs are not supported by ${state.provider}/${state.model}. Switch to a vision-capable model to paste images.`, theme.error);
    scheduleRender();
    return null;
  }

  const sink = beginImagePaste(state, mediaType, scheduleRender);
  maybePrewarmOpenAI();
  renderAfterLocalUiMutation();
  return sink;
}

function openConversation(convId: string, input: "keyboard" | "mouse"): void {
  const switchedAt = performance.now();
  prepareConversationOpen(state, convId);
  const viewCache = daemon.viewCache;
  // The conversation being left: its copy is brought up to date by the daemon's next push (or a peek).
  if (state.convId && state.convId !== convId) viewCache.left(state.convId);
  // A conversation opened before paints from its copy; the open still goes
  // out, and its answer confirms or replaces the copy.
  const cached = state.convId !== convId ? viewCache.view(convId, openingViewport(state).folded === true) : null;
  const current = cached ? viewCache.isCurrent(cached) : false;
  // A local load without a copy usually lands within a frame or two. Remote
  // ones cross the network, so open the chat now and let its spinner cover the round trip.
  if (daemon.remoteAlias && !cached) beginConversationLoad(state, convId, daemon);
  maybePrewarmOpenAI();
  const backfillTurns = copyBackfillTurns(state, convId, cached, current || !daemon.remoteAlias);
  const reqId = loadConversationWindow(convId, !cached && isActiveConversationLoading(state) && chatViewActive(state), backfillTurns);
  switchPaint = { convId, reqId, input, startedAt: switchedAt, copy: cached ? current ? "current" : "stale" : daemon.remoteAlias ? "none" : "local" };
  if (cached) paintCachedView(cached, reqId, current);
  viewCache.opened(convId);
  const renderMs = renderAfterLocalUiMutation();
  if (cached) afterCachedViewPainted();
  if (PERFORMANCE_PROFILING_ENABLED && renderMs >= 100) {
    log("warn", `perf: conversation_open tui_request_render ${JSON.stringify({ reqId, convId, renderMs, input })}`);
  }
}

function afterCachedViewPainted(): void {
  noteProvisionalPlacement(state);
  maybeRequestOlderHistory();
}

/**
 * A copy prefetched for the sidebar selection (viewcache.ts) landed after the
 * click: while that open still shows nothing, paint the copy as an open of it
 * would have. The open's answer then confirms or replaces it as usual.
 */
function paintPrefetchedCopy(convId: string): void {
  const open = state.conversationOpenRequest;
  const viewCache = daemon.viewCache;
  if (state.convId !== convId || !isActiveConversationLoading(state) || state.provisionalOpen || currentChatPreview(state)
      || open?.convId !== convId || !open.reqId) return;
  const view = viewCache.view(convId, openingViewport(state).folded === true);
  if (!view) return;
  if (switchPaint?.convId === convId) switchPaint.copy = "prefetched";
  paintCachedView(view, open.reqId, viewCache.isCurrent(view));
  renderAfterLocalUiMutation();
  afterCachedViewPainted();
}

/**
 * The last switch, until a frame shows its conversation: time from the input
 * to that frame, and what painted it (`copy`: a current or stale cached copy,
 * one prefetched after the click, a preview, none (the answer), or a local load). Slow
 * ones are logged without profiling, so the owner's TUI shows them.
 */
let switchPaint: SwitchPaint | null = null;
const SLOW_SWITCH_PAINT_MS = 100;

function noteSwitchPainted(): void {
  const pending = switchPaint;
  if (!pending) return;
  const preview = state.convId === pending.convId ? currentChatPreview(state) : null;
  const outcome = switchFrame(pending, state, preview?.messages.length, PERFORMANCE_PROFILING_ENABLED);
  if (outcome === "wait") return;
  switchPaint = null;
  if (outcome === "discard") return;
  const paintMs = Math.round((performance.now() - pending.startedAt) * 10) / 10;
  if (paintMs < SLOW_SWITCH_PAINT_MS && !PERFORMANCE_PROFILING_ENABLED) return;
  log(paintMs >= SLOW_SWITCH_PAINT_MS ? "warn" : "info", `perf: conversation_switch ${JSON.stringify({
    reqId: pending.reqId, convId: pending.convId, input: pending.input, copy: preview ? "preview" : pending.copy,
    paintMs, messages: (preview ?? state).messages.length,
  })}`);
}

/** Show a conversation's cached copy as if `reqId` had been answered (cachedopen.ts). */
function paintCachedView(view: CachedView, reqId: string, current: boolean): void {
  const summary = conversationById(state.sidebar, view.convId);
  const { loaded, backfill, catchup } = cachedOpenEvents(view, reqId, summary);
  beginProvisionalOpen(state, view, reqId, current, backfill?.reqId ?? null, loaded.pendingAI ?? null);
  invalidateHistoryRenderCache(state);
  clearDeferredHistoryRenderTimer();
  handleEvent(loaded, state, daemon);
  // A running turn's status rows (compaction, a wait for the network), as its catch-up would set them.
  if (catchup) handleEvent(catchup, state, daemon);
  if (backfill && requestOlderHistory(INITIAL_BUFFER_ADDITIONAL_TURNS, "initial-backfill", backfill.reqId)) {
    handleEvent(backfill, state, daemon);
  }
  // A saved prompt can be many pages behind the watched copy. Reuse
  // matching local pages before the first frame, including after a pushed
  // backfill. No network requests use stale cursors before confirmation.
  const tail = backfill ?? loaded;
  if (view.rev && view.rev === loaded.historyRev && view.rev === tail.historyRev) {
    const restore = state.conversationScroll.pendingRestore;
    const anchor = restore?.mode === "anchor" && restore.anchor && conversationScrollRestoreMissingTurns(state) > 0
      ? { userIndex: restore.anchor.userIndex, folded: view.folded, chat: chatViewActive(state) } : undefined;
    if (anchor || (!backfill && view.folded && chatViewActive(state) && !openingBackfillTurns(state, view.convId))) {
      for (const page of daemon.cachedOpeningFill(tail, anchor)) {
        if (!page.reqId || !requestOlderHistory(INITIAL_BUFFER_ADDITIONAL_TURNS, "initial-backfill", page.reqId)) break;
        if (state.provisionalOpen) state.provisionalOpen.fillRevision = view.rev;
        handleEvent(page, state, daemon);
      }
    }
  }
  if (!backfill) completeInitialConversationBackfill(state, view.convId);
  if (current) prefetchBottomScreen(state, daemon);
}

function startNewConversation(): void {
  conversationPrewarmer.reset();
  pendingNewConversationConvId = null;
  // Going back from the conversation the draft becomes returns here.
  rememberEnteredConversation(state.sidebar, state.convId, null);
  leaveConversationView(state);
  if (state.convId) {
    unsubscribeConversation(state.convId);
  }
  resetDraftConversationState(state, newConversationFolderId(state.sidebar));
  maybePrewarmOpenAI();
}

function syncInlineCommandChanges(result: InlineCommandApplication, convId = state.convId): void {
  if (!convId) return;
  if (result.modelSelection) {
    const { provider, model, effort, fastMode } = result.modelSelection;
    daemon.setModel(convId, provider, model, effort, fastMode);
    return;
  }
  for (const effort of result.efforts) {
    daemon.setEffort(convId, effort);
  }
  for (const enabled of result.fastModes) {
    daemon.setFastMode(convId, enabled);
  }
}

function hasInlineCommandChanges(result: InlineCommandApplication): boolean {
  return !!result.modelSelection || result.efforts.length > 0 || result.fastModes.length > 0;
}

/** Start the draft as a conversation whose instructions are `text` (`/instructions <text>` in a draft). */
function createConversationWithInstructions(text: string): void {
  leaveConversationView(state);
  if (state.convId) unsubscribeConversation(state.convId);
  state.convId = null;
  state.conversationOpenRequest = noConversationOpen();
  state.btw = null;
  resetHistoryPagination(state);
  state.contextTokens = 0;
  resetNewConversationDefaults(state);
  state.pendingSystemInstructions = text;
  state.pendingGenerateTitleOnCreate = false;
  const selection = newConversationSelection(state);
  daemon.createConversation(
    selection.provider, selection.model, "", selection.effort, selection.fastMode,
    undefined, state.draftFolderId,
  );
}

let macroErrorTimer: ReturnType<typeof setTimeout> | null = null;

/** /macro holds an error in the part being typed until typing pauses; repaint when it does. */
function notePromptEdit(): void {
  state.promptEditedAt = Date.now();
  if (!isMacroCommandText(state.inputBuffer)) return;
  if (macroErrorTimer) clearTimeout(macroErrorTimer);
  macroErrorTimer = setTimeout(() => {
    macroErrorTimer = null;
    scheduleRender();
  }, MACRO_ERROR_DELAY_MS + 10);
}

let inputGeneration = 0;
function handleSubmit(): void {
  if (!imagesReady(state.pendingImages)) {
    const generation = inputGeneration;
    void submitAfterPaste(state, () => {
      if (generation === inputGeneration) handleSubmit();
    });
    return;
  }
  let text = state.inputBuffer.trim();
  const hasImages = state.pendingImages.length > 0;

  if (!text && !hasImages) return;

  const recall = currentPullback();
  if (recall) {
    if (awaitingVoiceCorrection(recall)) {
      pushSystemMessage(state, "Queue removal pending.", theme.warning);
      scheduleRender();
      return;
    }
    recall.submit = { generation: inputGeneration, prompt: promptSnapshot() };
    return;
  }

  const edit = currentEdit();
  if (edit) {
    if (edit.resend || awaitingVoiceCorrection(edit)) {
      pushSystemMessage(state, "Finishing conversation rewind; submit again in a moment.", theme.warning);
      scheduleRender();
      return;
    }
    // Direct text takes the optimistic path in sendDirectly. Commands and
    // sign-in holds can dispatch independently, so leave the prompt intact
    // until the cut succeeds and only submit it if it is still unchanged.
    if (!state.authByProvider[state.provider] || /(?:^|\s)\/\S/.test(text)) {
      edit.submit = { generation: inputGeneration, prompt: promptSnapshot() };
      return;
    }
  }

  // /macro's text (its "= text" part may hold slash words and several lines)
  // must reach it verbatim, before shorthand or inline-command parsing.
  if (!hasImages && isMacroCommandText(text)) {
    runUserMacroCommand(state, daemon, MACRO_COMMAND.handler(text, state));
    scheduleRender();
    return;
  }

  // Expand slash shorthands such as "/model opus" before command and inline parsing.
  const submittedPrompt = resolveSubmittedPrompt(state, text);
  text = submittedPrompt.text;

  // Slash commands (only when no images attached — pure text commands)
  if (text && !hasImages) {
    const cmdResult = tryCommand(submittedPrompt, state);
    if (cmdResult) {
      if (cmdResult.queue && cmdResult.queuedCommand) {
        syncInlineCommandChanges({
          text: "",
          efforts: cmdResult.efforts ?? [],
          fastModes: cmdResult.fastModes ?? [],
          modelSelection: cmdResult.modelSelection,
          queue: cmdResult.queue,
        });
        enqueueQueuedCommand(state, daemon, cmdResult.queuedCommand, cmdResult.queue);
        scheduleRender();
        return;
      }
      switch (cmdResult.type) {
        case "quit":
          running = false;
          return;
        case "new_conversation":
          startNewConversation();
          break;
        case "create_conversation_for_instructions":
          createConversationWithInstructions(cmdResult.text);
          break;
        case "open_instructions":
          if (cmdResult.view === "tools") openToolInstructions(state, daemon);
          else if (cmdResult.view) openInstructionsScope(state, daemon, cmdResult.view);
          else openInstructionsPicker(state, daemon);
          break;
        case "replay_requested":
          if (startReplayConversation(state, daemon)) {
            renderImmediately();
            return;
          }
          break;
        case "compact_requested":
          if (startManualCompaction(state, daemon)) {
            renderImmediately();
            return;
          }
          break;
        case "btw_requested":
          startBtwSession(state, daemon, cmdResult.query);
          break;
        case "btw_close_requested":
          closeBtwSession(state, daemon);
          break;
        case "model_changed":
          if (state.convId) daemon.setModel(state.convId, cmdResult.provider, cmdResult.model, cmdResult.effort, cmdResult.fastMode);
          break;
        case "conversation_defaults_changed":
          daemon.setConversationDefaults(cmdResult.defaults);
          break;
        case "conversation_defaults_reset":
          daemon.resetConversationDefaults();
          break;
        case "trim_requested":
          if (state.convId) daemon.trimConversation(state.convId, cmdResult.mode, cmdResult.count, reviewedLastUser(state));
          break;
        case "effort_changed":
          if (state.convId) daemon.setEffort(state.convId, cmdResult.effort);
          break;
        case "fast_mode_changed":
          if (state.convId) daemon.setFastMode(state.convId, cmdResult.enabled);
          break;
        case "goal":
          clearPrompt(state);
          state.pendingImages = [];
          state.scrollOffset = 0;
          if (state.convId) {
            daemon.setGoal(state.convId, cmdResult.action, cmdResult.objective, cmdResult.maxTimeMs);
          } else if (cmdResult.action === "set" && cmdResult.objective?.trim()) {
            const objective = cmdResult.objective.trim();
            const selection = newConversationSelection(state);
            daemon.createConversation(
              selection.provider,
              selection.model,
              undefined,
              selection.effort,
              selection.fastMode,
              undefined,
              state.draftFolderId,
              objective,
              undefined,
              undefined,
              cmdResult.maxTimeMs,
            );
          } else {
            pushSystemMessage(state, "Create or open a conversation before using /goal.", theme.warning);
          }
          break;
        case "chrono":
          if (!state.convId) {
            pushSystemMessage(state, "Open a conversation before using /chrono: scheduled messages are sent to it.", theme.warning);
            break;
          }
          clearPrompt(state);
          state.scrollOffset = 0;
          daemon.chrono(state.convId, cmdResult.request.action === "create" && cmdResult.request.message
            ? { ...cmdResult.request, message: expandMacros(cmdResult.request.message, macroEnvironmentForState(state)) }
            : cmdResult.request);
          break;
        case "rename_conversation":
          if (state.convId) daemon.renameConversation(state.convId, cmdResult.title);
          break;
        case "generate_title":
          if (state.convId) generateTitle(state.convId, state, daemon, scheduleRender);
          break;
        case "theme_changed":
          // Re-emit the cursor color escape for the new theme
          if (theme.cursorColor) {
            process.stdout.write(set_cursor_color(theme.cursorColor));
          }
          break;
        case "get_system_prompt":
          daemon.getSystemPrompt(state.convId ?? undefined);
          break;
        case "token_stats_requested":
          state.pendingTokenStatsView = { ...cmdResult.view, reqId: daemon.getTokenStats() };
          break;
        case "set_system_instructions":
          if (state.convId) daemon.setSystemInstructions(state.convId, cmdResult.text);
          break;
        case "login":
          daemon.login(cmdResult.provider ?? state.provider, cmdResult.apiKey, cmdResult.action, cmdResult.target, cmdResult.method);
          break;
        case "account":
          daemon.account(cmdResult.provider ?? "openai", cmdResult.target, cmdResult.action, cmdResult.configDir, { mode: cmdResult.mode, endsAt: cmdResult.endsAt });
          break;
        case "open_accounts":
          requestAccountsScreen(state, daemon);
          break;
        case "usage_reset_requested":
          daemon.consumeUsageReset(cmdResult.provider);
          break;
        case "logout":
          daemon.logout(cmdResult.provider ?? state.provider);
          break;
        case "ssh":
          daemon.ssh(cmdResult.action, cmdResult.alias);
          break;
        case "provider_proxy":
          if (cmdResult.action === "set" || cmdResult.action === "set_untrusted") {
            pushSystemMessage(state, `Connecting to ${cmdResult.alias} for ${cmdResult.provider}…`, theme.muted);
          }
          daemon.providerProxy(cmdResult);
          break;
        case "save_user_macro":
        case "delete_user_macro":
        case "restore_user_macro":
        case "open_macro_editor":
          runUserMacroCommand(state, daemon, cmdResult);
          break;
        case "handled":
          break;
      }
      scheduleRender();
      return;
    }
  }

  const inlineCommands = applyInlineCommands(submittedPrompt, state);
  if (inlineCommands.error) {
    scheduleRender();
    return;
  }
  if (hasInlineCommandChanges(inlineCommands) || inlineCommands.queue) {
    syncInlineCommandChanges(inlineCommands);
    text = inlineCommands.text.trim();
    if (inlineCommands.queue) {
      const images = hasImages ? [...state.pendingImages] : undefined;
      if (!text && !images?.length) {
        pushSystemMessage(state, "Nothing to queue.", theme.warning);
        clearPrompt(state);
        state.pendingImages = [];
        state.scrollOffset = 0;
        scheduleRender();
        return;
      }
      if (!canSendImages(images)) {
        scheduleRender();
        return;
      }

      const messageText = expandMacros(text, macroEnvironmentForState(state));
      sendWhenIdle(messageText, images, inlineCommands.queue);
      clearPrompt(state);
      state.pendingImages = [];
      scheduleRender();
      return;
    }
    if (!text && !hasImages) {
      clearPrompt(state);
      state.scrollOffset = 0;
      scheduleRender();
      return;
    }
  }

  // An edit stops the turn it cuts, though the daemon may not have said so
  // yet: the message after it is a direct send, not one to queue.
  if (isStreaming(state) && !currentEdit()) {
    // Macro expansion happens only if the user confirms the modal. Inline
    // commands are the exception: they have already run and been stripped so
    // the queued send honors the selected settings.
    openQueuePrompt(state, text);
    // A turn sleeping inside a long chrono call wakes for a message, as a
    // suspended one does, so there is no timing to choose.
    if (focusedInlineSleepStartedAt(state) !== null) {
      confirmQueuePrompt();
    } else if (chatViewActive(state)) {
      // The chat sends like a messaging app: no choice, the bubble shows as delivered.
      state.queuePrompt!.fromChat = true;
      confirmQueuePrompt();
    }
    scheduleRender();
    return;
  }

  // Regular message — expand macros before sending
  const messageText = expandMacros(text, macroEnvironmentForState(state));

  const images = hasImages ? [...state.pendingImages] : undefined;
  if (!canSendImages(images)) {
    scheduleRender();
    return;
  }

  if (!state.authByProvider[state.provider]) {
    clearPrompt(state);
    state.pendingImages = [];
    enqueuePendingAuthMessage(messageText, images);
    showLoginRequired(state);
    scheduleRender();
    return;
  }

  clearPrompt(state);
  state.pendingImages = [];
  sendDirectly(messageText, images);
}

/** Typed and dictated /queue submissions use the same wait target and quote.
 * A transcript may finish while another chat or a new draft has focus. */
function sendWhenIdle(
  text: string, images: ImageAttachment[] | undefined, waitTarget: NonNullable<InlineCommandApplication["queue"]>,
  submission?: SubmittedVoiceTranscription,
): void {
  const origin = submission ? submission.convId : state.convId;
  const convId = origin ?? generateClientConversationId();
  const quote = submission ? submission.message.metadata?.replyTo : takeReplyTarget(state);
  if (!submission) noteOwnerSend(state, origin);
  const queued = enqueueGlobalIdleMessage(state, convId, text, images, origin ? { waitTarget } : {
    target: "new-conversation",
    ...(submission ? {
      provider: submission.provider, model: submission.model, effort: submission.effort,
      fastMode: submission.fastMode, folderId: submission.folderId,
    } : { ...newConversationSelection(state), folderId: state.draftFolderId }),
    waitTarget,
  });
  if (quote) {
    queued.replyTo = quote.id;
    queued.replyQuote = quote;
  }
  if (submission ? submission.fromChat : chatViewActive(state)) queued.fromChat = true;
  if (!origin) {
    if (submission && !isPendingVoiceVisible(submission)) {
      addOptimisticConversation(state.sidebar, {
        convId, provider: submission.provider, model: submission.model, effort: submission.effort,
        fastMode: submission.fastMode, folderId: submission.folderId, title: PENDING_TITLE,
      });
    } else {
      pendingNewConversationConvId = convId;
      state.pendingQueuedDraftConvId = convId;
    }
  }
  daemon.queueMessage(convId, text, "message-end", images, {
    queueId: queued.id, source: "global-idle", target: queued.target ?? "conversation",
    provider: queued.provider, model: queued.model, effort: queued.effort, fastMode: queued.fastMode,
    folderId: queued.folderId, waitTarget: queued.waitTarget, replyTo: queued.replyTo,
  });
}

/** A message sent without a queue prompt while a turn runs: the chat view's timing, else message end. */
function streamingSendTiming(): QueueTiming {
  return chatViewActive(state) ? queueTimingOptions(state.provider)[0] : "message-end";
}

function openPendingVoiceQueuePrompt(previewText: string): void {
  if (!imagesReady(state.pendingImages)) return;
  pendingVoiceQueuePrompt = true;
  openQueuePrompt(state, previewText);
  if (focusedInlineSleepStartedAt(state) !== null || chatViewActive(state)) {
    confirmPendingVoiceQueuePrompt();
  }
}

function confirmQueuePrompt(): void {
  const qr = confirmQueueMessage(state);
  if (qr.action === "send_direct") {
    sendDirectly(qr.text, qr.images, qr.replyTo ? { replyTo: qr.replyTo } : {});
  } else if (qr.action === "queue") {
    daemon.queueMessage(qr.convId, qr.text, qr.timing, qr.images, { queueId: qr.queueId, ...(qr.replyTo ? { replyTo: qr.replyTo } : {}) });
  }
}

function confirmPendingVoiceQueuePrompt(): boolean {
  if (!pendingVoiceQueuePrompt || !state.queuePrompt) return false;

  const timing = state.queuePrompt.selection;
  state.queuePrompt = null;
  pendingVoiceQueuePrompt = false;

  if (voiceInput?.submitActiveTranscription({ queueTiming: timing }) || state.voicePrompt || state.voicePromptJobs.length) {
    scheduleRender();
    return true;
  }

  // The clip finished while the picker was open. Use the same receipt,
  // destination and timing as a clip that finishes after confirmation.
  const text = state.inputBuffer;
  const submission = submitPendingVoiceTranscription(text, { queueTiming: timing });
  if (submission) completePendingVoiceTranscription(submission, text);
  return true;
}

function cancelPendingVoiceQueuePrompt(): boolean {
  if (!pendingVoiceQueuePrompt) return false;
  state.queuePrompt = null;
  pendingVoiceQueuePrompt = false;
  scheduleRender();
  return true;
}

function maybePrewarmOpenAI(): void {
  conversationPrewarmer.observe({
    convId: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    eligible: running && daemon.connected && state.authByProvider.openai && !isStreaming(state)
      && !state.sshConnecting && !daemonRouteSwitchPending,
  });
}

interface SendDirectlyOptions {
  startedAt?: number;
  echoMessage?: UserMessage;
  /** Override folder for a newly-created conversation. */
  folderId?: string | null;
  /** Reserved client id for a newly-created conversation. */
  convId?: string;
  /** What it replies to; otherwise the prompt's own reply (chatreply.ts) goes with a typed send. */
  replyTo?: MessageQuote;
}

/** Send a message immediately (no streaming in progress). */
function sendDirectly(messageText: string, images?: ImageAttachment[], options: SendDirectlyOptions = {}): void {
  if (!canSendImages(images)) {
    scheduleRender();
    return;
  }
  if (!state.authByProvider[state.provider]) {
    if (options.echoMessage && typeof options.startedAt === "number") {
      waitForSignIn(state, options.echoMessage);
      // A new metadata object repaints the bubble with its waiting label.
      if (options.echoMessage.metadata) options.echoMessage.metadata = { ...options.echoMessage.metadata };
    } else {
      enqueuePendingAuthMessage(messageText, images, options.replyTo);
    }
    showLoginRequired(state);
    scheduleRender();
    return;
  }

  const startedAt = options.startedAt ?? Date.now();
  const replyTo = options.replyTo ?? (options.echoMessage ? undefined : takeReplyTarget(state));
  noteOwnerSend(state, state.convId);
  // The link is down: the bubble shows pending, with no Working row, and goes once it is back.
  const heldForLink = (!daemon.connected || state.daemonLinkDown) && !!state.convId && !currentEdit();
  let echo: UserMessage;
  if (options.echoMessage) {
    echo = options.echoMessage;
    echo.text = messageText;
    echo.images = images;
    echo.metadata = createMessageMetadata(startedAt, state.model, { endedAt: startedAt });
  } else {
    echo = {
      role: "user",
      text: messageText,
      images,
      metadata: createMessageMetadata(startedAt, state.model, { endedAt: startedAt }),
    };
    state.messages.push(echo);
  }
  if (replyTo && echo.metadata) echo.metadata.replyTo = replyTo;
  if (heldForLink) {
    holdOfflineSend(state, state.convId!, echo);
    scheduleRender();
    return;
  }
  state.pendingAI = createPendingAI(startedAt, state.model);

  if (!state.convId) {
    const reservedId = conversationPrewarmer.takeDraftId();
    const convId = options.convId ?? reservedId ?? generateClientConversationId();
    const folderId = options.folderId === undefined ? state.draftFolderId : options.folderId;
    firstTextUX.start(convId, startedAt);
    state.pendingSend.active = false;
    state.pendingSend.text = "";
    state.pendingSend.images = undefined;
    state.pendingGenerateTitleOnCreate = false;
    const selection = newConversationSelection(state);
    bindWaitingDraft(state, convId);
    beginOptimisticConversation(state, {
      convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
      folderId, title: PENDING_TITLE, firstPrompt: echo,
    });
    daemon.createConversation(
      selection.provider, selection.model, PENDING_TITLE, selection.effort, selection.fastMode,
      { text: messageText, startedAt, images },
      folderId,
      undefined, convId,
    );
  } else {
    const edit = currentEdit();
    if (edit) {
      // Shown now; sent once the daemon has cut the edited suffix.
      edit.resend = { convId: state.convId, message: echo, startedAt };
    } else {
      firstTextUX.start(state.convId, startedAt);
      const directSendId = daemon.sendMessage(state.convId, messageText, startedAt, images, replyTo?.id);
      trackDirectSend(state, state.convId, echo, directSendId);
    }
  }

  scheduleRender();
}

/** The edit's unwind landed: send the message typed meanwhile. */
function flushDeferredEditResend(resend: DeferredEditResend): void {
  const { convId, message, startedAt } = resend;
  // The canonical cut also removed what was shown past the boundary.
  if (state.convId === convId && !state.messages.includes(message)) state.messages.push(message);
  // Replayed rewinds go ahead of the reconnect ping. The new send
  // needs the replacement daemon's receipt support, just like typing.
  if (!daemon.connected || state.daemonLinkDown) {
    holdOfflineSend(state, convId, message);
    return;
  }
  if (state.convId === convId) {
    if (!state.pendingAI) state.pendingAI = createPendingAI(startedAt, message.metadata?.model ?? state.model);
    firstTextUX.start(convId, startedAt);
  }
  const directSendId = daemon.sendMessage(convId, message.text, startedAt, message.images, message.metadata?.replyTo?.id);
  trackDirectSend(state, convId, message, directSendId);
}

/** The edit's unwind failed: its canonical history returns, the message goes back to the prompt. */
function restoreDeferredEditResend(resend: DeferredEditResend | undefined, reason: string): void {
  if (!resend) return;
  const index = state.messages.indexOf(resend.message);
  if (index !== -1) state.messages.splice(index, 1);
  if (state.convId === resend.convId && state.pendingAI?.metadata?.startedAt === resend.startedAt
      && !state.pendingAI.metadata.streamTurnId && state.pendingAI.blocks.length === 0) clearPendingAI(state);
  if (state.convId === resend.convId && (state.inputBuffer || state.pendingImages.length || state.replyTarget || state.queuePrompt)) {
    state.keptDrafts.set(resend.message, resend.convId);
    pushSystemMessage(state, "Message not sent. Draft kept.", theme.warning);
  } else {
    restoreRefusedPrompt(state, resend, reason);
  }
}

function submitPendingVoiceTranscription(
  placeholderText: string,
  options: { queueTiming?: QueueTiming } = {},
): SubmittedVoiceTranscription | null {
  if (!imagesReady(state.pendingImages)) return null;
  const images = state.pendingImages.length > 0 ? [...state.pendingImages] : undefined;
  if (!canSendImages(images)) {
    scheduleRender();
    return null;
  }

  const recall = currentPullback();
  const edit = currentEdit();
  if (edit?.resend || awaitingVoiceCorrection(edit) || awaitingVoiceCorrection(recall)) {
    pushSystemMessage(state, recall ? "Queue removal pending." : "Finishing conversation rewind; submit again in a moment.", theme.warning);
    scheduleRender();
    return null;
  }

  const startedAt = Date.now();
  const message: UserMessage = {
    role: "user",
    text: placeholderText,
    images,
    metadata: createMessageMetadata(startedAt, state.model),
  };
  const replyQuote = takeReplyTarget(state);
  if (message.metadata && replyQuote) message.metadata.replyTo = replyQuote;
  const fromChat = chatViewActive(state);
  const queueTiming = options.queueTiming ?? (state.convId && isStreaming(state) ? streamingSendTiming() : undefined);
  const queuedMessage = queueTiming && state.convId
    ? { convId: state.convId, text: placeholderText, timing: queueTiming, images,
        ...(replyQuote ? { replyQuote, replyTo: replyQuote.id } : {}), ...(fromChat ? { fromChat: true as const } : {}) }
    : undefined;
  noteOwnerSend(state, state.convId);
  if (queuedMessage) {
    state.queuedMessages.push(queuedMessage);
  } else {
    state.messages.push(message);
    state.voiceMessage = { message, phase: "transcribing", frameIndex: 0 };
  }
  clearPrompt(state);
  state.pendingImages = [];
  const submission: SubmittedVoiceTranscription = {
    message,
    queuedMessage,
    startedAt,
    images,
    convId: state.convId,
    provider: state.provider,
    model: state.model,
    effort: state.effort,
    fastMode: state.fastMode,
    folderId: state.convId ? state.sidebar.currentFolderId : state.draftFolderId,
    wasStreaming: isStreaming(state),
    wasOptimistic: !!state.convId && state.sidebar.optimisticConversations.has(state.convId),
    fromChat,
  };
  const correction = recall ?? edit;
  if (correction) {
    const { promise, resolve } = Promise.withResolvers<string | null>();
    correction.voice = { submission, settle: resolve };
    voiceReceipts.set(submission, promise);
  }
  pendingVoiceSubmissions.add(submission);
  invalidateHistoryRenderCache(state);
  scheduleRender();
  return submission;
}

function completePendingVoiceTranscription(submission: SubmittedVoiceTranscription, finalText: string): void {
  const receipt = voiceReceipts.get(submission);
  if (!receipt) return sendVoiceTranscript(submission, finalText);
  submission.message.text = finalText;
  void receipt.then(failure => {
    // Ctrl-W can recall the clip and a route change can retire it.
    if (!pendingVoiceSubmissions.has(submission)) return;
    if (failure === null) return sendVoiceTranscript(submission, finalText);
    failPendingVoiceTranscription(submission, failure, finalText, true);
  });
}

/** The local recorder can finish while its chat is hidden or its link
 * is still negotiating receipts. Keep the original bubble in both cases. */
function sendDirectTranscript(convId: string, submission: SubmittedVoiceTranscription): void {
  const { message, startedAt, fromChat } = submission;
  const visible = state.convId === convId;
  const provider = visible ? state.provider : conversationById(state.sidebar, convId)?.provider ?? submission.provider;
  if (!state.authByProvider[provider]) {
    if (visible) {
      waitForSignIn(state, message);
      showLoginRequired(state);
    } else {
      state.pendingAuthQueue.push({ convId, echo: message });
    }
    return;
  }
  if (!daemon.connected || state.daemonLinkDown) {
    holdOfflineSend(state, convId, message, Date.now(), fromChat);
    return;
  }
  if (visible) {
    state.pendingAI = createPendingAI(startedAt, state.model);
    firstTextUX.start(convId, startedAt);
  }
  const directSendId = daemon.sendMessage(convId, message.text, startedAt, message.images, message.metadata?.replyTo?.id);
  trackDirectSend(state, convId, message, directSendId, fromChat);
}

function sendVoiceTranscript(submission: SubmittedVoiceTranscription, finalText: string): void {
  if (voiceChatGone(submission)) {
    failPendingVoiceTranscription(submission, "Conversation no longer available.", finalText);
    return;
  }
  const visible = isPendingVoiceVisible(submission);
  const replyQuote = submission.message.metadata?.replyTo;
  const replyTo = replyQuote?.id;
  const inlineCommands = visible ? applyInlineCommands(finalText.trim(), state) : previewInlineCommands(finalText.trim(), {
    ...state, convId: submission.convId, provider: submission.provider, model: submission.model,
    effort: submission.effort, fastMode: submission.fastMode, pendingAI: null,
  });
  if (inlineCommands.error) {
    failPendingVoiceTranscription(submission, inlineCommands.error, finalText, visible);
    return;
  }
  syncInlineCommandChanges(inlineCommands, submission.convId);
  if (inlineCommands.modelSelection) Object.assign(submission, inlineCommands.modelSelection);
  else {
    submission.effort = inlineCommands.efforts.at(-1) ?? submission.effort;
    submission.fastMode = inlineCommands.fastModes.at(-1) ?? submission.fastMode;
  }
  const messageText = expandMacros(inlineCommands.text.trim(), macroEnvironmentForState(state));
  const hasImages = !!submission.images?.length;
  if (hasImages) {
    // A spoken /model or a change from another client can disable images
    // after Enter. Check the destination before any send or enqueue.
    const target = visible ? state : submission.convId ? conversationById(state.sidebar, submission.convId) : null;
    const destination = inlineCommands.modelSelection ?? target ?? submission;
    if (!modelSupportsImages(state, destination.provider, destination.model)) {
      failPendingVoiceTranscription(submission, `Images are not supported by ${destination.provider}/${destination.model}.`, finalText);
      return;
    }
  }
  pendingVoiceSubmissions.delete(submission);

  if (!messageText && !hasImages) {
    removePendingVoiceEcho(submission);
    invalidateHistoryRenderCache(state);
    scheduleRender();
    return;
  }

  if (submission.voiceClips) {
    daemon.stageVoiceClips(submission.voiceClips);
    for (const clip of submission.voiceClips) {
      if (clip.transcript) voiceTranscripts.set(clip.id, clip.transcript);
      else requestedVoice.add(clip.id);
    }
  }
  submission.message.text = messageText;
  submission.message.images = submission.images;
  submission.message.metadata = createMessageMetadata(submission.startedAt, submission.model, { endedAt: submission.startedAt });
  if (replyQuote && submission.message.metadata) submission.message.metadata.replyTo = replyQuote;
  if (state.voiceMessage?.message === submission.message) state.voiceMessage = null;
  invalidateHistoryRenderCache(state);

  if (inlineCommands.queue) {
    sendWhenIdle(messageText, submission.images, inlineCommands.queue, submission);
    removePendingVoiceEcho(submission);
    scheduleRender();
    return;
  }

  if (submission.queuedMessage) {
    submission.queuedMessage.text = messageText;
    submission.queuedMessage.images = submission.images;
    if (submission.convId) {
      if (visible && !isStreaming(state)) {
        removePendingVoiceEcho(submission);
        state.messages.push(submission.message);
        sendDirectTranscript(submission.convId, submission);
      } else {
        const queueId = submission.queuedMessage.id ?? randomUUID();
        submission.queuedMessage.id = queueId;
        submission.queuedMessage.optimistic = true;
        submission.queuedMessage.source = "daemon";
        submission.queuedMessage.createdAt ??= Date.now();
        noteImmediateQueuedDeliveries(state);
        daemon.queueMessage(submission.convId, messageText, submission.queuedMessage.timing, submission.images, { queueId, createdAt: submission.queuedMessage.createdAt, replyTo });
      }
    }
    scheduleRender();
    return;
  }

  const targetStreaming = submission.wasStreaming || (visible && isStreaming(state));
  if (submission.convId && targetStreaming) {
    removePendingVoiceEcho(submission);
    const queueId = randomUUID();
    const timing = streamingSendTiming();
    state.queuedMessages.push({
      id: queueId, optimistic: true, convId: submission.convId, text: messageText, timing, images: submission.images,
      source: "daemon", createdAt: Date.now(), ...(submission.fromChat ? { fromChat: true } : {}),
      ...(replyQuote ? { replyQuote, replyTo } : {}),
    });
    daemon.queueMessage(submission.convId, messageText, timing, submission.images, { queueId, replyTo });
    scheduleRender();
    return;
  }

  if (submission.convId) {
    sendDirectTranscript(submission.convId, submission);
    scheduleRender();
    return;
  }

  if (visible) {
    if (targetStreaming) {
      removePendingVoiceEcho(submission);
      sendDirectly(messageText, submission.images);
    } else {
      sendDirectly(messageText, submission.images, {
        startedAt: submission.startedAt,
        echoMessage: submission.message,
      });
    }
    scheduleRender();
    return;
  }

  // Like an already transcribed draft left while waiting for sign-in,
  // this one must still go to its own model and folder.
  if (!state.authByProvider[submission.provider]) {
    const { provider, model, effort, fastMode, folderId } = submission;
    state.pendingAuthQueue.push({
      convId: null, echo: submission.message, draft: { provider, model, effort, fastMode, folderId },
    });
    scheduleRender();
    return;
  }

  // The user left the draft while it transcribed: create it in the background.
  const convId = generateClientConversationId();
  addOptimisticConversation(state.sidebar, {
    convId, provider: submission.provider, model: submission.model, effort: submission.effort,
    fastMode: submission.fastMode, folderId: submission.folderId, title: PENDING_TITLE, firstPrompt: submission.message,
  });
  daemon.createConversation(submission.provider, submission.model, PENDING_TITLE, submission.effort, submission.fastMode, {
    text: messageText,
    startedAt: submission.startedAt,
    images: submission.images,
  }, submission.folderId, undefined, convId);
  scheduleRender();
}

function failPendingVoiceTranscription(
  submission: SubmittedVoiceTranscription, reason: string, recovery: string, alreadyReported = false,
): void {
  const visible = isPendingVoiceVisible(submission);
  const occupied = state.inputBuffer || state.pendingImages.length || state.replyTarget || state.queuePrompt
    || state.voicePrompt || state.voicePromptJobs.length;
  pendingVoiceSubmissions.delete(submission);
  removePendingVoiceEcho(submission);
  const message = { ...submission.message, text: recovery };
  keepVoiceDraft(message, submission.voiceClips);
  if (voiceChatGone(submission)) {
    state.keptDrafts.set(message, null);
  } else if (visible ? occupied : !submission.convId) {
    // Never join a failed correction (including its images and reply) to
    // newer typing, even when transcription beat the original edit receipt.
    state.keptDrafts.set(message, submission.convId);
    if (alreadyReported) pushSystemMessage(state, "Message not sent. Draft kept.", theme.warning);
  } else if (submission.convId) {
    restoreRefusedPrompt(state, { convId: submission.convId, startedAt: submission.startedAt, message }, reason);
  } else {
    state.inputBuffer = message.text;
    state.cursorPos = message.text.length;
    restoreVoiceDraft(state, message);
    state.pendingImages.push(...(submission.images ?? []));
  }
  if (!alreadyReported) {
    const kept = !visible && !submission.convId ? "Kept in this window." : "Draft kept.";
    pushSystemMessage(state, `✗ Message not sent. ${kept} ${reason}`, theme.error);
  }
  invalidateHistoryRenderCache(state);
  scheduleRender();
}

function recallSelectedPendingVoiceTranscription(): boolean {
  const selectedEditItem = state.editMessagePrompt?.items[state.editMessagePrompt.selection] ?? null;
  if (!selectedEditItem) return false;
  const selectedMessage = selectedEditItem?.sourceMessage ?? selectedEditItem?.message;
  const recalledVoiceSubmission = selectedEditItem?.queuedMessage
    ? voiceInput?.recallSubmittedTranscription(selectedEditItem.queuedMessage, selectedEditItem.text) ?? null
    : selectedMessage
      ? voiceInput?.recallSubmittedTranscription(selectedMessage, selectedEditItem.text) ?? null
      : voiceInput?.recallSubmittedTranscription(null, selectedEditItem.text) ?? null;
  if (!recalledVoiceSubmission) return false;

  // This is a recall, not a historical edit/unwind.  The transcription job now
  // belongs to the prompt again, so remove every chat/queue echo and prevent any
  // daemon event from reattaching it while the transcript is still in flight.
  state.editMessagePrompt = null;
  deletePendingVoiceSubmissionAliases(recalledVoiceSubmission);
  removePendingVoiceEcho(recalledVoiceSubmission, {
    message: selectedEditItem?.message,
    sourceMessage: selectedEditItem?.sourceMessage,
    queuedMessage: selectedEditItem?.queuedMessage,
  });
  if (selectedEditItem?.message && selectedEditItem.message !== recalledVoiceSubmission.message) {
    removeMessageByReference(selectedEditItem.message);
  }
  if (selectedEditItem?.sourceMessage && selectedEditItem.sourceMessage !== recalledVoiceSubmission.message) {
    removeMessageByReference(selectedEditItem.sourceMessage);
  }
  if (selectedEditItem?.queuedMessage && selectedEditItem.queuedMessage !== recalledVoiceSubmission.queuedMessage) {
    const idx = state.queuedMessages.indexOf(selectedEditItem.queuedMessage);
    if (idx !== -1) state.queuedMessages.splice(idx, 1);
  }
  invalidateHistoryRenderCache(state);
  scheduleRender();
  return true;
}

function confirmSelectedEditMessage(): void {
  if (recallSelectedPendingVoiceTranscription()) return;
  if (selectedEditItemLooksLikePendingVoice()) {
    state.editMessagePrompt = null;
    pushSystemMessage(state, "✗ Voice transcription is still running but could not be recalled. The pending message was left untouched.", theme.warning);
    scheduleRender();
    return;
  }

  const selected = state.editMessagePrompt?.items[state.editMessagePrompt.selection];
  if (currentEdit() && selected && !selected.isQueued && !selected.waitingForSignIn) {
    cancelEditMessage(state);
    pushSystemMessage(state, "Finishing conversation rewind; submit again in a moment.", theme.warning);
    return;
  }
  if (currentPullback()) {
    cancelEditMessage(state);
    pushSystemMessage(state, "Queue removal pending.", theme.warning);
    return;
  }
  const before = selected?.queuedMessage?.id ? promptSnapshot() : null;
  const recovering = selected?.message && state.routeDrafts.has(selected.message);
  switchedDrafts.observePrompt(promptDrafts, state);
  const er = confirmEditMessage(state);
  const restoreRecall = er.action === "edit_waiting" || er.action === "edit_queued" || er.action === "edit_sent"
    ? switchedDrafts.putBackRecall() : undefined;
  if (recovering && er.action === "edit_waiting") {
    switchedDrafts.recalled(activeRouteKey, state.convId, selected.message!);
    switchedDrafts.observePrompt(promptDrafts, state);
  }
  if (er.action === "stale_queue") {
    pushSystemMessage(state, "That message changed or left the queue. Your draft is unchanged.", theme.warning);
  } else if (er.action === "stale_message") {
    pushSystemMessage(state, "That message changed or is still sending. Your draft is unchanged.", theme.warning);
  } else if (er.action === "edit_queued") {
    removeQueuedMessageByReference(state, er.queuedMessage);
    if (er.queuedMessage.id && before) {
      const queueId = er.queuedMessage.id;
      state.pendingQueueRemovalIds.add(queueId);
      const reqId = daemon.unqueueMessage(queueId, queueContentHash(er.queuedMessage),
        er.queuedMessage.optimistic ? undefined : er.queuedMessage.timing);
      pullbacks.set(reqId, { convId: state.convId, queueId, before, restoreRecall, recalled: promptSnapshot(),
        awaitingEnqueue: er.queuedMessage.optimistic });
    }
  } else if (er.action === "edit_sent" && state.convId) {
    const convId = state.convId;
    const wasStreaming = isStreaming(state);
    const runningStartedAt = state.pendingAI?.metadata?.startedAt ?? null;
    const optimisticallyUnwound = applyOptimisticEditMessageUnwind(state, er.userMessageIndex);
    if (optimisticallyUnwound) {
      clearStreamTick();
      state.pendingLocalInterrupt = null;
      invalidateHistoryRenderCache(state);
      // The cut stops the running turn: the sidebar shows that now too.
      if (wasStreaming) markStoppedLocally(state, convId, runningStartedAt);
    }
    // The daemon's unwindTo handles abort internally if streaming,
    // waits for the stream to stop, then truncates.
    const reqId = daemon.unwindConversation(convId, er.userMessageIndex, er.expectedStartedAt, er.targetFingerprint, er.expectedLastUser, er.expectedQueue);
    if (optimisticallyUnwound) pendingEdits.set(convId, { convId, reqId });
  }
}

function requestDaemonRestart(): void {
  // Do not add a local lifecycle message here. The connection-loss callback
  // reports the transport transition, while the daemon separately records any
  // interrupted turn as "Daemon restarted".
  daemon.restartDaemon();
}

function deleteConversationFromUi(convId: string): void {
  daemon.deleteConversation(convId);
  clearAllQueuedMessagesForConversation(state, convId);
  forgetConversationScroll(state, convId);
  // If deleting the current conversation, clear the chat.
  if (state.convId === convId) {
    state.convId = null;
    state.draftFolderId = state.sidebar.currentFolderId;
    state.messages = [];
    clearPendingAI(state);
    state.contextTokens = 0;
    state.goal = null;
    state.btw = null;
    resetToolOutputState(state);
    resetHistoryPagination(state);
    resetNewConversationDefaults(state);
  }
}

function handleKey(key: KeyEvent, next?: InputEvent): void {
  switchedDrafts.finishIfCleared(state);
  if (key.event !== "release") inputGeneration++;
  if (state.sshConnecting) {
    if (key.event === "release") return;
    if (key.type === "ctrl-c") cleanup();
    if (key.type === "escape") daemon.ssh("cancel");
    // The sidebar is drawn beside the progress, and the route switch keeps it
    // as it is: a Ctrl+S pressed during a --ssh startup must not be lost.
    if (resolveAction(key) === "sidebar_toggle") {
      toggleSidebar(state);
      renderAfterLocalUiMutation();
    }
    return;
  }
  // The image viewer owns the keyboard until it closes; Ctrl-C still quits.
  if (state.imageModal && key.type !== "ctrl-c") {
    if (key.event === "release") return;
    if (handleVideoModalKey(key, state, path => remoteFileLinks?.open(path))) {
      renderAfterLocalUiMutation();
      return;
    }
    const shown = state.imageModal.index;
    if (handleImageModalKey(key, state.imageModal) === "close") {
      state.imageModal = null;
      renderAfterLocalUiMutation();
    } else if (state.imageModal.index !== shown) {
      renderAfterLocalUiMutation();
    }
    return;
  }
  // So does the /instructions picker or editor; Ctrl-C still quits.
  if (state.instructionsModal && key.type !== "ctrl-c") {
    if (key.event === "release") return;
    const outcome = handleInstructionsModalKey(key, state, daemon, renderAfterLocalUiMutation);
    if (outcome.type === "create_conversation") createConversationWithInstructions(outcome.text);
    else if (outcome.type === "save_macro") saveMacroFromEditor(state, daemon, outcome.draft, outcome.text);
    renderAfterLocalUiMutation();
    return;
  }
  // The Accounts screen owns the keyboard too.
  if (state.accountsScreen && key.type !== "ctrl-c") {
    if (key.event === "release") return;
    if (handleAccountsScreenKey(key, state.accountsScreen).type === "close") closeAccountsScreen(state, daemon);
    renderAfterLocalUiMutation();
    return;
  }
  // And the resources breakdown.
  if (state.resourcesPanel && key.type !== "ctrl-c") {
    if (key.event === "release") return;
    if (handleResourcesPanelKey(key, state.resourcesPanel).type === "close") closeResourcesPanel(state, daemon);
    renderAfterLocalUiMutation();
    return;
  }
  if (voiceInput?.handleKey(key)) {
    if (key.event !== "release") cancelPendingHistoryNavigation(state);
    return;
  }
  if (key.event === "release") return;

  if (isAnyHistoryFocused(state)) {
    const video = handleVideoHistoryKey(key, state, inlineImageCellSize());
    if (video?.type === "open_viewer") state.imageModal = { images: video.target.images, index: video.target.index };
    if (video) {
      renderAfterLocalUiMutation();
      return;
    }
  }

  const promptBefore = state.inputBuffer;
  const result = handleFocusedKey(
    key,
    state,
    renderAfterLocalUiMutation,
    state.sshRemote ? remotePathCompletion ?? undefined : undefined,
  );
  if (state.inputBuffer !== promptBefore) {
    notePromptEdit();
    voiceInput?.syncPromptEdit(promptBefore);
  }
  if (result.type === "handled" && state.sshRemote) remotePathCompletion?.observePrompt(state);
  maybePrewarmOpenAI();

  switch (result.type) {
    case "submit":
      handleSubmit();
      return;
    case "queue_confirm": {
      if (confirmPendingVoiceQueuePrompt()) break;
      confirmQueuePrompt();
      break;
    }
    case "queue_cancel":
      if (cancelPendingVoiceQueuePrompt()) break;
      cancelQueuePrompt(state);
      break;
    case "edit_message_confirm": {
      confirmSelectedEditMessage();
      break;
    }
    case "edit_message_cancel":
      cancelEditMessage(state);
      break;
    case "btw_close":
      closeBtwSession(state, daemon);
      break;
    case "open_target":
      remoteFileLinks?.open(result.target);
      break;
    case "open_image":
      state.imageModal = { images: result.target.images, index: result.target.index };
      break;
    case "open_accounts":
      requestAccountsScreen(state, daemon);
      break;
    case "open_instructions":
      openInstructionsPicker(state, daemon);
      break;
    case "toggle_resources":
      toggleResourcesPanel(state, daemon);
      break;
    case "quit":
      running = false;
      break;
    case "abort":
      if (canInterrupt(state)) {
        const convId = state.convId ?? pendingNewConversationConvId;
        if (convId) {
          // Bind Ctrl+Q to the stream visible at keypress time. The current turn
          // can finish and start a queued successor before this command reaches
          // the daemon; that successor must not inherit the stale interrupt.
          const expectedStartedAt = state.pendingAI?.metadata?.startedAt;
          const expectedTurnId = state.pendingAI?.metadata?.streamTurnId;
          // A correction can show as running before its rewind receipt.
          // Only this client has the send, so aborting the daemon cannot stop it.
          const edit = currentEdit();
          if (edit?.resend && edit.resend.startedAt === expectedStartedAt && !expectedTurnId) {
            clearStreamTick();
            restoreDeferredEditResend(edit.resend, "Interrupted");
            delete edit.resend;
            break;
          }
          if (isStreaming(state)) stopLocally(convId, expectedStartedAt ?? null);
          daemon.abort(convId, expectedStartedAt, expectedTurnId);
        }
      }
      break;
    case "background_tool":
      if (isStreaming(state) && state.convId) daemon.backgroundTool(state.convId, state.pendingAI, state.pendingAIPartialCommittedBlocks);
      break;
    case "restart_daemon":
      requestDaemonRestart();
      break;
    case "load_conversation":
      openConversation(result.convId, "keyboard");
      return;
    case "open_folder_instructions":
      openFolderInstructionsEditor(state, daemon, result.folderId);
      break;
    case "load_tool_outputs":
      requestToolOutputs(state, daemon, result.toolCallIds);
      break;
    case "new_conversation":
      startNewConversation();
      break;
    case "model_ladder":
      pressModelLadder(state, result.direction, daemon);
      break;
    case "delete_conversation":
      deleteConversationFromUi(result.convId);
      break;
    case "delete_conversations": {
      daemon.deleteConversations(result.convIds);
      for (const convId of result.convIds) {
        clearAllQueuedMessagesForConversation(state, convId);
        forgetConversationScroll(state, convId);
      }
      if (state.convId && result.convIds.includes(state.convId)) {
        state.convId = null;
        state.draftFolderId = state.sidebar.currentFolderId;
        state.messages = [];
        clearPendingAI(state);
        state.contextTokens = 0;
        state.goal = null;
        state.btw = null;
        resetToolOutputState(state);
        resetHistoryPagination(state);
      }
      break;
    }
    case "handled":
      break;
    default:
      sendSidebarMutation(result);
      break;
  }

  maybeRequestOlderHistory();
  // Keep every editor operation and its side effects, then paint immediately
  // on the last edit already in hand. Never wait for another stdin read.
  if (result.type === "handled" && state.inputBuffer !== promptBefore && continuesPromptEdit(state, key, next)) return;
  renderAfterLocalUiMutation();
}

/** Send the daemon a sidebar change the key or mouse handler already showed locally. */
function sendSidebarMutation(result: KeyResult): void {
  switch (result.type) {
    case "delete_folder":
      daemon.deleteFolder(result.folderId, result.mode);
      break;
    case "undo_delete":
      daemon.undoDelete();
      break;
    case "redo_delete":
      daemon.redoDelete();
      break;
    case "mark_conversation":
      daemon.markConversation(result.convId, result.marked);
      break;
    case "mute_conversation":
      daemon.muteConversation(result.convId, result.muted);
      break;
    case "set_conversation_unread":
      daemon.setConversationUnread(result.convId, result.unread);
      break;
    case "rename_conversation":
      daemon.renameConversation(result.convId, result.title);
      break;
    case "pin_conversation":
      daemon.pinConversation(result.convId, result.pinned);
      break;
    case "pin_folder":
      daemon.pinFolder(result.folderId, result.pinned);
      break;
    case "mute_folder":
      daemon.muteFolder(result.folderId, result.muted);
      break;
    case "pin_sidebar_items":
      daemon.pinSidebarItems(result.pins);
      break;
    case "move_conversation":
      daemon.moveConversation(result.convId, result.direction);
      break;
    case "move_sidebar_item":
      daemon.moveSidebarItem(result.item, result.direction, result.reqId);
      break;
    case "move_sidebar_items":
      daemon.moveSidebarItems(result.items, result.parentId, result.before, { preservePinned: result.preservePinned, placement: result.placement }, result.reqId);
      break;
    case "clone_conversation":
      daemon.cloneConversation(result.convId);
      break;
    case "create_folder":
      daemon.createFolder(result.name, result.parentId, result.items, result.after);
      break;
    case "rename_folder":
      daemon.renameFolder(result.folderId, result.name);
      break;
    case "move_to_done":
      for (const move of result.moves) daemon.moveSidebarItems(move.items, move.parentId, undefined, {}, move.reqId);
      if (result.create.length > 0) daemon.createFolder(DONE_FOLDER_NAME, null, result.create);
      if (result.notice) pushSystemMessage(state, result.notice);
      break;
  }
}

/** Shift without moving the mouse: repaint only when the task panel's highlight changes. */
function handleModifiers(ev: ModifierEvent): void {
  if (state.sshConnecting) return;
  handleModifierEvent(ev, state);
  if (taskPanelHoverChanged(state)) renderAfterLocalUiMutation();
}

function handleMouse(ev: MouseEvent, moreWheelTicks: boolean): void {
  if (ev.action === "press") inputGeneration++;
  // Hidden old-route controls must not remain clickable during the transition.
  if (state.sshConnecting) return;
  if (ev.action !== "motion") cancelPendingHistoryNavigation(state);
  if (voiceInput?.isBlockingMouse()) return;
  // The /instructions modal ignores the mouse rather than risk losing edits.
  if (state.instructionsModal) {
    trackMouseCursor(ev, state);
    return;
  }
  // Likewise for the Accounts screen.
  if (state.accountsScreen) {
    trackMouseCursor(ev, state);
    if (ev.button === 0 && ev.action === "press") {
      closeAccountsScreen(state, daemon);
      renderAfterLocalUiMutation();
    }
    return;
  }
  // The resources breakdown takes clicks on itself; one anywhere else (its block too) closes it.
  if (state.resourcesPanel) {
    trackMouseCursor(ev, state);
    if (ev.action !== "press") return;
    if (handleResourcesPanelMouse(state.resourcesPanel, ev).type === "close") closeResourcesPanel(state, daemon);
    renderAfterLocalUiMutation();
    return;
  }
  // A click anywhere closes the image viewer; other mouse input is ignored under it.
  if (state.imageModal) {
    trackMouseCursor(ev, state);
    if (ev.button === 0 && ev.action === "press") {
      state.imageModal = null;
      renderAfterLocalUiMutation();
    }
    return;
  }

  // Motion events: only render if something visual changed (focus switch, drag selection, task panel hover)
  if (ev.action === "motion") {
    // Pointing at the resources block: have a fresh breakdown ready for the click.
    if (isInsideResourcesBlock(ev.col, ev.row, state)) prefetchResourcesBreakdown(state, daemon);
    const prevFocus = state.panelFocus;
    const prevSidebarItem = state.sidebar.selectedItem;
    const prevSidebarActionSelection = state.sidebar.actionMenu?.selection;
    const prevCursorRow = state.historyCursor.row;
    const prevCursorCol = state.historyCursor.col;
    handleMouseEvent(ev, state);
    if (state.panelFocus !== prevFocus
        || state.sidebar.selectedItem !== prevSidebarItem
        || state.sidebar.actionMenu?.selection !== prevSidebarActionSelection
        || state.historyCursor.row !== prevCursorRow
        || state.historyCursor.col !== prevCursorCol) {
      cancelPendingHistoryNavigation(state);
      renderAfterLocalUiMutation();
    } else if (taskPanelHoverChanged(state)) {
      renderAfterLocalUiMutation();
    }
    return;
  }

  const previousOffset = state.scrollOffset;
  const previousSidebarOffset = state.sidebar.scrollOffset;
  const result = handleMouseEvent(ev, state);

  switch (result.type) {
    case "load_conversation":
      openConversation(result.convId, "mouse");
      return;
    case "open_folder_instructions":
      openFolderInstructionsEditor(state, daemon, result.folderId);
      break;
    case "edit_message_confirm":
      confirmSelectedEditMessage();
      break;
    case "delete_conversation":
      deleteConversationFromUi(result.convId);
      break;
    case "open_target":
      remoteFileLinks?.open(result.target);
      break;
    case "open_image":
      state.imageModal = { images: result.target.images, index: result.target.index };
      break;
    case "open_accounts":
      requestAccountsScreen(state, daemon);
      break;
    case "toggle_resources":
      toggleResourcesPanel(state, daemon);
      break;
    case "handled":
      break;
    // The actions menu's clicks change the sidebar like its keys do.
    default:
      sendSidebarMutation(result);
      break;
  }

  maybeRequestOlderHistory();
  // Sidebar ticks already clamp both the selection and the viewport.
  // Show their final position once per input read.
  if (moreWheelTicks && state.sidebar.scrollOffset !== previousSidebarOffset) return;
  // Keep every tick, including its paging decision. Repaint a run of
  // identical history scrolls on the last tick in this very input read.
  // The first paint can change the scroll limits. Smooth terminals also
  // need the intermediate layouts to keep their glide in sync.
  if (moreWheelTicks && state.scrollOffset !== previousOffset
    && !smoothScrollerFor(state) && !hasDeferredHistoryRenderWork(state)
    && !state.conversationScroll.pendingRestore) return;
  renderAfterLocalUiMutation();
}

function scheduleReconnectAttempt(): void {
  if (!running || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnecting = false;
    void reconnectToDaemon();
  }, reconnectDelayMs(failedReconnectAttempts++, Boolean(daemon.remoteAlias)));
}

/** The user is back (a key, the machine woke): a retry still waiting its turn goes now, and briskly after. */
function hurryReconnect(): void {
  if (!reconnectTimer || failedReconnectAttempts < SSH_BRISK_ATTEMPTS) return;
  clearReconnectTimer();
  failedReconnectAttempts = 0;
  reconnecting = false;
  void reconnectToDaemon();
}

/** A clock that jumped means the machine slept: the SSH link may have died without a sign. */
function startWakeMonitor(): void {
  let last = Date.now();
  wakeTimer = setInterval(() => {
    const now = Date.now();
    const slept = now - last > WAKE_CHECK_INTERVAL_MS + 5_000;
    last = now;
    if (!slept) return;
    hurryReconnect();
    daemon.checkLink();
  }, WAKE_CHECK_INTERVAL_MS);
  wakeTimer.unref?.();
}

function restoreDaemonSessionAfterReconnect(
  conversationWillReload: boolean,
  bootstrapAlreadyRequested = false,
): void {
  if (daemonRouteSwitchPending) daemonRouteSwitchPending = false;
  else pushSystemMessage(state, "✓ Reconnected to daemon.", "success");

  // Always refresh daemon-derived top-level state. A replayed load/unwind for
  // the active conversation provides the canonical reload itself; other queued
  // commands still need a load to restore this new socket's subscription.
  // A successful /ssh probe is adopted as the real transport, so its ping is
  // already producing this bootstrap. Do not request the same multi-megabyte
  // state a second time.
  if (!bootstrapAlreadyRequested) daemon.ping();
  instructionsReconnected(state, daemon);
  // A restarted daemon forgot this client's Accounts watch; otherwise refresh
  // the snapshot the screen opens with (a route switch dropped it).
  accountsReconnected(state, daemon);
  resourcesPanelReconnected(state, daemon);
  updateMonitor?.setRoute(daemon.remoteAlias);
  if (!conversationWillReload && state.convId && !loadStartingConversation(bootstrapAlreadyRequested)) loadConversationWindow(state.convId);
}

/**
 * Open the restored conversation before the list confirms it still exists.
 * One deleted meanwhile fails quietly; the list then clears it.
 */
function loadStartingConversation(probeAdopted = false): boolean {
  const convId = pendingStartingState?.focusedConversationId ?? null;
  const probeLoad = sshProbeConversationLoad;
  sshProbeConversationLoad = null;
  if (!convId || state.convId !== convId) return false;
  prepareConversationOpen(state, convId);
  if (probeAdopted && probeLoad?.convId === convId && probeLoad.alias === daemon.remoteAlias) {
    // The SSH probe already asked; its answer is released right after this.
    noteConversationOpenRequest(state, convId, probeLoad.reqId);
    startingConversationLoad = { convId, reqId: probeLoad.reqId };
  } else {
    startingConversationLoad = { convId, reqId: loadConversationWindow(convId) };
  }
  return true;
}

async function reconnectToDaemon(): Promise<void> {
  if (!running || reconnecting) return;
  reconnecting = true;

  try {
    const {
      replayedCommands,
      bootstrapAlreadyRequested,
      releaseBootstrapEvents,
    } = await daemon.connect();
    // A loss while reconnecting cannot start another attempt itself.
    if (!daemon.connected) {
      scheduleReconnectAttempt();
      return;
    }
    noteResentDirectSends(state, replayedCommands);
    const replayedNavigation = [...replayedCommands].reverse().find((command) => command.type === "load_conversation");
    reconnectNavigationTarget = replayedNavigation?.type === "load_conversation" ? replayedNavigation : null;
    const conversationWillReload = replayedCommands.some((command) =>
      // Any queued navigation load is newer than the conversation that was
      // active when reconnect began. Do not race it with a stale automatic load.
      command.type === "load_conversation"
      || (command.type === "unwind_conversation" && command.convId === state.convId)
    );
    reconnecting = false;
    failedReconnectAttempts = 0;
    clearReconnectTimer();
    restoreDaemonSessionAfterReconnect(conversationWillReload, bootstrapAlreadyRequested);
    // The adopted probe already has the remote ping bootstrap in flight. Release
    // it only after restoreDaemonSessionAfterReconnect lifts route-switch event
    // suppression; otherwise tools_available is dropped and historical tool calls
    // use the theme's generic purple until a later model request rebroadcasts it.
    releaseBootstrapEvents?.();
    scheduleRender();
  } catch {
    if (!running) {
      reconnecting = false;
      return;
    }
    scheduleReconnectAttempt();
    scheduleRender();
    return;
  }
}

function handleDaemonConnectionLost(shutdownMode: DaemonShutdownMode | null): void {
  state.daemonLinkDown = true;
  for (const recall of pullbacks.values()) recall.disconnected = true;
  state.pendingReads.clear();
  remoteFileLinks?.cancel();
  // The daemon's senders went with the connection.
  localVideo?.stopAll();
  resetVideoPlayer();
  updateMonitor?.disconnected(daemon.remoteAlias);
  // Same-route reconnects replay unresolved uploads on local and SSH sockets.
  // Keep the voice jobs that will receive those callbacks. Explicit endpoint
  // switches already clear them in resetForDaemonRouteSwitch.
  // The client retains an ambiguous unwind with its operation UUID and replays
  // it after reconnect. Keep the optimistic gate until that correlated result;
  // the normal reconnect load may still reveal the canonical state meanwhile.
  clearPendingAI(state);
  clearStreamingTailMessages(state);
  // Unconfirmed sends stay: the client sends them again after reconnecting,
  // and the reconnect load puts them back at the tail until answered.
  clearStreamTick();
  resetPrewarmer();
  instructionsConnectionLost(state);
  userMacrosConnectionLost(state);
  // Stale figures would read as live; the next connection's first sample brings them back.
  machineResourcesDisconnected(state);
  state.historyLoadingOlder = false;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  if (!daemonRouteSwitchPending) {
    pushSystemMessage(state, formatConnectionLostNotice(shutdownMode), theme.error);
  }
  scheduleRender();
  failedReconnectAttempts = 0;
  void reconnectToDaemon();
}

// ── Terminal setup ──────────────────────────────────────────────────

function setupTerminal(): void {
  const cursorColorSeq = theme.cursorColor ? set_cursor_color(theme.cursorColor) : '';
  // App-driven smooth scrolling (st mode 2032) is only queried with region
  // scrolls on; after a suspend the known terminal is told again.
  const smoothScroller = smoothScrollerFor(state);
  smoothScroller?.terminalReset();
  const smoothQuery = smoothScroller ? SMOOTH_SCROLL_ON : scrollRegionsEnabled() ? SMOOTH_SCROLL_QUERY + IMAGE_CLIP_QUERY : "";
  process.stdout.write(enter_alt + hide_cursor + CELL_SIZE_QUERY + smoothQuery + enable_bracketed_paste + query_clipboard_paste_events + enable_clipboard_paste_events + enable_kitty_kbd + enable_mouse + enable_focus_events + cursorColorSeq);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  terminalSetUp = true;
}

function startEventLoopLagMonitor(): void {
  if (!PERFORMANCE_PROFILING_ENABLED || eventLoopLagTimer) return;
  let expectedAt = performance.now() + EVENT_LOOP_CHECK_INTERVAL_MS;
  let cpuAt = cpuMs();
  eventLoopLagTimer = setInterval(() => {
    const now = performance.now();
    const lagMs = Math.max(0, now - expectedAt);
    expectedAt = now + EVENT_LOOP_CHECK_INTERVAL_MS;
    const usedMs = cpuMs() - cpuAt;
    cpuAt += usedMs;
    if (lagMs < EVENT_LOOP_LAG_WARN_MS) return;
    if (wasStopped(lagMs, usedMs)) {
      log("info", `tui: was stopped for ${Math.round(lagMs / 1000)} s`);
      return;
    }
    const memory = process.memoryUsage();
    log("warn", `perf: tui_event_loop_lag ${JSON.stringify({
      lagMs,
      cpuMs: usedMs,
      convId: state.convId,
      messages: state.messages.length,
      rssMb: Math.round(memory.rss / 1024 / 1024),
      heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
    })}`);
  }, EVENT_LOOP_CHECK_INTERVAL_MS);
  eventLoopLagTimer.unref?.();
  log("info", "perf: performance profiling enabled");
}

function restoreTerminal(): void {
  if (!terminalSetUp) return;
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  const cursorResetSeq = theme.cursorColor ? reset_cursor_color : '';
  terminalGraphicsDetector?.dispose();
  disposeMathImages();
  stopVideo();
  process.stdout.write(disposeHistoryImages(state));
  const smoothOff = smoothScrollerFor(state) ? SMOOTH_SCROLL_OFF : "";
  process.stdout.write(smoothOff + disable_focus_events + disable_mouse + disable_kitty_kbd + disable_clipboard_paste_events + disable_bracketed_paste + show_cursor + cursorResetSeq + leave_alt);
  terminalSetUp = false;
}

// ── Main ────────────────────────────────────────────────────────────

let updateMonitor: UpdateStatusMonitor | null = null;

/**
 * What the sidebar will draw first on a route: the current view for the route
 * shown now, else the one saved for it. The daemon's bootstrap opens with just
 * those conversations; the rest follows.
 */
function sidebarViewHint(alias: string | null): SidebarViewHint {
  const routeKey = daemonRouteKey(alias);
  const view = routeKey === activeRouteKey ? captureRouteViewState(state) : routeViews.forRoute(routeKey);
  const cursor = view.sidebarCursor?.selectedItem;
  return {
    folderView: state.sidebar.folderView,
    currentFolderId: view.sidebarCursor?.currentFolderId ?? null,
    expandedFolderIds: view.expandedFolderIds,
    scrollOffset: view.sidebarCursor?.scrollOffset ?? 0,
    // Also when the sidebar is closed now: it can be opened before the rest lands.
    rows: state.rows,
    conversationIds: [view.focusedConversationId, cursor?.type === "conversation" ? cursor.id : null]
      .filter((id): id is string => Boolean(id)),
  };
}
/** --ssh launch: the local route's bootstrap waits for the SSH switch's outcome. */
let localBootstrapDeferred = Boolean(launchOptions.sshAlias);
/** --ssh launch: the local daemon's last sample, shown if the switch fails. */
let deferredLocalResources: MachineResources | null = null;

function requestLocalBootstrap(): void {
  if (localBootstrapDeferred) {
    restoreLocalDrafts();
    state.machineResourcesShape = resourcesShapes.forRoute(activeRouteKey);
    if (deferredLocalResources) applyMachineResources(state, deferredLocalResources);
  }
  deferredLocalResources = null;
  localBootstrapDeferred = false;
  // Speculatively request the saved conversation before the much larger
  // sidebar bootstrap. The list remains authoritative, but the common case no
  // longer waits an extra network round trip (or for the full list payload).
  loadStartingConversation();
  // Request initial usage and sidebar data from daemon.
  daemon.ping();
  startupProfileMark("ping_sent");
  // So the Accounts screen opens filled in, also the first time.
  prefetchAccounts(state, daemon, { force: true });
  // And the resources breakdown.
  prefetchResourcesBreakdown(state, daemon, { force: true });
}

async function main(): Promise<void> {
  startupProfileMark("main_begin");
  if (STARTUP_PROFILE) {
    setWireTrace(entry => startupProfileWire.push({ t: Math.round(performance.now() * 10) / 10, ...entry }));
    setTimeout(() => reportStartupProfile("timeout"), STARTUP_PROFILE_TIMEOUT_MS).unref?.();
  }
  daemon = new DaemonClient(event => {
    if (STALL_PROFILE && HISTORY_PROFILE_EVENTS.has(event.type)) stallMark(`event ${event.type}`);
    stallSpan(`event:${event.type}`, () => onDaemonEvent(event));
  }, undefined, undefined, {
    spawnSshProcess: alias => takeEarlySshProcess(alias) ?? spawnReusingSshProxy(alias),
    sshProbeFallback,
    dropSshMaster: closeSshMaster,
  });
  daemon.setSidebarViewHint(sidebarViewHint);
  daemon.setScratchpadHashes(() => state.scratchpads.hashes());
  daemon.setViewCacheContext(() => ({
    openConvId: state.convId,
    request: convId => ({ turns: openingHistoryTurns(state.rows), viewport: openingViewport(state), backfillTurns: openingBackfillTurns(state, convId) }),
    summary: convId => {
      const summary = conversationById(state.sidebar, convId);
      return summary ? { streaming: summary.streaming } : null;
    },
    onScreen: () => state.sidebar.open ? sidebarConversationsOnScreen(state.rows, state.sidebar) : [],
    // After the answer being parsed: the open's own answer may be right behind it.
    prefetched: convId => queueMicrotask(() => paintPrefetchedCopy(convId)),
  }));
  remotePathCompletion = new RemotePathCompletionController(
    (directory, prefix) => daemon.requestPathDirectory(directory, prefix),
  );
  remoteFileLinks = new RemoteFileLinkController({
    context: () => ({ alias: daemon.remoteAlias, conversationId: state.convId }),
    request: (convId, target) => daemon.requestFileLink(convId, target),
    notify: message => {
      pushSystemMessage(state, `✗ ${message}`, theme.error);
      scheduleRender();
    },
  });
  daemon.onBtwQuestionReturned((convId, query, reason) => {
    if (reason === "switch") leavingQuestions.push({ convId, query });
    else keepRefusedBtw(state, convId, query);
  });
  daemon.onConnectionLost(handleDaemonConnectionLost);
  prepareVoiceRecorder();
  state.voiceTranscript = id => {
    const text = voiceTranscripts.get(id);
    if (!text && !requestedVoice.has(id) && daemon.supportsNativeAudio) {
      requestedVoice.add(id);
      daemon.send({ type: "get_voice_transcript", id });
    }
    return text;
  };
  voiceInput = createVoiceInputController(state, daemon, scheduleRender, {
    nativeAudioEnabled: buffer => {
      if (!state.nativeAudio || !daemon.supportsNativeAudio) return false;
      const inline = previewInlineCommands(buffer.trim(), state);
      const target = inline.modelSelection ?? state;
      return !inline.error && supportsNativeAudio(target.provider, target.model);
    },
    submitPendingTranscription: submitPendingVoiceTranscription,
    completePendingTranscription: completePendingVoiceTranscription,
    failPendingTranscription: failPendingVoiceTranscription,
    recallPendingTranscription: deletePendingVoiceSubmissionAliases,
    shouldQueuePendingTranscription: () => !!state.convId && isStreaming(state),
    openPendingTranscriptionQueuePrompt: openPendingVoiceQueuePrompt,
    cancelPendingTranscriptionQueuePrompt: cancelPendingVoiceQueuePrompt,
    invalidateHistory: () => invalidateHistoryRenderCache(state),
  });
  try {
    await daemon.connect();
    startupProfileMark("daemon_connected");
  } catch (err) {
    console.error(`\n  ✗ ${(err as Error).message}\n`);
    process.exit(1);
  }

  // Start status checks before conversation/bootstrap work. For --ssh, use a
  // single independent local probe whose result survives closing this socket.
  // Neither the first paint nor SSH readiness waits for the status response.
  updateMonitor = new UpdateStatusMonitor(daemon.remoteAlias, () => daemon.requestUpdateStatus(), queryLocalUpdateStatus, snapshot => {
    state.sidebar.updateStatus = snapshot;
    scheduleRender();
  }, { initialLocalProbe: Boolean(launchOptions.sshAlias) });

  // With --ssh, the local daemon's view would only sit under the SSH progress
  // view until the remote replaces it: it is requested only if the switch
  // fails or is cancelled.
  if (launchOptions.sshAlias) localBootstrapDeferred = true;
  else requestLocalBootstrap();

  setupTerminal();

  // Buffer stdin across terminal-control and bracketed-paste chunk boundaries.
  // OSC 5522 responses can be split at any byte boundary by SSH, while large
  // text pastes must remain one event so embedded newlines never submit early.
  let shouldStripStartupLaunchEcho = true;
  const startupInputSanitizeUntil = Date.now() + STARTUP_INPUT_SANITIZE_MS;
  terminalClipboardClient = new TerminalClipboardClient({
    write: sequence => process.stdout.write(sequence),
    onImageStart: startTerminalImagePaste,
    onText: text => handleKey({ type: "paste", text }),
    onError: message => {
      log("warn", `tui: terminal clipboard protocol failed: ${message}`);
      pushSystemMessage(state, `✗ ${message}`, theme.error);
      scheduleRender();
    },
  });
  terminalControlBuffer = new TerminalControlBuffer(
    data => {
      if (shouldStripStartupLaunchEcho) {
        shouldStripStartupLaunchEcho = false;
        if (Date.now() <= startupInputSanitizeUntil) {
          data = stripStartupLaunchEcho(data);
          if (data.length === 0) return;
        }
      }
      processInput(data);
    },
    sequence => {
      if (terminalClipboardClient?.handleControlSequence(sequence)) return;
      const imageClip = parseImageClipReport(sequence);
      if (imageClip !== null) {
        imageClipSupported = imageClip;
        smoothScrollerFor(state)?.useImageClip(imageClip);
        scheduleRender();
        return;
      }
      const smoothSupported = parseSmoothScrollReport(sequence);
      if (smoothSupported !== null) {
        if (smoothSupported && !smoothScrollerFor(state)) {
          process.stdout.write(SMOOTH_SCROLL_ON);
          const smooth = new SmoothScroller();
          smooth.useImageClip(imageClipSupported);
          setSmoothScroller(state, smooth);
          invalidateFrame(state);
          renderImmediately();
        }
        return;
      }
      const cell = parseCellSizeResponse(sequence);
      if (cell) {
        setInlineImageCellSize(cell);
        return;
      }
      if (terminalGraphicsDetector?.handleControlSequence(sequence)) return;
      // A playing video's replies are its sender's acknowledgements.
      if (handleVideoTerminalReply(sequence)) return;
      if (handleHistoryImageResponse(state, sequence)) {
        scheduleRender();
        return;
      }
    },
  );

  // Inline history images: previews come from the daemon, sized for this terminal.
  terminalGraphicsDetector = new TerminalGraphicsDetector({
    write: sequence => process.stdout.write(sequence),
    onModeChanged: mode => {
      if (mode !== "kitty" && !mathImagesActive()) process.stdout.write(disposeHistoryImages(state));
      setInlineImageMode(mode);
    },
    onVideoChanged: support => setInlineVideoSupport(support),
  });
  // Attached videos stream through the daemon; commands never wait for a
  // reconnect. Over /ssh, ones already copied here play here (localvideo.ts).
  localVideo = new LocalVideo({
    deliver: event => { handleVideoEvent(event); },
    sendDaemon: command => { if (daemon.connected) daemon.send(command); },
    alias: () => daemon.remoteAlias ?? null,
    refFor: videoId => {
      const video = activeVideo();
      return video?.videoId === videoId ? video.source.video ?? null : null;
    },
  });
  setVideoPrefetcher(refs => localVideo?.prefetch(refs));
  configureVideoPlayer({
    send: command => {
      if (localVideo?.handle(command)) return;
      if (daemon.connected) daemon.send(command);
    },
    write: data => { process.stdout.write(data); },
    changed: () => scheduleRender(),
  });
  configureInlineImages({
    fetch: createPreviewFetcher({ getImage: request => daemon.getImage(request), remote: () => Boolean(daemon.remoteAlias) }),
    renderLocal: (base64, mediaType, request) => renderLocalPreview(base64, mediaType, request),
    // Over /ssh, previews drawn before are kept on disk: a restart draws them without the remote.
    disk: () => daemon.remoteAlias ? imagePreviewDiskFor(daemon.remoteAlias) : null,
    onChange: () => scheduleRender(),
  });
  configureMathImages({ onChange: () => scheduleRender() });
  terminalGraphicsDetector.start();

  function processInput(str: string): void {
    stallSpan("input", () => processInputNow(str));
  }

  function processInputNow(str: string): void {
    if (STALL_PROFILE) stallMark(`input ${JSON.stringify(str).slice(0, 40)}`);
    if (!running) return;
    const events = parseInput(str);
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      if (ev.type === "focus-in" || ev.type === "focus-out") {
        presence.focus(ev.type === "focus-in");
        continue;
      }
      if (ev.type !== "modifiers") presence.input();
      if (ev.type === "mouse") {
        // TerminalControlBuffer groups only identical wheel presses.
        handleMouse(ev, i + 1 < events.length && (ev.button === 64 || ev.button === 65));
      } else if (ev.type === "modifiers") {
        handleModifiers(ev);
      } else {
        if (state.routeNotices.length) state.routeNotices = [];
        handleKey(ev, events[i + 1]);
      }
      if (!running) break;
    }
    if (!running) cleanup();
  }

  process.stdin.on("data", (data: Buffer) => {
    hurryReconnect();
    terminalControlBuffer?.feed(data);
  });

  startWakeMonitor();
  startEventLoopLagMonitor();
  // Keep only the currently visible OpenAI view ready while idle, before the
  // daemon's five-minute parked-socket expiry. This never submits model work.
  standbyRefreshTimer = setInterval(maybePrewarmOpenAI, 4 * 60_000);
  standbyRefreshTimer.unref?.();
  scheduleDayRolloverRender();
  startupProfileMark("terminal_setup_done");

  process.stdout.on("resize", () => {
    preserveViewportAcrossResize(
      state,
      process.stdout.columns || 80,
      process.stdout.rows || 24,
    );
    invalidateFrame(state);
    invalidateHistoryImagePlacements(state);
    smoothScrollerFor(state)?.terminalReset();
    process.stdout.write(CELL_SIZE_QUERY);
    // Resize/expose repaints should not wait for the normal frame throttle:
    // the terminal may have just revealed stale cells from the previous window
    // geometry, so repaint the invalidated full frame immediately.
    renderImmediately();
  });

  // A route switch's saved conversation rides the SSH probe's first flight,
  // ahead of its bootstrap, instead of a round trip after it behind the sidebar.
  daemon.setSshProbeRequests(alias => {
    sshProbeConversationLoad = null;
    // A reconnect to the same host reloads what is open the usual way.
    if (alias === daemon.remoteAlias) return [];
    const convId = routeViews.forRoute(daemonRouteKey(alias)).focusedConversationId;
    if (!convId) return [];
    const command = daemon.conversationLoadCommand(convId, openingHistoryTurns(state.rows), openingViewport(state), openingBackfillTurns(state, convId));
    sshProbeConversationLoad = { alias, convId, reqId: command.reqId! };
    return [command];
  });

  // Match entering `/ssh <alias>` once startup is complete. Going through the
  // normal route-switch path keeps local fallback and all SSH status UI intact.
  applyTuiLaunchOptions(launchOptions, daemon);

  const initialRenderStartedAt = performance.now();
  render(state);
  startupProfileMark("initial_render_done", { renderMs: Math.round((performance.now() - initialRenderStartedAt) * 1000) / 1000 });
}

function cleanup(): void {
  running = false;
  updateMonitor?.stop();
  persistStartingStateOnce();
  clearRenderTimer();
  clearStreamTick();
  resetPrewarmer();
  clearReconnectTimer();
  if (standbyRefreshTimer) {
    clearInterval(standbyRefreshTimer);
    standbyRefreshTimer = null;
  }
  if (wakeTimer) clearInterval(wakeTimer);
  if (eventLoopLagTimer) {
    clearInterval(eventLoopLagTimer);
    eventLoopLagTimer = null;
  }
  terminalControlBuffer?.dispose();
  terminalControlBuffer = null;
  terminalClipboardClient?.dispose();
  terminalClipboardClient = null;
  remoteFileLinks?.cancel();
  daemon?.flushViewCaches();
  state.scratchpads.flushSync();
  const previousCount = state.routeDrafts.size;
  keepPendingPrompts(daemon?.unconfirmedBtwQuestions() ?? []);
  switchedDrafts.observePrompt(promptDrafts, state);
  if (state.routeDrafts.size !== previousCount) switchedDrafts.save();
  promptDrafts.flushSync();
  switchedDrafts.flushSync();
  resourcesShapes.flushSync();
  daemon?.disconnect();
  restoreTerminal();
  process.exit(0);
}

let startingStatePersisted = false;

function persistStartingStateOnce(): void {
  if (startingStatePersisted) return;
  try {
    saveTuiStartingState(captureTuiStartingState(state, routeViews, activeRouteKey));
    startingStatePersisted = true;
  } catch (error) {
    try {
      log("error", `tui: failed to save starting state: ${(error as Error).message}`);
    } catch {
      // Saving state must never prevent terminal restoration during shutdown.
    }
  }
}

process.on("exit", () => {
  persistStartingStateOnce();
  switchedDrafts.observePrompt(promptDrafts, state);
  promptDrafts.flushSync();
  switchedDrafts.flushSync();
  restoreTerminal();
});
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
process.on("SIGHUP", cleanup);
installFatalErrorHandlers({
  log: message => log("error", message),
  restoreTerminal,
  writeStderr: text => process.stderr.write(text),
  exit: code => process.exit(code),
  logPath: TUI_LOG_PATH,
});

main().catch((err) => {
  restoreTerminal();
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
