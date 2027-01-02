import { voiceIds, type VoiceClip, outstandingToolCallIds, type AIMessage, type Block, type FastMode } from "@exocortex/shared/messages";
/**
 * Client for connecting to exocortexd through a local socket or an SSH proxy.
 *
 * Both transports carry the same JSON-lines protocol.
 */

import { refusedVoiceClips } from "./voicedraft";
import { admitsPrompt } from "./send-receipt";
import { stallSpan } from "./stallprofile";
import { connect } from "net";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { StringDecoder } from "node:string_decoder";
import { homedir, hostname, userInfo } from "os";
import type { SidebarViewHint } from "@exocortex/shared/sidebar-first-page";
import type { ClientCapability, ClientHostInfo, Command, DaemonShutdownMode, Event, GoalAction, HistoryViewport, MoveSidebarItemsOptions, OpenAILoginMethod, ProviderProxyCommand, QueuedCommandInvocation, QueueTiming, QueueWaitTarget, TrimMode, SidebarItemRef, GetImageCommand, ImageDataEvent, ToolInstructionsEdit, UserMacro, WatchedDrawing } from "./protocol";
import type { ProviderId, ModelId, EffortLevel, ImageAttachment, TokenUsageSource } from "./messages";
import { socketPath, isWindows } from "@exocortex/shared/paths";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";
import type { ChronoRequest } from "./chronoschedule";
import { log } from "./log";
import type { UpdateStatus } from "@exocortex/shared/updatecheck";
import { BtwMutationReplay, isBtwMutation } from "./btw/replay";
import { shownPage } from "./shownentries";
import { HistoryCache, type AnchorFill } from "./history-cache";
import { btwRequestId, queueRequestId, restoreRequestId, turnRequestId, unqueueRequestId } from "./request-ids";
import { SidebarCache } from "./sidebar-cache";
import { LOCAL_TIMING, ViewCache, ViewCacheStore, viewCacheDir } from "./viewcache";
import { transcribeLocally } from "./local-transcription";
import { ClientExecutor, clientInstallId } from "@exocortex/shared/command-exec";
import {
  DEFAULT_SSH_PROBE_TIMEOUT_MS,
  appendSshStderr,
  probeSshProxyWithFallback,
  spawnSshProxy,
  sshStderrSuffix,
  validateSshAlias,
  type ProbedSshConnection,
  type SshProbeFallback,
  type SshProcess,
  type SpawnSshProcess,
} from "@exocortex/shared/ssh-transport";

const CLIENT_CAPABILITIES: ClientCapability[] = [
  "targeted-unwind",
  "sidebar-reorder-delta",
  "sidebar-state-patch",
  "history-block-pagination",
  "token-stats-on-demand",
  "sidebar-digest-sync",
  "update-status-push",
  "sidebar-incremental",
  "client-exec-alive",
  "history-folded-elision",
  "history-chat-ranges",
  "queue-image-reuse",
  "history-revisions",
  "history-push",
  "machine-resources",
  "scratchpad",
  "drawings-shown",
];

export type EventHandler = (event: Event) => void;

/** Startup profiling only: every protocol line this process writes or reads. */
export type WireTrace = (entry: { client: number; route: string; dir: "up" | "down"; type: string; reqId?: string; bytes: number }) => void;
let wireTrace: WireTrace | null = null;
let nextTraceClientId = 0;
export function setWireTrace(trace: WireTrace | null): void { wireTrace = trace; }
export type LlmCompleteCallback = (text: string) => void;
export type LlmErrorCallback = (message: string) => void;
export type TranscriptionCallback = (text: string) => void;
export type TranscriptionErrorCallback = (message: string) => void;

export interface ConnectResult {
  /** Commands that entered the offline queue before this socket became ready. */
  replayedCommands: Command[];
  /** The SSH readiness probe already requested the normal daemon bootstrap. */
  bootstrapAlreadyRequested?: boolean;
  /**
   * Release bootstrap events retained by an adopted SSH probe. Route switches
   * call this only after the TUI has reset old-endpoint state and lifted its
   * stale-event guard, so the remote tool registry cannot be discarded.
   */
  releaseBootstrapEvents?: () => void;
}

interface ClientTransport {
  write(data: string): unknown;
  end(): unknown;
  destroy(): unknown;
}

interface ActiveSshConnection {
  transport: ClientTransport;
  stderr: string;
  connected: boolean;
  intentionalClose: boolean;
  finished: boolean;
}

/** A link that answers mostly does so well within this. */
const LINK_CHECK_MS = 2_500;
/** Silent that long, it is asked again and given this many times as long: a busy daemon can freeze for 1-3 s on a healthy link. */
const LINK_RECHECK_FACTOR = 2;

export interface DaemonClientTransportOptions {
  spawnSshProcess?: SpawnSshProcess;
  /** A second, fresh connection to race a probe with (one riding a shared ControlMaster). */
  sshProbeFallback?: (alias: string, primary: SshProcess) => SshProbeFallback | null;
  /** Forget an alias's shared connection, dead or alive: the next one is fresh. */
  dropSshMaster?: (alias: string) => void;
  sshProbeTimeoutMs?: number;
  localHostname?: string;
  localTranscriptionConnectTimeoutMs?: number;
  localTranscriptionTimeoutMs?: number;
  /** Deadline from enqueueing ASR on the active route; reconnects do not reset it. */
  transcriptionTimeoutMs?: number;
  /** Maximum uploads per active-route ASR job, including its initial upload. */
  transcriptionMaxAttempts?: number;
}

type ReplayableQueueCommand = Extract<Command, { type: "queue_message" | "unqueue_message" }>;
type ReplayableUnwindCommand = Extract<Command, { type: "unwind_conversation" }>;
type ReplayableSendCommand =
  | (Extract<Command, { type: "send_message" }> & { reqId: string; acceptAck: true })
  | (Extract<Command, { type: "new_conversation" }> & { reqId: string; convId: string });
type ReplayableTranscriptionCommand = Extract<Command, { type: "transcribe_audio" }> & { reqId: string };
interface PendingTranscription {
  command: ReplayableTranscriptionCommand;
  sequence: number;
  attempts: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}
function isReplayableSend(command: Command): command is ReplayableSendCommand {
  if (command.type === "send_message") return command.acceptAck === true && typeof command.reqId === "string";
  // Only a client-reserved id makes a repeat of an atomic first prompt safe.
  return command.type === "new_conversation" && !!command.initialMessage && !!command.convId && !!command.reqId;
}

function replayableQueueCommandKey(command: Command): string | null {
  if (command.type === "queue_message" && command.queueId) return `enqueue:${command.queueId}`;
  if (command.type === "unqueue_message" && command.queueId) return `unqueue:${command.queueId}`;
  return null;
}

export class DaemonClient {
  // `socket` is kept as the transport field name because most client logic only
  // needs write/end/destroy. It is either a Unix socket or an SSH process facade.
  private socket: ClientTransport | null = null;
  // Negotiate per transport. A send first written to an older daemon must
  // still match its timestamp-only record if replayed after an upgrade.
  private readonly audioPeers = new WeakSet<ClientTransport>();
  // Until the first actual dispatch (possibly after sign-in or reconnect).
  // Thereafter the ordinary send receipt owns the bytes for retries.
  private readonly voiceUploads = new Map<string, VoiceClip>();

  get supportsNativeAudio(): boolean {
    return !!this.socket && this.audioPeers.has(this.socket);
  }

  stageVoiceClips(clips: VoiceClip[]): void {
    for (const clip of clips) this.voiceUploads.set(clip.id, clip);
  }

  /** Only IDs created on this connection can take its epoch. Retries keep the original command. */
  private readonly directSendPeers = new WeakMap<ClientTransport, string | undefined>();
  private activeSshConnection: ActiveSshConnection | null = null;
  private buffer = "";
  /** Socket and SSH reads split UTF-8 characters at arbitrary byte offsets. */
  private decoder = new StringDecoder("utf8");
  private readonly historyCache = new HistoryCache();
  private queueImages = new Map<string, string[]>();
  private queueResyncSettlements: Set<string> | null = null;
  private readonly sidebarCache = new SidebarCache(alias => `${viewCacheDir(alias)}.sidebar`);
  /** The local daemon's opened conversations. */
  private readonly localViewCache: ViewCache;
  /** Opened conversations kept on disk, per SSH alias (see viewcache.ts). */
  private readonly viewCaches = new Map<string, ViewCache>();
  private handler: EventHandler;
  private _connected = false;
  /** Keys of the attached drawings this connection's daemon was asked for. */
  private watchedDrawingKeys = "";
  /** Belongs to the live transport, even when a probe has already selected the next route. */
  private connectedViewCache: ViewCache | null = null;
  private socketPath: string;
  private onDisconnect: ((shutdownMode: DaemonShutdownMode | null) => void) | null = null;
  private announcedShutdownMode: DaemonShutdownMode | null = null;
  private intentionalDisconnect = false;
  // Commands issued while the daemon is unavailable are replayed on the next
  // successful connect so the TUI can keep accepting input during reconnect.
  private pendingCommands: Command[] = [];
  /**
   * Enqueue/unqueue mutations remain unresolved after socket.write(): the daemon
   * may disconnect before durably applying them or before its canonical response
   * reaches us. Stable queue ids make replay idempotent, so retain these commands
   * until a queue snapshot conclusively settles them.
   */
  private unresolvedQueueCommands = new Map<string, { command: ReplayableQueueCommand; sequence: number }>();
  /** Only a Stop carrying a durable id is safe to repeat after a lost acknowledgement. */
  private unresolvedStops = new Map<string, { command: Extract<Command, { type: "abort" }>; sequence: number }>();
  /** Ambiguous socket writes are retried with the same durable operation UUID. */
  private unresolvedUnwindCommands = new Map<string, { command: ReplayableUnwindCommand; sequence: number }>();
  /**
   * A prompt is not sent until the daemon answers it (ack, its user_message or
   * an error): a restart or a dropped link can take it before then. The daemon
   * takes a repeat of its reqId and startedAt as the same prompt (direct-send.ts),
   * so it is sent again on every reconnect until answered. Atomic first
   * prompts use the reserved conversation id and settle on conversation_created.
   */
  private unresolvedSendCommands = new Map<string, { command: ReplayableSendCommand; sequence: number; writes: number; conflictingEcho?: true }>();
  private readonly btwMutationReplay = new BtwMutationReplay();
  private returnedBtw?: (convId: string, query: string, reason: "refused" | "switch") => void;
  /** Original issuance order shared by connected-unresolved and offline commands. */
  private commandSequences = new WeakMap<Command, number>();
  private nextCommandSequence = 0;
  private llmCallbacks = new Map<string, { onSuccess: LlmCompleteCallback; onError?: LlmErrorCallback }>();
  // A switch retires the old transport before its asynchronous close event.
  private readonly switchedAway = new WeakSet<ClientTransport>();
  // A preview can time out before its error arrives. Only suppress our own late replies.
  private readonly imageRequestPrefix = `image_${randomUUID()}_`;
  private imageCallbacks = new Map<string, { resolve: (event: ImageDataEvent) => void; reject: (error: Error) => void }>();
  private transcriptionCallbacks = new Map<string, { onSuccess: TranscriptionCallback; onError?: TranscriptionErrorCallback }>();
  // Upload/ack is not completion. Recover ambiguous ASR requests after an
  // unexpected disconnect, but bound both audio retention and repeated uploads.
  private unresolvedTranscriptionCommands = new Map<string, PendingTranscription>();
  // Suppress stale replies only for this client's own voice requests.
  private readonly transcriptionRequestPrefix = `transcribe_${randomUUID()}_`;
  private localTranscriptions = new Set<AbortController>();
  private pendingConversationLoads = new Map<string, { convId: string; startedAt: number }>();
  private pendingConversationHistoryLoads = new Map<string, { convId: string; requestSource: "initial-backfill" | "viewport"; startedAt: number }>();
  private pendingToolOutputLoads = new Map<string, { convId: string; requested: number | null; startedAt: number }>();
  private nextReqId = 0;
  /** The last failed reconnect logged: a host gone for hours fails the same way thousands of times. */
  private loggedProbeFailure: string | null = null;
  /** Bytes have come from the daemon since the link was last doubted (checkLink). */
  private heardSinceCheck = true;
  private linkCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private updateRequests = new Map<string, (status: UpdateStatus) => void>();
  private readonly spawnSshProcess: SpawnSshProcess;
  private readonly sshProbeFallback: DaemonClientTransportOptions["sshProbeFallback"];
  private readonly dropSshMaster: DaemonClientTransportOptions["dropSshMaster"];
  private readonly sshProbeTimeoutMs: number;
  private readonly localHostname: string;
  private readonly localTranscriptionConnectTimeoutMs: number | undefined;
  private readonly localTranscriptionTimeoutMs: number | undefined;
  private readonly transcriptionTimeoutMs: number;
  private readonly transcriptionMaxAttempts: number;
  private sshAlias: string | null = null;
  private readonly traceClientId = ++nextTraceClientId;
  /** Runs client_bash commands from the SSH daemon on this machine, and reports them alive (client-exec-alive). */
  private readonly clientExecutor = new ClientExecutor(undefined, { onAlive: execIds => this.reportClientExecAlive(execIds) });
  private sshSwitchingTo: string | null = null;
  private sshSwitchGeneration = 0;
  private cancelSshProbe: ((reason: string) => void) | null = null;
  private pendingSshConnection: (ProbedSshConnection & { alias: string }) | null = null;
  /** What the sidebar will draw first on a route (null: local), for the bootstrap's first page. */
  private sidebarViewHint: ((alias: string | null) => SidebarViewHint | null) | null = null;
  /** Scratchpad contents held (by hash), told to each daemon so its bootstrap leaves them out. */
  private scratchpadHashes: (() => string[]) | null = null;
  /** sidebar-incremental: the bootstrap's first page until the rest completes it. */
  private sidebarFirstPage: Extract<Event, { type: "conversations_list" }> | null = null;
  /** Requests to send in an SSH probe's first flight, ahead of its bootstrap ping. */
  private sshProbeRequests: ((alias: string) => Command[]) | null = null;

  constructor(
    handler: EventHandler,
    overrideSocketPath?: string,
    private readonly performanceProfilingEnabled = PERFORMANCE_PROFILING_ENABLED,
    transportOptions: DaemonClientTransportOptions = {},
  ) {
    this.handler = handler;
    this.socketPath = overrideSocketPath ?? socketPath();
    // Another daemon's conversations do not belong in this instance's directory.
    this.localViewCache = new ViewCache(new ViewCacheStore(overrideSocketPath === undefined ? viewCacheDir(null) : null), LOCAL_TIMING);
    this.spawnSshProcess = transportOptions.spawnSshProcess ?? spawnSshProxy;
    this.sshProbeFallback = transportOptions.sshProbeFallback;
    this.dropSshMaster = transportOptions.dropSshMaster;
    this.sshProbeTimeoutMs = transportOptions.sshProbeTimeoutMs ?? DEFAULT_SSH_PROBE_TIMEOUT_MS;
    this.localHostname = transportOptions.localHostname ?? hostname();
    this.localTranscriptionConnectTimeoutMs = transportOptions.localTranscriptionConnectTimeoutMs;
    this.localTranscriptionTimeoutMs = transportOptions.localTranscriptionTimeoutMs;
    this.transcriptionTimeoutMs = transportOptions.transcriptionTimeoutMs ?? 120_000;
    this.transcriptionMaxAttempts = transportOptions.transcriptionMaxAttempts ?? 3;
  }

  get connected(): boolean { return this._connected; }
  get remoteAlias(): string | null { return this.sshAlias; }

  /** The current route's cache of opened conversations. */
  get viewCache(): ViewCache {
    return this.sshAlias ? this.viewCacheFor(this.sshAlias) : this.localViewCache;
  }

  private viewCacheFor(alias: string): ViewCache {
    let cache = this.viewCaches.get(alias);
    if (!cache) {
      cache = new ViewCache(new ViewCacheStore(viewCacheDir(alias)));
      cache.setContext(this.viewCacheContext);
      this.viewCaches.set(alias, cache);
    }
    return cache;
  }

  private viewCacheContext: Parameters<ViewCache["setContext"]>[0] = null;

  /** On exit: copies kept current by pushes are written lazily; write them now. */
  flushViewCaches(): void {
    for (const cache of [this.localViewCache, ...this.viewCaches.values()]) cache.store.flushSync();
    this.sidebarCache.flushSync();
  }

  /** What the view caches need to know about the screen (see ViewCacheContext). */
  setViewCacheContext(context: Parameters<ViewCache["setContext"]>[0]): void {
    this.viewCacheContext = context;
    this.localViewCache.setContext(context);
    for (const cache of this.viewCaches.values()) cache.setContext(context);
  }

  async connect(): Promise<ConnectResult> {
    this.historyCache.resetPending();
    this.queueImages.clear();
    this.queueResyncSettlements = null;
    this.sidebarFirstPage = null;
    this.intentionalDisconnect = false;
    this.announcedShutdownMode = null;
    this.buffer = "";
    this.decoder = new StringDecoder("utf8");
    const result = await (this.sshAlias ? this.connectSsh(this.sshAlias) : this.connectLocal());
    // A write made during setup can lose the socket before the caller's
    // reconnect loop resumes. That loop ignores concurrent loss callbacks.
    if (!this._connected) throw new Error("Daemon connection closed during setup.");
    return result;
  }

  private async connectLocal(): Promise<ConnectResult> {
    return new Promise((resolve, reject) => {
      // Named pipes on Windows don't exist as files — skip the filesystem check
      if (!isWindows && !existsSync(this.socketPath)) {
        reject(this.socketMissingError());
        return;
      }

      const socket = connect(this.socketPath);
      // Keep the in-flight transport addressable so a local /ssh route switch
      // can cancel it before net.Socket emits connect.
      this.socket = socket;
      let resolved = false;
      // The socket listeners live for the whole session. Release the promise
      // (and its replayed uploads) as soon as this attempt settles.
      let opening: { resolve: typeof resolve; reject: typeof reject } | null = { resolve, reject };
      const fail = (error: Error) => {
        opening?.reject(error);
        opening = null;
      };

      socket.once("connect", () => {
        if (!opening || this.socket !== socket || this.sshAlias || this.intentionalDisconnect) {
          fail(new Error("Local daemon connection was superseded by another route."));
          socket.destroy();
          return;
        }
        const ready = opening;
        opening = null;
        this._connected = true;
        this.watchedDrawingKeys = "";
        resolved = true;
        const sidebarView = this.sidebarViewHint?.(null);
        this.writeCommand({ type: "client_capabilities", capabilities: CLIENT_CAPABILITIES, localTerminal: true, ...(sidebarView ? { sidebarView } : {}), ...this.scratchpadHashesField() });
        this.connectedViewCache = this.localViewCache;
        this.connectedViewCache.connected(command => this.writeCommand(command), id => this.historyCache.release(id));
        // Report the queue state atomically with the flush. Input can enqueue a
        // command while the socket attempt is still in flight, so a pre-connect
        // queue snapshot would already be stale here.
        const replayedCommands = this.flushPendingCommands();
        ready.resolve({ replayedCommands });
      });
      socket.on("data", (data) => {
        if (this.socket === socket && this._connected) this.onData(data);
      });
      socket.on("close", () => {
        this.handleSocketClose(socket, resolved);
        fail(new Error("Local daemon connection closed before it became ready."));
      });
      socket.on("error", (err) => {
        if (this.socket === socket) this._connected = false;
        if (!resolved) {
          const code = (err as NodeJS.ErrnoException).code;
          if (isWindows && (code === "ENOENT" || code === "ECONNREFUSED")) {
            fail(this.socketMissingError());
          } else {
            fail(new Error(`Failed to connect: ${err.message}`));
          }
        }
      });
    });
  }

  /**
   * Capabilities written ahead of the probe ping that requests the bootstrap,
   * with a digest of the sidebar held for this host, from this process or the
   * last; the view asks for what it draws first unless it is there. The client host
   * is attached only once the connection is adopted.
   */
  private probeCapabilities(alias: string): Command {
    const sidebarView = this.sidebarCache.holds(alias) ? null : this.sidebarViewHint?.(alias);
    const sidebarDigest = this.sidebarCache.beginSync(alias);
    return {
      type: "client_capabilities",
      capabilities: CLIENT_CAPABILITIES,
      ...(sidebarDigest ? { sidebarDigest } : {}),
      ...(sidebarView ? { sidebarView } : {}),
      ...this.scratchpadHashesField(),
    };
  }

  private scratchpadHashesField(): { scratchpadHashes?: string[] } {
    const hashes = this.scratchpadHashes?.() ?? [];
    return hashes.length > 0 ? { scratchpadHashes: hashes } : {};
  }

  /**
   * What the sidebar draws first on a route, sent with the capabilities so the
   * daemon's bootstrap opens with just that part of the conversation list.
   */
  setSidebarViewHint(hint: ((alias: string | null) => SidebarViewHint | null) | null): void {
    this.sidebarViewHint = hint;
  }

  /** The scratchpad hashes the TUI holds, sent with the capabilities of every connection. */
  setScratchpadHashes(hashes: (() => string[]) | null): void {
    this.scratchpadHashes = hashes;
  }

  /**
   * A first page is delivered as is (marked partial) and kept; the rest is
   * delivered as the whole list rebuilt from both. Null: a rest without its
   * page, which the caller answers by asking for the full list.
   */
  private assembleConversationsList(event: Extract<Event, { type: "conversations_list" }>): Extract<Event, { type: "conversations_list" }> | null {
    if (event.sidebarPartial) {
      this.sidebarFirstPage = event;
      return event;
    }
    if (!event.sidebarRest) {
      this.sidebarFirstPage = null;
      return event;
    }
    const first = this.sidebarFirstPage;
    this.sidebarFirstPage = null;
    if (!first) return null;
    return {
      type: "conversations_list",
      conversations: [...first.conversations, ...event.conversations],
      folders: first.folders ?? [],
    };
  }

  /** Capabilities plus any first-flight requests, ahead of the probe's bootstrap ping. */
  private probePreamble(alias: string): Command[] {
    const cache = this.viewCacheFor(alias);
    // Its open is kept like any other once answered.
    const requests = (this.sshProbeRequests?.(alias) ?? []).map(request => request.type === "load_conversation" ? cache.prepare(request) : request);
    for (const request of requests) cache.sent(request);
    if (wireTrace) for (const request of requests) this.traceWire("up", request, JSON.stringify(request).length + 1, alias);
    return [this.probeCapabilities(alias), ...requests];
  }

  /**
   * Requests that ride an SSH probe's first flight, before its bootstrap ping,
   * so their answers don't wait a round trip after it or behind the sidebar.
   * They are answered on the probed connection and delivered once it is adopted.
   */
  setSshProbeRequests(requests: ((alias: string) => Command[]) | null): void {
    this.sshProbeRequests = requests;
  }

  private async probeSshReconnect(alias: string): Promise<{ connection: ProbedSshConnection; transport: ClientTransport }> {
    const probe = probeSshProxyWithFallback(alias, {
      spawnProcess: this.spawnSshProcess,
      timeoutMs: this.sshProbeTimeoutMs,
      preamble: this.probePreamble(alias),
      retainPong: true,
      fallback: primary => this.sshProbeFallback?.(alias, primary) ?? null,
    });
    // Keep even an unauthenticated attempt cancellable by disconnect/route
    // switches. Spawning ssh is not readiness: never flush the offline queue
    // until a correlated pong proves the remote daemon is reachable.
    const transport: ClientTransport = {
      write: () => {},
      end: () => probe.cancel("SSH connection attempt cancelled"),
      destroy: () => probe.cancel("SSH connection attempt cancelled"),
    };
    this.socket = transport;
    this._connected = false;
    try {
      return { connection: await probe.promise, transport };
    } catch (error) {
      if (this.socket === transport && this.sshAlias === alias && !this.intentionalDisconnect) {
        const message = `Could not connect through SSH alias ${alias}: ${error instanceof Error ? error.message : String(error)}`;
        if (message !== this.loggedProbeFailure) log("warn", `ssh transport: ${message} (retrying; the same failure is not logged again)`);
        this.loggedProbeFailure = message;
        // The established transport already reported the outage. Automatic
        // retries update route state, not conversation history; DNS/timeout
        // failures can continue indefinitely while a laptop is offline.
        this.handler({ ...this.currentRouteStatus("failed", message), silent: true });
      }
      this.handleSocketClose(transport, false);
      throw error;
    }
  }

  private async connectSsh(alias: string): Promise<ConnectResult> {
    let probed: ProbedSshConnection;
    if (this.pendingSshConnection?.alias === alias) {
      probed = this.pendingSshConnection;
      this.pendingSshConnection = null;
    } else {
      const { connection, transport } = await this.probeSshReconnect(alias);
      // Check ownership after the last await. A new attempt for this same
      // alias may already own the offline queue when this one resumes.
      if (this.socket !== transport || this.sshAlias !== alias || this.intentionalDisconnect) {
        try { connection.process.kill(); } catch { /* already gone */ }
        this.handleSocketClose(transport, false);
        throw new Error("SSH route was superseded");
      }
      probed = connection;
    }
    return new Promise((resolve, reject) => {
      const process = probed.process;
      // Like the local socket, the SSH listeners outlive setup. Do not let
      // them retain the promise and every upload in its replay list.
      let opening: { resolve: typeof resolve; reject: typeof reject } | null = { resolve, reject };

      let active!: ActiveSshConnection;
      const transport: ClientTransport = {
        write: data => {
          try { return process.stdin.write(data); }
          catch (error) {
            finish(`SSH stdin error: ${error instanceof Error ? error.message : String(error)}`);
            return false;
          }
        },
        end: () => {
          try { process.stdin.end(); } catch { /* already closed */ }
          try { process.kill(); } catch { /* already gone */ }
        },
        destroy: () => {
          try { process.kill(); } catch { /* already gone */ }
        },
      };
      active = {
        transport,
        stderr: probed.stderr,
        connected: false,
        intentionalClose: false,
        finished: false,
      };
      this.socket = transport;
      this.activeSshConnection = active;

      const finish = (reason: string) => {
        if (active.finished) return;
        active.finished = true;
        const wasCurrent = this.socket === transport;
        if (wasCurrent) this._connected = false;
        if (wasCurrent && !active.intentionalClose) {
          const message = active.connected
            ? `SSH connection to ${alias} was lost: ${reason}${sshStderrSuffix(active.stderr)}`
            : `Could not connect through SSH alias ${alias}: ${reason}${sshStderrSuffix(active.stderr)}`;
          this.handler({
            type: "ssh_status",
            mode: "remote",
            state: "failed",
            alias,
            switched: false,
            message,
          });
        }
        try { process.kill(); } catch { /* already gone */ }
        this.handleSocketClose(transport, active.connected);
        opening?.reject(new Error(
          `Could not connect through SSH alias ${alias}: ${reason}${sshStderrSuffix(active.stderr)}`,
        ));
        opening = null;
      };

      process.stderr.on("data", chunk => {
        active.stderr = appendSshStderr(active.stderr, chunk);
      });
      process.stdout.on("data", chunk => {
        if (!active.finished && this.socket === transport && this._connected) this.onData(chunk);
      });
      // Adding a data listener normally resumes a Readable. Keep an adopted
      // probe paused until the reconnect continuation explicitly clears
      // route-switch suppression in main.ts. A microtask is not sufficient here:
      // connect()'s nested promise continuations may run after that microtask.
      process.stdout.pause();
      process.stderr.resume();
      let bootstrapEventsReleased = false;
      const releaseBootstrapEvents = () => {
        if (bootstrapEventsReleased) return;
        bootstrapEventsReleased = true;
        const buffered = probed.bufferedStdout;
        probed.bufferedStdout = Buffer.alloc(0);
        if (active.finished || this.socket !== transport || !this._connected) return;
        if (buffered.length) this.onData(buffered);
        process.stdout.resume();
      };
      const activate = () => {
        if (active.finished) return;
        if (this.sshAlias !== alias || this.intentionalDisconnect) {
          active.intentionalClose = true;
          finish("SSH route was superseded");
          try { process.kill(); } catch { /* already gone */ }
          return;
        }
        this._connected = true;
        this.watchedDrawingKeys = "";
        this.loggedProbeFailure = null;
        this.handler(this.connectedRouteStatus(false, true));
        this.writeCommand({ type: "client_capabilities", capabilities: CLIENT_CAPABILITIES, clientHost: this.clientHostInfo() });
        if (active.finished) return;
        this.connectedViewCache = this.viewCacheFor(alias);
        this.connectedViewCache.connected(command => this.writeCommand(command), id => this.historyCache.release(id));
        const replayedCommands = this.flushPendingCommands();
        if (active.finished) return;
        active.connected = true;
        opening?.resolve({
          replayedCommands,
          bootstrapAlreadyRequested: true,
          releaseBootstrapEvents,
        });
        opening = null;
      };
      process.once("error", error => finish(error.message));
      process.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
        const result = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
        finish(`SSH proxy closed (${result})`);
      });
      process.stdin.on("error", error => finish(`SSH stdin error: ${error.message}`));
      const handoffError = probed.takeHandoffError();
      if (handoffError !== null) finish(handoffError);
      else activate();
    });
  }

  onBtwQuestionReturned(handler: (convId: string, query: string, reason: "refused" | "switch") => void): void {
    this.returnedBtw = handler;
  }

  onConnectionLost(handler: (shutdownMode: DaemonShutdownMode | null) => void): void {
    this.onDisconnect = handler;
  }

  private retireConnection(): void {
    this._connected = false;
    this.connectedViewCache?.disconnected();
    this.connectedViewCache = null;
    this.clientExecutor.cancelAll();
    if (this.linkCheckTimer) clearTimeout(this.linkCheckTimer);
    this.linkCheckTimer = null;
    this.clearUpdateRequests();
    // Preview requests die with their daemon. The preview cache retries them.
    for (const callbacks of this.imageCallbacks.values()) callbacks.reject(new Error("image request interrupted: daemon disconnected"));
    this.imageCallbacks.clear();
  }

  private handleSocketClose(socket: ClientTransport, connected: boolean): void {
    const wasCurrentSocket = this.socket === socket;
    const shutdownMode = wasCurrentSocket ? this.announcedShutdownMode : null;
    if (wasCurrentSocket) {
      // Requests issued on switched status already belong to the next route.
      if (!this.switchedAway.has(socket)) this.retireConnection();
      this.socket = null;
      if (this.activeSshConnection?.transport === socket) {
        this.activeSshConnection = null;
        this.sidebarCache.save();
      }
      this.buffer = "";
      this.decoder = new StringDecoder("utf8");
      this.announcedShutdownMode = null;
    }
    if (connected && wasCurrentSocket && !this.intentionalDisconnect) this.onDisconnect?.(shutdownMode);
  }

  disconnect(): void {
    this.retireConnection();
    this.cancelTranscriptions();
    this.intentionalDisconnect = true;
    this.abortPendingSshSwitch("TUI disconnected");
    this.discardPendingSshConnection();
    if (this.activeSshConnection) this.activeSshConnection.intentionalClose = true;
    this.socket?.end();
    this.socket?.destroy();
    this.socket = null;
    this.activeSshConnection = null;
    this.buffer = "";
    this.decoder = new StringDecoder("utf8");
    this.announcedShutdownMode = null;
  }

  send(command: Command): void {
    if (this.voiceUploads.size) {
      const prompt = command.type === "new_conversation" ? command.initialMessage
        : command.type === "send_message" || command.type === "queue_message" ? command : null;
      if (prompt) {
        for (const id of voiceIds(prompt.text)) {
          const clip = this.voiceUploads.get(id);
          if (clip) {
            (prompt.voiceClips ??= []).push(clip);
            this.voiceUploads.delete(id);
          }
        }
      }
    }
    const sequence = ++this.nextCommandSequence;
    this.commandSequences.set(command, sequence);
    const queueCommandKey = replayableQueueCommandKey(command);
    if (queueCommandKey) {
      this.unresolvedQueueCommands.set(queueCommandKey, { command: command as ReplayableQueueCommand, sequence });
    }
    if (command.type === "abort" && command.expectedTurnId && command.reqId) {
      this.unresolvedStops.set(command.reqId, { command, sequence });
    }
    if (command.type === "unwind_conversation" && command.reqId) {
      this.unresolvedUnwindCommands.set(command.reqId, { command, sequence });
    }
    if (isReplayableSend(command)) this.unresolvedSendCommands.set(command.reqId, { command, sequence, writes: 0 });
    if (command.type === "transcribe_audio" && command.reqId
        && this.transcriptionCallbacks.has(command.reqId)
        && !this.unresolvedTranscriptionCommands.has(command.reqId)) {
      const reqId = command.reqId;
      const timer = setTimeout(() => {
        this.failTranscription(reqId, "Voice transcription timed out. Try again.");
      }, this.transcriptionTimeoutMs);
      timer.unref();
      this.unresolvedTranscriptionCommands.set(reqId, {
        command: { ...command, reqId }, sequence, attempts: 0,
        expiresAt: Date.now() + this.transcriptionTimeoutMs, timer,
      });
    }
    if (isBtwMutation(command)) this.btwMutationReplay.record(command, sequence);
    if (!this.socket || !this._connected) {
      this.pendingCommands.push(command);
      return;
    }
    this.writeCommand(command);
  }

  // ── Convenience methods ─────────────────────────────────────────

  setConversationDefaults(defaults: import("@exocortex/shared/config").ConversationDefaults): void {
    this.sendConversationDefaultsMutation({ type: "set_conversation_defaults", defaults });
  }

  resetConversationDefaults(): void {
    this.sendConversationDefaultsMutation({ type: "reset_conversation_defaults" });
  }

  /** Host-scoped settings must never be queued and later sent to another endpoint. */
  private sendConversationDefaultsMutation(
    command: Extract<Command, { type: "set_conversation_defaults" | "reset_conversation_defaults" }>,
  ): void {
    if (!this.socket || !this._connected) {
      this.handler({ type: "error", message: "Connect to a daemon before changing conversation defaults." });
      return;
    }
    this.send({ ...command, reqId: `defaults_${randomUUID()}` });
  }

  /** Returns the request id the confirmation or error will carry, or null when offline. */
  saveUserMacro(macro: UserMacro, create: boolean): string | null {
    return this.sendUserMacroMutation({ type: "save_user_macro", macro, create });
  }

  deleteUserMacro(name: string): string | null {
    return this.sendUserMacroMutation({ type: "delete_user_macro", name });
  }

  /** Like defaults, macros belong to one host: never queue them for a later endpoint. */
  private sendUserMacroMutation(
    command: Extract<Command, { type: "save_user_macro" | "delete_user_macro" }>,
  ): string | null {
    // Offline, the TUI's macro store keeps the change until it can check it.
    if (!this.socket || !this._connected) return null;
    const reqId = `macro_${randomUUID()}`;
    this.send({ ...command, reqId });
    return reqId;
  }

  createConversation(
    provider?: ProviderId,
    model?: import("./protocol").ModelId,
    title?: string,
    effort?: EffortLevel,
    fastMode?: FastMode,
    initialMessage?: { text: string; startedAt: number; images?: ImageAttachment[] },
    folderId?: string | null,
    goalObjective?: string,
    convId?: string,
    titleContext?: string,
    goalMaxTimeMs?: number,
  ): void {
    this.send({
      type: "new_conversation",
      // A creation that carries the first message starts a turn; its errors
      // must be attributable to the optimistic response it shows.
      ...(initialMessage ? { reqId: turnRequestId(initialMessage.startedAt, ++this.nextReqId) } : {}),
      ...(convId ? { convId } : {}),
      provider, model, title, titleContext, effort, fastMode, initialMessage, folderId,
      goalObjective, goalMaxTimeMs,
    });
  }

  subscribe(convId: string): void {
    this.send({ type: "subscribe", convId });
  }

  unsubscribe(convId: string): void {
    this.send({ type: "unsubscribe", convId });
  }

  /** The matching response is retired before it reaches the event handler. */
  hasUnresolvedCreation(convId: string): boolean {
    for (const { command } of this.unresolvedSendCommands.values()) {
      if (command.type === "new_conversation" && command.convId === convId) return true;
    }
    return false;
  }

  /** A slow admission is still replayable even after the UI's fallback timeout. */
  hasUnresolvedSend(convId: string, startedAt: number): boolean {
    for (const { command } of this.unresolvedSendCommands.values()) {
      if (command.type === "send_message" && command.convId === convId && command.startedAt === startedAt) return true;
    }
    return false;
  }

  sendMessage(convId: string, text: string, startedAt: number, images?: ImageAttachment[], replyTo?: string): string | undefined {
    const directSendId = this.socket && this.directSendPeers.has(this.socket) ? crypto.randomUUID() : undefined;
    const deliveryEpoch = this.socket && directSendId && this.directSendPeers.get(this.socket);
    this.send({ type: "send_message", ...(directSendId ? { directSendId } : {}), ...(deliveryEpoch ? { deliveryEpoch } : {}), reqId: turnRequestId(startedAt, ++this.nextReqId, directSendId), convId, text, startedAt, images: images?.length ? images : undefined, ...(replyTo ? { replyTo } : {}), acceptAck: true });
    return directSendId;
  }

  replayConversation(convId: string, startedAt: number, expectedLastUser?: ReplayableUnwindCommand["expectedLastUser"]): void {
    this.send({ type: "replay_conversation", reqId: turnRequestId(startedAt, ++this.nextReqId), convId, startedAt, expectedLastUser });
  }

  compactConversation(convId: string, startedAt: number, expectedLastUser?: ReplayableUnwindCommand["expectedLastUser"]): void {
    this.send({ type: "compact_conversation", reqId: turnRequestId(startedAt, ++this.nextReqId), convId, startedAt, expectedLastUser });
  }

  /** For manual recall when a switch or exit ends transport replay. */
  *unconfirmedBtwQuestions() {
    for (const { command } of this.btwMutationReplay.values()) {
      if (command.type !== "btw_close") yield { convId: command.convId, query: command.query };
    }
  }

  pendingBtwQuestion(convId: string) {
    return this.btwMutationReplay.pendingQuestion(convId);
  }

  startBtw(convId: string, sessionId: string, query: string, startedAt: number): void {
    this.send({ type: "btw_query", requireAbsent: true, reqId: btwRequestId("query", sessionId), convId, sessionId, query, startedAt });
  }

  followupBtw(convId: string, sessionId: string, turnId: string, query: string, startedAt: number, expectedTurnId?: string): void {
    this.send({ type: "btw_followup", reqId: btwRequestId("followup", sessionId, turnId), convId, sessionId, turnId, query, startedAt,
      ...(expectedTurnId ? { expectedTurnId } : {}) });
  }

  closeBtw(convId: string, sessionId?: string, expectedTurnId?: string): void {
    this.send({ type: "btw_close", reqId: btwRequestId("close", sessionId, expectedTurnId), convId, sessionId,
      ...(expectedTurnId ? { expectedTurnId } : {}) });
  }

  ping(): void {
    this.send({ type: "ping" });
  }

  /** Read-only and never queued/replayed across endpoints. */
  requestUpdateStatus(timeoutMs = 25_000): Promise<UpdateStatus> {
    if (!this.socket || !this._connected) return Promise.resolve("unknown");
    const reqId = `update_${randomUUID()}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => finish("unknown"), timeoutMs);
      timer.unref();
      const finish = (status: UpdateStatus) => {
        clearTimeout(timer);
        this.updateRequests.delete(reqId);
        resolve(status);
      };
      this.updateRequests.set(reqId, finish);
      try {
        const line = JSON.stringify({ type: "ping", reqId, updateStatusOnly: true }) + "\n";
        this.socket!.write(line);
        this.traceWire("up", { type: "ping:updateStatusOnly", reqId }, line.length);
      } catch { finish("unknown"); }
    });
  }

  /**
   * This machine slept, so the SSH connection may be dead without anyone
   * knowing until its keepalive gives up (up to 45 s). Ask for a sign of life,
   * twice; without one the connection is dropped, its shared master too, and
   * the ordinary reconnect makes a fresh one.
   */
  checkLink(timeoutMs = LINK_CHECK_MS): void {
    const { socket, sshAlias } = this;
    if (!sshAlias || !socket || !this._connected || this.linkCheckTimer) return;
    this.heardSinceCheck = false;
    const ask = (waitMs: number, silent: () => void) => {
      this.linkCheckTimer = setTimeout(() => {
        this.linkCheckTimer = null;
        if (!this.heardSinceCheck && this.socket === socket) silent();
      }, waitMs);
      this.linkCheckTimer.unref?.();
      void this.requestUpdateStatus(waitMs);
    };
    ask(timeoutMs, () => ask(timeoutMs * LINK_RECHECK_FACTOR, () => {
      log("info", `ssh transport: no answer from ${sshAlias} after waking; reconnecting`);
      this.dropSshMaster?.(sshAlias);
      socket.destroy();
    }));
  }

  private clearUpdateRequests(): void {
    for (const finish of this.updateRequests.values()) finish("unknown");
  }

  /**
   * Ephemeral filesystem lookup for prompt completion. Unlike user mutations,
   * this must never be queued across a route switch: a request intended for an
   * SSH daemon must not be replayed later against the local host.
   */
  requestPathDirectory(directory: string, prefix: string): string | null {
    if (!this.socket || !this._connected) return null;
    const reqId = `path_${++this.nextReqId}_${Date.now()}`;
    this.writeCommand({ type: "list_path_directory", reqId, directory, prefix });
    return reqId;
  }

  /** File opens are ephemeral and must never be queued onto another route. */
  requestFileLink(convId: string, target: string): string | null {
    if (!this.sshAlias || !this.socket || !this._connected) return null;
    const reqId = `file_link_${++this.nextReqId}_${Date.now()}`;
    try {
      this.writeCommand({ type: "resolve_file_link", reqId, convId, target });
      return reqId;
    } catch { return null; }
  }

  ssh(action: "connect" | "status" | "cancel", alias?: string): void {
    switch (action) {
      case "status":
        this.handler(this.connectedRouteStatus(false));
        return;
      case "cancel":
        this.cancelSshRouteSwitch();
        return;
      case "connect":
        void this.switchToSshAlias(alias ?? "");
        return;
    }
  }

  private connectedRouteStatus(switched: boolean, silent = false): Extract<Event, { type: "ssh_status" }> {
    if (this.sshAlias) {
      return {
        type: "ssh_status",
        mode: "remote",
        state: "connected",
        alias: this.sshAlias,
        switched,
        ...(silent ? { silent: true } : {}),
        message: `Connected daemon: SSH alias ${this.sshAlias} (remote Exocortex daemon).`,
      };
    }
    return {
      type: "ssh_status",
      mode: "local",
      state: "connected",
      switched,
      ...(silent ? { silent: true } : {}),
      message: `Connected daemon: local ${this.localHostname} (socket ${this.socketPath}).`,
    };
  }

  private currentRouteStatus(
    state: "switching" | "failed",
    message: string,
  ): Extract<Event, { type: "ssh_status" }> {
    return {
      type: "ssh_status",
      mode: this.sshAlias ? "remote" : "local",
      state,
      ...(this.sshAlias ? { alias: this.sshAlias } : {}),
      switched: false,
      message,
    };
  }

  private async switchToSshAlias(alias: string): Promise<void> {
    const validationError = validateSshAlias(alias);
    if (validationError) {
      this.handler(this.currentRouteStatus("failed", validationError));
      return;
    }
    if (this.sshSwitchingTo) {
      this.handler(this.currentRouteStatus(
        "failed",
        `Already switching to SSH alias ${this.sshSwitchingTo}.`,
      ));
      return;
    }
    if (alias === this.sshAlias) {
      this.handler(this.connectedRouteStatus(false));
      return;
    }

    const generation = ++this.sshSwitchGeneration;
    this.sshSwitchingTo = alias;
    this.handler(this.currentRouteStatus(
      "switching",
      `Connecting to remote Exocortex daemon through SSH alias ${alias}…`,
    ));

    wireTrace?.({ client: this.traceClientId, route: `ssh:${alias}`, dir: "up", type: "ssh_probe_spawn", bytes: 0 });
    const probe = probeSshProxyWithFallback(alias, {
      spawnProcess: this.spawnSshProcess,
      timeoutMs: this.sshProbeTimeoutMs,
      preamble: this.probePreamble(alias),
      retainPong: true,
      fallback: primary => this.sshProbeFallback?.(alias, primary) ?? null,
    });
    this.cancelSshProbe = probe.cancel;
    try {
      const connection = await probe.promise;
      wireTrace?.({ client: this.traceClientId, route: `ssh:${alias}`, dir: "down", type: "ssh_probe_pong", bytes: connection.bufferedStdout.length });
      if (generation !== this.sshSwitchGeneration || this.sshSwitchingTo !== alias) {
        try { connection.process.kill(); } catch { /* already gone */ }
        return;
      }
      this.discardPendingSshConnection();
      this.pendingSshConnection = { ...connection, alias };
    } catch (error) {
      if (generation !== this.sshSwitchGeneration) return;
      this.cancelSshProbe = null;
      this.sshSwitchingTo = null;
      const message = `Could not connect through SSH alias ${alias}: ${error instanceof Error ? error.message : String(error)}`;
      log("warn", `ssh transport: ${message}`);
      this.handler(this.currentRouteStatus("failed", message));
      return;
    }

    if (generation !== this.sshSwitchGeneration || this.sshSwitchingTo !== alias) {
      this.discardPendingSshConnection();
      return;
    }
    this.cancelSshProbe = null;
    this.sshSwitchingTo = null;
    this.leaveEndpoint();
    this.sshAlias = alias;
    this.historyCache.clear();
    log("info", `ssh transport: selected remote daemon via ${alias}`);
    this.handler(this.connectedRouteStatus(true));
    this.closeCurrentTransportForRouteSwitch();
  }

  private cancelSshRouteSwitch(): void {
    if (this.sshSwitchingTo) {
      const pending = this.sshSwitchingTo;
      this.abortPendingSshSwitch(`SSH switch to ${pending} cancelled.`);
      const status = this.connectedRouteStatus(false);
      this.handler({
        ...status,
        message: `SSH switch to ${pending} cancelled. ${status.message}`,
      });
      return;
    }
    if (!this.sshAlias) {
      this.handler(this.connectedRouteStatus(false));
      return;
    }

    const previous = this.sshAlias;
    this.leaveEndpoint();
    this.sshAlias = null;
    this.historyCache.clear();
    this.discardPendingSshConnection();
    log("info", `ssh transport: cancelled remote route ${previous}; using local daemon`);
    this.handler({
      ...this.connectedRouteStatus(true),
      message: `SSH connection to ${previous} cancelled. ${this.connectedRouteStatus(false).message}`,
    });
    this.closeCurrentTransportForRouteSwitch();
  }

  private abortPendingSshSwitch(reason: string): void {
    if (!this.sshSwitchingTo && !this.cancelSshProbe) return;
    this.sshSwitchGeneration += 1;
    this.sshSwitchingTo = null;
    const cancel = this.cancelSshProbe;
    this.cancelSshProbe = null;
    cancel?.(reason);
  }

  private discardPendingSshConnection(): void {
    const pending = this.pendingSshConnection;
    this.pendingSshConnection = null;
    if (!pending) return;
    try { pending.process.kill(); } catch { /* already gone */ }
  }

  /**
   * Offline and ambiguous commands were issued against the endpoint being left:
   * their conversation/queue/BTW ids belong to that daemon. Like host-scoped
   * defaults and path lookups, they must never be replayed on another route.
   * The switched status that follows makes main.ts reset the optimistic UI
   * these commands created. Commands issued after that target the new route.
   */
  private leaveEndpoint(): void {
    // Keep the socket for its close callback, but stop accepting its frames
    // and queue any new commands before announcing the switch.
    if (this.socket) this.switchedAway.add(this.socket);
    this.retireConnection();
    this.cancelTranscriptions();
    const dropped = this.pendingCommands.length + this.unresolvedQueueCommands.size
      + this.unresolvedStops.size + this.unresolvedUnwindCommands.size + this.unresolvedSendCommands.size + this.btwMutationReplay.size;
    this.pendingCommands = [];
    this.unresolvedQueueCommands.clear();
    this.unresolvedStops.clear();
    this.unresolvedUnwindCommands.clear();
    this.unresolvedSendCommands.clear();
    this.voiceUploads.clear();
    for (const { convId, query } of this.unconfirmedBtwQuestions()) this.returnedBtw?.(convId, query, "switch");
    this.btwMutationReplay.clear();
    if (dropped > 0) log("info", `ssh transport: dropped ${dropped} unsent/unresolved command(s) for the previous route`);
  }

  private closeCurrentTransportForRouteSwitch(): void {
    if (this.activeSshConnection) this.activeSshConnection.intentionalClose = true;
    try { this.socket?.end(); } catch { /* already closed */ }
    try { this.socket?.destroy(); } catch { /* already closed */ }
  }

  abort(convId: string, expectedStartedAt?: number, expectedTurnId?: string): void {
    this.send({ type: "abort", convId, expectedStartedAt,
      ...(expectedTurnId ? { expectedTurnId, reqId: `stop_${++this.nextReqId}` } : {}) });
  }

  backgroundTool(convId: string, pending: AIMessage | null, committed: readonly Block[]): void {
    this.send({
      type: "background_tool", convId,
      expectedStartedAt: pending?.metadata?.startedAt,
      expectedTurnId: pending?.metadata?.streamTurnId,
      expectedToolCallIds: outstandingToolCallIds(committed, pending?.blocks ?? []),
    });
  }

  /**
   * Request an at-most-once restart from the daemon behind this exact socket.
   * Never queue this across a disconnect: replaying it into the replacement
   * daemon would create a restart loop.
   */
  restartDaemon(): boolean {
    if (!this.socket || !this._connected) return false;
    this.writeCommand({ type: "restart_daemon" });
    return true;
  }

  prewarmConversation(convId: string, draft = false): void {
    this.send({ type: "prewarm_conversation", convId, ...(draft ? { draft: true } : {}) });
  }

  setModel(convId: string, provider: ProviderId, model: ModelId, effort?: EffortLevel, fastMode?: FastMode): void {
    this.send({ type: "set_model", convId, provider, model, effort, fastMode });
  }

  setEffort(convId: string, effort: EffortLevel): void {
    this.send({ type: "set_effort", convId, effort });
  }

  setFastMode(convId: string, enabled: FastMode): void {
    this.send({ type: "set_fast_mode", convId, enabled });
  }

  setGoal(convId: string, action: GoalAction, objective?: string, maxTimeMs?: number): void {
    this.send({ type: "set_goal", convId, action, objective, maxTimeMs });
  }

  chrono(convId: string, request: ChronoRequest): void {
    if (request.action !== "create") {
      this.send({ type: "chrono", convId, ...request });
      return;
    }
    const { at, ...schedule } = request;
    this.send({
      type: "chrono",
      convId,
      ...schedule,
      at: new Date(at).toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  trimConversation(convId: string, mode: TrimMode, count: number, expectedLastUser?: ReplayableUnwindCommand["expectedLastUser"]): void {
    this.send({ type: "trim_conversation", convId, mode, count, expectedLastUser });
  }

  deleteConversation(convId: string): void {
    this.send({ type: "delete_conversation", convId });
  }

  deleteConversations(convIds: string[]): void {
    this.send({ type: "delete_conversations", convIds });
  }

  undoDelete(): void {
    this.send({ type: "undo_delete", reqId: restoreRequestId(++this.nextReqId) });
  }

  redoDelete(): void {
    this.send({ type: "redo_delete", reqId: restoreRequestId(++this.nextReqId) });
  }

  markConversation(convId: string, marked: boolean): void {
    this.send({ type: "mark_conversation", convId, marked });
  }

  pinConversation(convId: string, pinned: boolean): void {
    this.send({ type: "pin_conversation", convId, pinned });
  }

  muteConversation(convId: string, muted: boolean): void {
    this.send({ type: "mute_conversation", convId, muted });
  }

  setConversationUnread(convId: string, unread: boolean): void {
    this.send({ type: "set_conversation_unread", convId, unread });
  }

  moveConversation(convId: string, direction: "up" | "down"): void {
    this.send({ type: "move_conversation", convId, direction });
  }

  cloneConversation(convId: string): void {
    this.send({ type: "clone_conversation", reqId: restoreRequestId(++this.nextReqId), convId });
  }

  renameConversation(convId: string, title: string): void {
    this.send({ type: "rename_conversation", convId, title });
  }

  createFolder(name: string, parentId: string | null, items: SidebarItemRef[], after?: SidebarItemRef): void {
    this.send({ type: "create_folder", name, parentId, items, ...(after ? { after } : {}) });
  }

  renameFolder(folderId: string, name: string): void {
    this.send({ type: "rename_folder", folderId, name });
  }

  pinFolder(folderId: string, pinned: boolean): void {
    this.send({ type: "pin_folder", folderId, pinned });
  }

  muteFolder(folderId: string, muted: boolean): void {
    this.send({ type: "mute_folder", folderId, muted });
  }

  pinSidebarItems(pins: { item: SidebarItemRef; pinned: boolean }[]): void {
    this.send({ type: "pin_sidebar_items", pins });
  }

  moveSidebarItem(item: SidebarItemRef, direction: "up" | "down", reqId?: string): void {
    this.send({ type: "move_sidebar_item", item, direction, reqId });
  }

  moveSidebarItems(items: SidebarItemRef[], parentId: string | null, before?: SidebarItemRef, options: MoveSidebarItemsOptions = {}, reqId?: string): void {
    this.send({ type: "move_sidebar_items", items, parentId, before, preservePinned: options.preservePinned, placement: options.placement, reqId });
  }

  deleteFolder(folderId: string, mode: "recursive" | "unwrap" = "recursive"): void {
    this.send({ type: "delete_folder", folderId, mode });
  }

  setFolderInstructions(folderId: string, text: string): string {
    const reqId = `folder_instructions_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "set_folder_instructions", reqId, folderId, text });
    return reqId;
  }

  /** Read the conversation, folder and global instructions for the /instructions picker. */
  loadInstructions(convId: string | null, folderId: string | null): string {
    const reqId = `instructions_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "load_instructions", reqId, ...(convId ? { convId } : {}), folderId });
    return reqId;
  }

  loadToolInstructions(convId: string | null, provider: ProviderId, model: ModelId): string {
    const reqId = `tool_instructions_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "load_tool_instructions", reqId, ...(convId ? { convId } : {}), provider, model });
    return reqId;
  }

  saveToolInstructions(convId: string | null, provider: ProviderId, model: ModelId | null, edits: ToolInstructionsEdit[], force: boolean): string {
    const reqId = `tool_instructions_save_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "save_tool_instructions", reqId, ...(convId ? { convId } : {}), provider, ...(model ? { model } : {}), edits, ...(force ? { force } : {}) });
    return reqId;
  }

  setGlobalInstructions(text: string, expectedText?: string): string {
    const reqId = `global_instructions_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "set_global_instructions", reqId, text, ...(expectedText !== undefined ? { expectedText } : {}) });
    return reqId;
  }

  generateTitle(convId: string): void {
    this.send({ type: "generate_title", convId });
  }

  queueMessage(
    convId: string,
    text: string,
    timing: QueueTiming,
    images?: ImageAttachment[],
    options: {
      queueId?: string;
      /** Of an entry that may have been sent before; now for a new one. */
      createdAt?: number;
      command?: QueuedCommandInvocation;
      source?: "daemon" | "global-idle";
      target?: "conversation" | "new-conversation";
      provider?: ProviderId;
      model?: ModelId;
      effort?: EffortLevel;
      fastMode?: FastMode;
      folderId?: string | null;
      waitTarget?: QueueWaitTarget;
      replyTo?: string;
      voiceClips?: VoiceClip[];
    } = {},
  ): void {
    const deliveryEpoch = this.socket && options.queueId && options.createdAt === undefined && this.directSendPeers.get(this.socket);
    this.send({
      type: "queue_message",
      ...(deliveryEpoch ? { deliveryEpoch } : {}),
      // Stable across replays: a rejection settles exactly this optimistic entry.
      ...(options.queueId ? { reqId: queueRequestId(options.queueId) } : {}),
      convId, text, timing, ...(images?.length ? { images } : {}), createdAt: Date.now(), ...options,
    });
  }

  unqueueMessage(queueId: string, expectedContent?: string, expectedTiming?: QueueTiming): string {
    const reqId = unqueueRequestId(queueId);
    this.send({ type: "unqueue_message", reqId, queueId,
      ...(expectedContent !== undefined ? { requirePresent: true, expectedContent, expectedTiming } : {}) });
    return reqId;
  }

  updateQueuedMessage(queueId: string, text: string, timing: QueueTiming, images?: ImageAttachment[]): void {
    this.send({ type: "update_queued_message", queueId, text, timing, ...(images?.length ? { images } : {}) });
  }

  moveQueuedMessage(queueId: string, direction: "up" | "down"): void {
    this.send({ type: "move_queued_message", queueId, direction });
  }

  unwindConversation(
    convId: string, userMessageIndex: number, expectedStartedAt?: number, targetFingerprint?: string,
    expectedLastUser?: ReplayableUnwindCommand["expectedLastUser"],
    expectedQueue?: ReplayableUnwindCommand["expectedQueue"],
  ): string {
    const reqId = `unwind_${++this.nextReqId}_${Date.now()}`;
    this.send({
      type: "unwind_conversation",
      reqId,
      operationId: randomUUID(),
      convId,
      userMessageIndex,
      expectedStartedAt,
      targetFingerprint,
      expectedLastUser,
      expectedQueue,
    });
    return reqId;
  }

  setSystemInstructions(convId: string, text: string): string {
    const reqId = `system_instructions_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "set_system_instructions", reqId, convId, text });
    return reqId;
  }

  listConversations(): void {
    this.send({ type: "list_conversations" });
  }

  /**
   * `viewport` sizes the opening window in rendered rows on daemons that know
   * it; `turns` is the fallback for those that don't. Callers pass enough to
   * fill their screen.
   */
  loadConversation(
    convId: string,
    turns = 5,
    viewport?: HistoryViewport,
    initialBackfillTurns?: number,
    chatPreview = false,
  ): string {
    const command = this.conversationLoadCommand(convId, turns, viewport, initialBackfillTurns);
    if (chatPreview && this.sshAlias && viewport?.folded && viewport.chat && !initialBackfillTurns) command.chatPreview = true;
    this.send(command);
    return command.reqId!;
  }

  /**
   * A load_conversation to send elsewhere (an SSH probe's first flight); see
   * loadConversation. `initialBackfillTurns` asks the daemon to send the next
   * older page right behind it (protocol `initialBackfill`).
   */
  conversationLoadCommand(
    convId: string,
    turns = 5,
    viewport?: HistoryViewport,
    initialBackfillTurns?: number,
  ): Extract<Command, { type: "load_conversation" }> {
    const requestedAt = Date.now();
    const reqId = `conversation_${++this.nextReqId}_${requestedAt}`;
    const backfillReqId = initialBackfillTurns ? `history_${++this.nextReqId}_${requestedAt}` : null;
    if (this.performanceProfilingEnabled) {
      this.pendingConversationLoads.set(reqId, { convId, startedAt: performance.now() });
      log("info", `perf: conversation_open tui_request ${JSON.stringify({ reqId, convId, turns, viewport: viewport ?? null, requestedAt, connected: this._connected })}`);
      const waitTimer = setTimeout(() => {
        const pendingLoad = this.pendingConversationLoads.get(reqId);
        if (!pendingLoad) return;
        log("warn", `perf: conversation_open tui_waiting ${JSON.stringify({
          reqId,
          convId,
          elapsedMs: performance.now() - pendingLoad.startedAt,
          connected: this._connected,
        })}`);
      }, 1_000);
      waitTimer.unref?.();
    }
    return {
      type: "load_conversation",
      reqId,
      convId,
      turns,
      ...(viewport ? { viewport } : {}),
      ...(backfillReqId ? { initialBackfill: { reqId: backfillReqId, turns: initialBackfillTurns! } } : {}),
      ...(this.performanceProfilingEnabled ? { requestedAt } : {}),
    };
  }

  cachedOpeningFill(open: Extract<Event, { type: "conversation_loaded" | "conversation_history_loaded" }>, anchor?: AnchorFill) {
    return this.historyCache.openingFill(open, anchor).map(shownPage);
  }

  loadConversationHistory(
    convId: string,
    beforeEntryIndex: number,
    turns: number,
    requestSource: "initial-backfill" | "viewport" = "viewport",
    beforeBlockIndex = 0,
    folded = false,
    viewport?: HistoryViewport,
    throughUserIndex?: number,
  ): string {
    const reqId = `history_${++this.nextReqId}_${Date.now()}`;
    if (this.performanceProfilingEnabled) {
      this.pendingConversationHistoryLoads.set(reqId, { convId, requestSource, startedAt: performance.now() });
      log("info", `perf: conversation_history tui_request ${JSON.stringify({ reqId, convId, requestSource, beforeEntryIndex, beforeBlockIndex, turns, connected: this._connected })}`);
    }
    this.send({
      type: "load_conversation_history",
      reqId,
      convId,
      beforeEntryIndex,
      ...(beforeBlockIndex > 0 ? { beforeBlockIndex } : {}),
      turns,
      requestSource,
      ...(throughUserIndex !== undefined ? { throughUserIndex } : {}),
      ...(folded ? { folded } : {}),
      ...(viewport ? { viewport } : {}),
    });
    return reqId;
  }

  /** Content of elided history blocks (protocol load_display_blocks). Returns the request id. */
  loadDisplayBlocks(convId: string, ranges: Array<{ entry: number; start: number; end: number }>, maxBytes?: number, folded?: boolean): string {
    const reqId = `display_blocks_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "load_display_blocks", reqId, convId, ranges, ...(folded ? { folded } : {}), ...(maxBytes ? { maxBytes } : {}) });
    return reqId;
  }

  loadToolOutputs(convId: string, toolCallIds?: string[]): string {
    const reqId = `tool_outputs_${++this.nextReqId}_${Date.now()}`;
    if (this.performanceProfilingEnabled) {
      this.pendingToolOutputLoads.set(reqId, {
        convId,
        requested: toolCallIds?.length ?? null,
        startedAt: performance.now(),
      });
    }
    this.send({ type: "load_tool_outputs", reqId, convId, toolCallIds });
    return reqId;
  }

  login(provider?: ProviderId, apiKey?: string, action?: "add" | "remove", target?: string, method?: OpenAILoginMethod): void {
    this.send({ type: "login", provider, apiKey, action, target, method });
  }

  account(
    provider?: ProviderId,
    target?: string,
    action?: "add" | "remove" | "route" | "ends" | "pause" | "resume",
    configDir?: string,
    routing: { mode?: "pace" | "order" | "prefer"; endsAt?: string | null } = {},
  ): void {
    this.send({
      type: "account", provider, target,
      ...(action ? { action } : {}),
      ...(configDir ? { configDir } : {}),
      ...(routing.mode ? { mode: routing.mode } : {}),
      ...(routing.endsAt !== undefined ? { endsAt: routing.endsAt } : {}),
    });
  }

  /** Accounts screen data; `watch` keeps it coming while the screen is open. Returns the request id. */
  accounts(options: { watch?: boolean; convId?: string | null } = {}): string {
    const reqId = `accounts_${++this.nextReqId}_${Date.now()}`;
    // The new socket asks for the current watch or prefetch in accountsReconnected.
    if (!this.socket || !this._connected) return reqId;
    this.send({
      type: "accounts",
      reqId,
      ...(options.watch !== undefined ? { watch: options.watch } : {}),
      ...(options.convId ? { convId: options.convId } : {}),
    });
    return reqId;
  }

  /** The drawings dealt with since the last call, scratchpads by conversation and attached ones by key: the daemon then sends newer ones. */
  drawingsShown(convIds: string[], keys: string[] = []): void {
    this.send({ type: "drawings_shown", convIds, ...(keys.length > 0 ? { keys } : {}) });
  }

  /** The attached drawings on screen now; the daemon hears of it when that changes. */
  watchDrawings(drawings: readonly WatchedDrawing[]): void {
    const keys = drawings.map(drawing => drawing.key).join("\n");
    if (!this._connected || keys === this.watchedDrawingKeys) return;
    this.watchedDrawingKeys = keys;
    this.send({ type: "watch_drawings", drawings: [...drawings] });
  }

  /** The resources breakdown; `watch` keeps it coming while the card is open. Returns the request id. */
  resourcesBreakdown(watch: boolean): string {
    const reqId = `resources_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "resources_breakdown", reqId, watch });
    return reqId;
  }

  consumeUsageReset(provider: ProviderId = "openai"): void {
    this.send({ type: "consume_usage_reset", provider });
  }

  logout(provider?: ProviderId): void {
    this.send({ type: "logout", provider });
  }

  /** /proxy: list, enable or disable a provider proxy on the connected daemon. */
  providerProxy(command: ProviderProxyCommand): void {
    this.send({ ...command, reqId: `proxy_${Date.now().toString(36)}` });
  }

  /** Request a fresh token_stats snapshot; returns the reqId its reply carries. */
  getTokenStats(): string {
    const reqId = `token_stats_${++this.nextReqId}_${Date.now()}`;
    this.send({ type: "get_token_stats", reqId });
    return reqId;
  }

  getSystemPrompt(convId?: string): void {
    this.send({ type: "get_system_prompt", convId });
  }

  /** Fetch an image preview (see GetImageCommand). Rejects on error, disconnect, or after 30 s. */
  getImage(request: Omit<GetImageCommand, "type" | "reqId">): Promise<ImageDataEvent> {
    const reqId = `${this.imageRequestPrefix}${++this.nextReqId}`;
    return new Promise<ImageDataEvent>((resolve, reject) => {
      const fail = (error: Error) => {
        clearTimeout(timer);
        this.imageCallbacks.delete(reqId);
        // A timeout or failed reconnect can settle a preview before upload.
        // The preview cache retries it, so discard the abandoned request.
        if (this.pendingCommands.length) {
          this.pendingCommands = this.pendingCommands.filter(command =>
            command.type !== "get_image" || command.reqId !== reqId);
        }
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error("image request timed out")), 30_000);
      timer.unref?.();
      this.imageCallbacks.set(reqId, {
        resolve: event => { clearTimeout(timer); resolve(event); },
        reject: fail,
      });
      this.send({ type: "get_image", reqId, ...request });
    });
  }

  llmComplete(
    system: string, userText: string,
    onSuccess: LlmCompleteCallback, onError?: LlmErrorCallback,
    provider?: ProviderId, model?: ModelId, maxTokens?: number,
    trackingSource?: TokenUsageSource,
  ): void {
    const reqId = `llm_${++this.nextReqId}_${Date.now()}`;
    this.llmCallbacks.set(reqId, { onSuccess, onError });
    this.send({ type: "llm_complete", reqId, system, userText, provider, model, maxTokens, trackingSource });
  }

  transcribeAudio(
    audioBase64: string,
    mimeType: string,
    onSuccess: TranscriptionCallback,
    onError?: TranscriptionErrorCallback,
    voiceId?: string,
  ): void {
    const reqId = `${this.transcriptionRequestPrefix}${++this.nextReqId}_${Date.now()}`;
    // A native clip shares ASR with the daemon that will retain the recording.
    if (this.sshAlias && !voiceId) {
      // Only ASR is local: the voice controller still owns its optimistic prompt
      // jobs, submitted placeholders, recall, and final-text queue/send behavior.
      const controller = new AbortController();
      this.localTranscriptions.add(controller);
      void transcribeLocally(this.socketPath, { type: "transcribe_audio", reqId, audioBase64, mimeType }, {
        signal: controller.signal,
        connectTimeoutMs: this.localTranscriptionConnectTimeoutMs,
        responseTimeoutMs: this.localTranscriptionTimeoutMs,
      }).then(
        text => {
          this.localTranscriptions.delete(controller);
          if (!controller.signal.aborted) onSuccess(text);
        },
        (error: unknown) => {
          this.localTranscriptions.delete(controller);
          if (controller.signal.aborted) return;
          // Missing/stopped local daemon, local auth/backend failure, or timeout:
          // retain the ordinary SSH/offline queue path as a transparent fallback.
          // Never log audio, recognized text, or backend/auth error bodies.
          const message = error instanceof Error ? error.message : "";
          const reason = /empty result/i.test(message) ? "empty transcript"
            : /timed out/i.test(message) ? "timeout" : "backend/connection error";
          log("info", `local transcription unavailable (${reqId}: ${reason}); falling back to the active SSH daemon`);
          this.transcriptionCallbacks.set(reqId, { onSuccess, onError });
          this.send({ type: "transcribe_audio", reqId, audioBase64, mimeType });
        },
      ).catch(error => {
        log("error", `transcription callback failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    this.transcriptionCallbacks.set(reqId, { onSuccess, onError });
    this.send({ type: "transcribe_audio", reqId, audioBase64, mimeType, ...(voiceId ? { voiceId } : {}) });
  }

  // ── Internal ────────────────────────────────────────────────────

  private settleTranscription(reqId: string) {
    const callbacks = this.transcriptionCallbacks.get(reqId);
    this.transcriptionCallbacks.delete(reqId);
    const pending = this.unresolvedTranscriptionCommands.get(reqId);
    if (pending) clearTimeout(pending.timer);
    this.unresolvedTranscriptionCommands.delete(reqId);
    this.pendingCommands = this.pendingCommands.filter(command =>
      command.type !== "transcribe_audio" || command.reqId !== reqId);
    return callbacks;
  }

  private failTranscription(reqId: string, message: string): void {
    const callbacks = this.settleTranscription(reqId);
    try {
      callbacks?.onError?.(message);
    } catch {
      log("error", `transcription error callback failed (${reqId})`);
    }
  }

  private cancelTranscriptions(): void {
    for (const controller of this.localTranscriptions) controller.abort();
    this.localTranscriptions.clear();
    for (const pending of this.unresolvedTranscriptionCommands.values()) clearTimeout(pending.timer);
    this.transcriptionCallbacks.clear();
    this.unresolvedTranscriptionCommands.clear();
    // Explicit disconnect/route changes must never carry a clip to another
    // endpoint. Unexpected connection loss does not call this cancellation.
    this.pendingCommands = this.pendingCommands.filter(command => command.type !== "transcribe_audio");
  }

  private clientHostInfo(): ClientHostInfo {
    let user = process.env.USER ?? process.env.USERNAME ?? "";
    try { user = userInfo().username; } catch { /* no passwd entry */ }
    const installId = clientInstallId();
    return { hostname: this.localHostname, user, platform: process.platform, home: homedir(), ...(installId ? { installId } : {}) };
  }

  /**
   * Run (or stop) a client_bash command on this machine. Only the SSH daemon
   * this TUI announced itself to may do so, and only over that connection.
   */
  private handleClientExec(event: Extract<Event, { type: "client_exec_request" | "client_exec_cancel" }>): void {
    if (event.type === "client_exec_cancel") {
      this.clientExecutor.cancel(event.execId);
      return;
    }
    const transport = this.socket;
    if (!this.sshAlias || !transport || this.activeSshConnection?.transport !== transport) return;
    this.clientExecutor.run(event, outcome => {
      if (this.socket !== transport || !this._connected) return;
      try {
        transport.write(JSON.stringify({ type: "client_exec_result", execId: event.execId, ...outcome } satisfies Command) + "\n");
      } catch { /* the daemon fails the call when the connection drops */ }
    });
  }

  /** Tell the SSH daemon these client_bash commands are still running here. */
  private reportClientExecAlive(execIds: string[]): void {
    const transport = this.socket;
    if (!this.sshAlias || !transport || !this._connected || this.activeSshConnection?.transport !== transport) return;
    try {
      transport.write(JSON.stringify({ type: "client_exec_alive", execIds } satisfies Command) + "\n");
    } catch { /* the daemon fails the call when the connection drops */ }
  }

  private socketMissingError(): Error {
    return new Error(
      "exocortexd socket not found. Is the daemon running?\n" +
      "Start it with: exocortexd restart"
    );
  }

  private writeCommand(command: Command): void {
    if (command.type === "new_conversation" && command.reqId) {
      const pending = this.unresolvedSendCommands.get(command.reqId);
      if (pending) pending.writes++;
    }
    if (command.type === "transcribe_audio" && command.reqId) {
      const pending = this.unresolvedTranscriptionCommands.get(command.reqId);
      if (pending) pending.attempts++;
    }
    if (command.type === "load_conversation") {
      const cache = this.viewCache;
      command = cache.prepare(command);
      // A TUI that just started has no pages in memory: the kept ones still make it a delta (over a link; locally the page is cheaper than its hashes).
      const view = this.sshAlias ? cache.view(command.convId, command.viewport?.folded === true) : null;
      if (view && command.baseCopy === undefined) this.historyCache.seed(command, view.loaded, view.backfill);
      cache.sent(command);
    }
    // Pages scrolled to are kept, so a chat left scrolled up comes back without asking for them again.
    if (!this.sshAlias && command.type === "load_conversation_history") this.historyCache.plain(command);
    // A load naming a watched copy needs no entry hashes: the daemon has a record of that copy.
    const outgoing = this.sshAlias && (command.type === "load_conversation" || command.type === "load_conversation_history")
      && !(command.type === "load_conversation" && command.baseCopy !== undefined)
      ? this.historyCache.prepare(command)
      : command;
    const line = JSON.stringify(outgoing) + "\n";
    this.socket?.write(line);
    this.traceWire("up", outgoing, line.length);
  }

  private traceWire(dir: "up" | "down", message: { type: string; reqId?: unknown }, bytes: number, alias = this.sshAlias): void {
    if (!wireTrace) return;
    wireTrace({
      client: this.traceClientId,
      route: alias ? `ssh:${alias}` : "local",
      dir,
      type: message.type,
      ...(typeof message.reqId === "string" ? { reqId: message.reqId } : {}),
      bytes,
    });
  }

  private flushPendingCommands(): Command[] {
    const socket = this.socket;
    if (!socket || !this._connected) return [];
    // Also check wall time here: overdue timers may not have run after suspend.
    // Exhaustion is checked on reconnect, not on the final allowed upload, so
    // that last attempt still has a chance to return successfully.
    for (const [reqId, request] of [...this.unresolvedTranscriptionCommands]) {
      if (Date.now() >= request.expiresAt) {
        this.failTranscription(reqId, "Voice transcription timed out. Try again.");
      } else if (request.attempts >= this.transcriptionMaxAttempts) {
        this.failTranscription(reqId, "Voice transcription reached its reconnect limit. Try again.");
      }
    }
    const pending = this.pendingCommands;
    this.pendingCommands = [];

    // Queue mutations in the offline list may be stale duplicates of the latest
    // unresolved command for that key. Merge unresolved mutations and ASR
    // requests with ordinary offline work by original issuance order. This preserves
    // causality such as queue → unwind → unqueue across a disconnect.
    const ordinary = pending
      .filter(command => replayableQueueCommandKey(command) === null
        && (command.type !== "abort" || !command.expectedTurnId || !command.reqId)
        && (command.type !== "unwind_conversation" || !command.reqId)
        && !isReplayableSend(command)
        && (command.type !== "transcribe_audio" || !command.reqId
          || !this.unresolvedTranscriptionCommands.has(command.reqId))
        && !isBtwMutation(command))
      .map(command => ({ command, sequence: this.commandSequences.get(command) ?? ++this.nextCommandSequence }));
    const replayed = [
      ...ordinary,
      ...this.unresolvedQueueCommands.values(),
      ...this.unresolvedStops.values(),
      ...this.unresolvedUnwindCommands.values(),
      ...this.unresolvedSendCommands.values(),
      ...this.unresolvedTranscriptionCommands.values(),
      ...this.btwMutationReplay.values(),
    ]
      .sort((a, b) => a.sequence - b.sequence)
      .map(entry => entry.command);
    for (let i = 0; i < replayed.length; i++) {
      if (!this._connected || this.socket !== socket) {
        // The command we attempted is ambiguous. Keep only the untouched
        // tail for this same endpoint. Durable requests have their own maps.
        if (!this.switchedAway.has(socket)) {
          const queued = new Set(ordinary.map(entry => entry.command));
          for (const command of replayed.slice(i)) {
            if (!queued.has(command)) continue;
            if (command.type === "get_image" && !this.imageCallbacks.has(command.reqId)) continue;
            this.pendingCommands.push(command);
          }
        }
        return replayed.slice(0, i);
      }
      this.writeCommand(replayed[i]);
    }
    return replayed;
  }

  /** Rebuild before settlement and rendering. The UI's optimistic entries can
   * be edited or removed locally, so they cannot serve as the wire baseline. */
  private restoreQueueImages(event: Extract<Event, { type: "queue_updated" }>): boolean {
    const reuse = new Set(event.reuseImageIds);
    const next = new Map<string, string[]>();
    for (const message of event.messages) {
      if (!message.images?.length) continue;
      if (reuse.has(message.id)) {
        const previous = this.queueImages.get(message.id);
        if (previous?.length !== message.images.length) {
          // Never expose a half-restored attachment to edit/resend.
          if (!this.queueResyncSettlements) {
            this.queueResyncSettlements = new Set();
            this.writeCommand({ type: "list_conversations" });
          }
          // A full snapshot restores bytes, but only this reply acknowledges
          // a removal. Carry its settlement forward to avoid replaying it.
          for (const id of event.settledQueueIds ?? []) this.queueResyncSettlements.add(id);
          return false;
        }
        message.images.forEach((image, index) => { image.base64 = previous[index]!; });
      }
      next.set(message.id, message.images.map(image => image.base64));
    }
    delete event.reuseImageIds;
    this.queueImages = next;
    if (this.queueResyncSettlements?.size) {
      event.settledQueueIds = [...new Set([...(event.settledQueueIds ?? []), ...this.queueResyncSettlements])];
    }
    this.queueResyncSettlements = null;
    return true;
  }

  private settleQueueCommands(event: Event): void {
    if ((event.type === "error" || event.type === "ack") && event.reqId) {
      // Only a direct reply settles a strict pullback. An earlier enqueue
      // can settle the same id after delivery, without a successful removal.
      for (const [key, { command, sequence }] of this.unresolvedQueueCommands) {
        if (command.reqId !== event.reqId) continue;
        if (event.type === "error") {
          if (command.type === "queue_message" && command.voiceClips) refusedVoiceClips.set(event, command.voiceClips);
          this.unresolvedQueueCommands.delete(key);
        } else if (command.type === "unqueue_message" && command.requirePresent) {
          this.unresolvedQueueCommands.delete(key);
          // Do not resurrect the prompt on a disconnect between this ack
          // and the targeted queue snapshot.
          if (command.queueId && event.removedQueueId === command.queueId) {
            const enqueue = `enqueue:${command.queueId}`;
            if ((this.unresolvedQueueCommands.get(enqueue)?.sequence ?? Infinity) < sequence) this.unresolvedQueueCommands.delete(enqueue);
          }
        }
      }
      return;
    }
    if (event.type !== "queue_updated") return;
    const canonicalIds = new Set(event.messages.map(message => message.id));
    const settledIds = new Set(event.settledQueueIds ?? []);
    for (const [key, pending] of this.unresolvedQueueCommands) {
      const { command } = pending;
      const queueId = command.queueId;
      if (!queueId) continue;
      if (command.type === "queue_message") {
        if (canonicalIds.has(queueId) || settledIds.has(queueId)) this.unresolvedQueueCommands.delete(key);
      } else if (!command.requirePresent && settledIds.has(queueId) && !canonicalIds.has(queueId)) {
        // An idempotent enqueue response can settle the same id while the entry
        // remains canonical. Only absence plus the targeted settlement proves
        // that an unqueue was applied.
        this.unresolvedQueueCommands.delete(key);
      }
    }
  }

  private settleUnwindCommand(event: Event): void {
    if (!(event.type === "conversation_unwound"
        || event.type === "conversation_loaded"
        || event.type === "error")
        || !event.reqId) return;
    this.unresolvedUnwindCommands.delete(event.reqId);
  }

  /**
   * Settles a prompt the daemon answered. A refusal because the daemon is
   * shutting down is not an answer: the prompt stays for the next daemon, and
   * returns true so the TUI is not told it failed.
   */
  private settleSendCommand(event: Event): boolean {
    if (this.unresolvedSendCommands.size === 0) return false;
    if ((event.type === "ack" || event.type === "error" || event.type === "conversation_created"
        || event.type === "conversation_info") && event.reqId) {
      const pending = this.unresolvedSendCommands.get(event.reqId);
      if (!pending) return false;
      if (event.type === "error" && event.reason === "daemon_shutting_down") return true;
      if (pending.command.type === "new_conversation") {
        // Some validation errors only echo the request id. The client
        // reserved this id, so its optimistic row still has to settle.
        if (event.type === "error") event.convId ??= pending.command.convId;
        // The first write may have landed before the link broke. The daemon
        // rejects both existing and deleted ids with the same error. Verify
        // existence without opening the chat or disturbing the user's focus.
        // The normal reconnect list/load adopts the existing conversation.
        if (event.type === "error" && pending.writes > 1 && event.convId === pending.command.convId
            && event.message === "Invalid or duplicate client-supplied conversation id") {
          this.writeCommand({ type: "get_conversation_info", convId: event.convId, reqId: event.reqId });
          return true;
        }
        if (event.type === "ack") return false;
      } else if (event.type !== "ack" && event.type !== "error") return false;
      if (event.type === "error") {
        const prompt = pending.command.type === "new_conversation" ? pending.command.initialMessage : pending.command;
        if (prompt?.voiceClips) refusedVoiceClips.set(event, prompt.voiceClips);
      }
      this.unresolvedSendCommands.delete(event.reqId);
      return event.type === "conversation_info";
    }
    // Daemons without acceptAck answer an admitted prompt with these alone.
    if (event.type === "user_message" || event.type === "streaming_started") {
      for (const [reqId, pending] of this.unresolvedSendCommands) {
        const { command } = pending;
        if (command.type !== "send_message" || command.convId !== event.convId || command.startedAt !== event.startedAt) continue;
        if (event.type === "user_message") {
          if (!admitsPrompt(command, command.directSendId, event)) {
            // Its streaming_started carries the same clock but no prompt.
            pending.conflictingEcho = true;
            continue;
          }
        } else if (command.directSendId || pending.conflictingEcho) continue;
        this.unresolvedSendCommands.delete(reqId);
      }
    }
    return false;
  }

  private onData(data: Buffer | string): void {
    stallSpan("wire", () => this.onDataNow(data));
  }

  private onDataNow(data: Buffer | string): void {
    this.heardSinceCheck = true;
    const text = typeof data === "string" ? data : this.decoder.write(data);
    this.buffer += text;
    // Searching `buffer` would copy it together again on every chunk of a multi-megabyte event.
    if (!text.includes("\n")) return;
    let newlineSearchFrom = this.buffer.length - text.length;

    let idx: number;
    while ((idx = this.buffer.indexOf("\n", newlineSearchFrom)) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      newlineSearchFrom = 0;
      if (!line) continue;
      try {
        const parseStartedAt = this.performanceProfilingEnabled ? performance.now() : 0;
        const parsed = JSON.parse(line) as Event;
        if (wireTrace) this.traceWire("down", parsed, line.length);
        if (parsed.type === "queue_updated" && !this.restoreQueueImages(parsed)) continue;
        if (parsed.type === "client_exec_request" || parsed.type === "client_exec_cancel") {
          this.handleClientExec(parsed);
          continue;
        }
        if (parsed.type === "pong" && parsed.nativeAudio && this.socket) this.audioPeers.add(this.socket);
        if (parsed.type === "pong" && parsed.directSendIds && this.socket) this.directSendPeers.set(this.socket, parsed.deliveryEpoch);
        if (parsed.type === "pong" && parsed.reqId?.startsWith("update_")) {
          const status = parsed.updateStatus;
          this.updateRequests.get(parsed.reqId)?.(
            status === "none" || status === "disabled" || status === "update_available" || status === "restart_needed"
              ? status : "unknown",
          );
          continue;
        }
        // Pages sent against a copy the view cache holds (baseCopy) are rebuilt from it first.
        const fromCopy = this.viewCache.decodeCopyAnswer(parsed, command => {
          // Asked for plainly: an answer that is still a delta settles quietly instead of asking again.
          if (command.type === "load_conversation" || command.type === "load_conversation_history") this.historyCache.plain(command);
          this.writeCommand(command);
        });
        if (!fromCopy) continue;
        const received = this.historyCache.receive(fromCopy, command => this.writeCommand(command));
        const assembled = received?.type === "conversations_list" ? this.assembleConversationsList(received) : received;
        // A first page never replaces the SSH sidebar cache; the rebuilt whole list does.
        let event = assembled && this.sshAlias && !(assembled.type === "conversations_list" && assembled.sidebarPartial)
          ? this.sidebarCache.receive(assembled, this.sshAlias)
          : assembled;
        if (!event) {
          // A sidebar digest answer whose base is gone: ask for the full list.
          if (received?.type === "conversations_list") this.writeCommand({ type: "list_conversations" });
          continue;
        }
        // A peek's pages and revision answers are the view cache's own.
        if (this.viewCache.receive(event, command => this.writeCommand(command))) continue;
        // The caches keep that event's entries: the UI gets its own.
        if (event.type === "conversation_loaded" || event.type === "conversation_history_loaded") event = shownPage(event);
        if (event.type === "daemon_shutdown") {
          // This is transport metadata rather than a user-facing event. Retain it
          // until close so the reconnecting TUI can distinguish a planned daemon
          // restart from every other connection loss.
          this.announcedShutdownMode = event.mode;
          continue;
        }
        const parseMs = this.performanceProfilingEnabled ? performance.now() - parseStartedAt : 0;
        if (this.performanceProfilingEnabled && (event.type === "conversation_loaded" || event.type === "error") && event.reqId) {
          const pendingLoad = this.pendingConversationLoads.get(event.reqId);
          if (pendingLoad) {
            this.pendingConversationLoads.delete(event.reqId);
            const elapsedMs = performance.now() - pendingLoad.startedAt;
            log(elapsedMs >= 250 ? "warn" : "info", `perf: conversation_open tui_received ${JSON.stringify({
              reqId: event.reqId,
              convId: pendingLoad.convId,
              elapsedMs,
              responseType: event.type,
              wireBytes: Buffer.byteLength(line),
              parseMs,
              entries: event.type === "conversation_loaded" ? event.entries.length : null,
              historyTotalEntries: event.type === "conversation_loaded" ? event.historyTotalEntries ?? null : null,
            })}`);
          }
        }
        if (this.performanceProfilingEnabled && (event.type === "conversation_history_loaded" || event.type === "error") && event.reqId) {
          const pendingLoad = this.pendingConversationHistoryLoads.get(event.reqId);
          if (pendingLoad) {
            this.pendingConversationHistoryLoads.delete(event.reqId);
            const elapsedMs = performance.now() - pendingLoad.startedAt;
            log(elapsedMs >= 250 ? "warn" : "info", `perf: conversation_history tui_received ${JSON.stringify({
              reqId: event.reqId,
              convId: pendingLoad.convId,
              requestSource: pendingLoad.requestSource,
              elapsedMs,
              responseType: event.type,
              wireBytes: Buffer.byteLength(line),
              parseMs,
              entries: event.type === "conversation_history_loaded" ? event.entries.length : null,
              historyTotalEntries: event.type === "conversation_history_loaded" ? event.historyTotalEntries : null,
            })}`);
          }
        }
        if (this.performanceProfilingEnabled && (event.type === "tool_outputs_loaded" || event.type === "error") && event.reqId) {
          const pendingLoad = this.pendingToolOutputLoads.get(event.reqId);
          if (pendingLoad) {
            this.pendingToolOutputLoads.delete(event.reqId);
            const elapsedMs = performance.now() - pendingLoad.startedAt;
            log(elapsedMs >= 100 ? "warn" : "info", `perf: tool_outputs tui_received ${JSON.stringify({
              reqId: event.reqId,
              convId: pendingLoad.convId,
              requested: pendingLoad.requested,
              returned: event.type === "tool_outputs_loaded" ? event.outputs.length : null,
              elapsedMs,
              responseType: event.type,
              wireBytes: Buffer.byteLength(line),
              parseMs,
            })}`);
          }
        }
        this.settleQueueCommands(event);
        this.settleUnwindCommand(event);
        if ((event.type === "ack" || event.type === "error") && event.reqId) this.unresolvedStops.delete(event.reqId);
        const refused = this.btwMutationReplay.settle(event);
        if (refused === "retry") continue;
        if (refused) this.returnedBtw?.(refused.convId, refused.query, "refused");
        let handledByCallback = this.settleSendCommand(event);

        // Intercept request-scoped responses so they do not also surface as
        // generic global events.
        if (event.type === "image_data") {
          this.imageCallbacks.get(event.reqId)?.resolve(event);
          this.imageCallbacks.delete(event.reqId);
          handledByCallback = true;
        } else if (event.type === "error" && event.reqId?.startsWith(this.imageRequestPrefix)) {
          this.imageCallbacks.get(event.reqId)?.reject(new Error(event.message));
          handledByCallback = true;
        } else if (event.type === "llm_complete_result" && event.reqId) {
          const cbs = this.llmCallbacks.get(event.reqId);
          if (cbs) {
            this.llmCallbacks.delete(event.reqId);
            cbs.onSuccess(event.text);
            handledByCallback = true;
          }
        } else if (event.type === "transcription_result" && event.reqId) {
          const cbs = this.transcriptionCallbacks.get(event.reqId);
          if (cbs) {
            this.settleTranscription(event.reqId);
            cbs.onSuccess(event.text);
            handledByCallback = true;
          } else if (event.reqId.startsWith(this.transcriptionRequestPrefix)) handledByCallback = true;
        } else if (event.type === "error" && event.reqId) {
          const llmCbs = this.llmCallbacks.get(event.reqId);
          if (llmCbs) {
            this.llmCallbacks.delete(event.reqId);
            llmCbs.onError?.(event.message);
            handledByCallback = true;
          }
          const transcriptionCbs = this.transcriptionCallbacks.get(event.reqId);
          if (transcriptionCbs) {
            this.settleTranscription(event.reqId);
            transcriptionCbs.onError?.(event.message);
            handledByCallback = true;
          } else if (event.reqId.startsWith(this.transcriptionRequestPrefix)) handledByCallback = true;
        }

        if (!handledByCallback) {
          this.handler(event);
        }
      } catch (err) {
        // stderr is the terminal the TUI is drawing on: log instead.
        log("error", `tui: daemon event handling failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      }
    }
  }
}
