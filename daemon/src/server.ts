/**
 * Unix domain socket server for exocortexd.
 *
 * Accepts client connections, parses JSON-lines commands,
 * routes them to handlers, and sends events back.
 */

import { createServer, type Server, type Socket } from "net";
import { existsSync, unlinkSync } from "fs";
import { StringDecoder } from "node:string_decoder";
import { isWindows } from "@exocortex/shared/paths";
import { LineSplitter } from "./line-splitter";
import { log } from "./log";
import type { StoredRead } from "./stored-reads";
import { job } from "./freeze-monitor";
import { budgetHistoryUpdatedEvent } from "./history-pagination";
import type { AppClientInfo, ClientCapability, Command, Event, ProviderId, QueueUpdatedEvent, TokenStatsSnapshot, UsageData } from "./protocol";
import { PROVIDER_PROXY_LINK_EVENT_TYPES } from "@exocortex/shared/provider-proxy";
import type { SidebarDigest } from "@exocortex/shared/sidebar-digest";
import type { SidebarViewHint } from "@exocortex/shared/sidebar-first-page";
import type { UpdateStatus } from "@exocortex/shared/updatecheck";

// ── Client tracking ─────────────────────────────────────────────────

let clientIdCounter = 0;

/** How long a client may take no byte of a sendRead before it is cut off: the read holds a database snapshot open. */
const STALLED_CLIENT_MS = 60_000;

// After peer FIN, net can still be flushing an earlier reply. Writing again
// during that window can destroy the socket with EPIPE and truncate the reply.
function canWrite(socket: Socket): boolean {
  return !socket.destroyed && !socket.writableEnded;
}

/** The client took what was written, or is gone. */
function drained(socket: Socket): Promise<void> {
  return new Promise(resolve => {
    if (!canWrite(socket)) { resolve(); return; }
    const timer = setTimeout(() => socket.destroy(), STALLED_CLIENT_MS);
    const done = () => { clearTimeout(timer); socket.off("drain", done); socket.off("close", done); resolve(); };
    socket.once("drain", done);
    socket.once("close", done);
  });
}

type HeldWrite = string | Uint8Array | { execId: string; payload: string };

export interface ConnectedClient {
  id: string;
  socket: Socket;
  subscriptions: Set<string>;
  /** Lines waiting for the one sendRead is writing. */
  held?: HeldWrite[];
  /** Until that one is written. */
  sendingRead?: Promise<unknown>;
  /** Subscribed pages opened folded, so canonical refreshes can omit hidden work too. */
  foldedSubscriptions?: Set<string>;
  chatSubscriptions?: Set<string>;
  lines: LineSplitter;
  /** Per-connection UTF-8 state; bytes can split a character across reads. */
  decoder?: StringDecoder;
  capabilities: Set<"history-pagination" | ClientCapability>;
  /**
   * A /proxy link from another daemon (provider_proxy_hello). It gets only
   * provider-proxy events and errors, never broadcasts.
   */
  providerProxyLink?: boolean;
  /** A TUI on this machine (client_capabilities.localTerminal). */
  localTerminal?: boolean;
  /** It was sent a conversations_list: it asked for the state the daemon keeps clients up to date on (STATE_UPDATES). */
  hasState?: boolean;
  /** Single-use: the list this client already holds (sidebar-digest-sync). */
  sidebarDigest?: SidebarDigest;
  /** sidebar-incremental: the view the next bootstrap's first page is for (used once). */
  sidebarView?: SidebarViewHint;
  /**
   * An app client (docs/app-api.md): it gets only answers to its requests and
   * the events of conversations it subscribes to, never broadcasts.
   */
  app?: AppClientInfo;
  /** With scratchpad: hashes of the scratchpad contents this client holds (it said so, or was sent them). */
  scratchpadHashes?: Set<string>;
  /** With scratchpad: the drawing last sent to this client for each conversation, by hash. */
  scratchpadDrawings?: Map<string, string>;
  /** With drawings-shown: drawings sent and not yet answered. */
  drawingsUnshown?: number;
  /** Large queue payloads last written to this socket, by stable queue id. */
  queueImages?: Map<string, string[]>;
}

/**
 * Broadcasts that renew state a client gets whole when it asks (ping,
 * list_conversations). A program with one request (llm_complete, a
 * notification) never does, and gets none: they are up to MBs each. So is the
 * whole sidebar for clients without sidebar-state-patch.
 */
const STATE_UPDATES: ReadonlySet<Event["type"]> = new Set([
  "conversation_moved", "token_stats", "queue_updated", "tools_available", "user_macros", "usage_update", "connectivity_status",
]);

/** The first snapshot is self-contained. Later ones reuse only exact matches.
 * Keep metadata on the wire so changing the caption or dimensions still works. */
function queueSnapshot(client: ConnectedClient, event: QueueUpdatedEvent): QueueUpdatedEvent {
  const next = new Map<string, string[]>();
  const reuseImageIds: string[] = [];
  const messages = event.messages.map(message => {
    const images = message.images;
    if (!images?.some(image => image.base64.length >= 16 * 1024)) return message;
    const previous = client.queueImages?.get(message.id);
    next.set(message.id, images.map(image => image.base64));
    if (previous?.length !== images.length || !images.every((image, i) => image.base64 === previous[i])) return message;
    reuseImageIds.push(message.id);
    return { ...message, images: images.map(image => ({ ...image, base64: "" })) };
  });
  client.queueImages = next.size ? next : undefined;
  return reuseImageIds.length ? { ...event, messages, reuseImageIds } : event;
}

/** The conversation an event is about, when it names one. */
function eventConversationId(event: Event): string | undefined {
  const named = event as { convId?: unknown; summary?: { id?: unknown } };
  if (typeof named.convId === "string") return named.convId;
  if (named.summary && typeof named.summary.id === "string") return named.summary.id;
  return undefined;
}

export type CommandHandler = (client: ConnectedClient, command: Command) => void | Promise<void>;

// ── Usage fan-out ───────────────────────────────────────────────────

const lastBroadcastUsage = new WeakMap<object, Map<ProviderId, string>>();

/**
 * Usage is re-fetched after every turn and on response headers, and usually
 * comes back unchanged. Connected clients already hold the last value (new
 * ones get it in their bootstrap), so identical repeats are not re-sent.
 */
export function broadcastUsageUpdate(server: Pick<DaemonServer, "broadcast">, provider: ProviderId, usage: UsageData | null): void {
  let last = lastBroadcastUsage.get(server);
  if (!last) lastBroadcastUsage.set(server, last = new Map());
  const serialized = JSON.stringify(usage);
  if (last.get(provider) === serialized) return;
  last.set(provider, serialized);
  server.broadcast({ type: "usage_update", provider, usage });
}

// ── Server ──────────────────────────────────────────────────────────

export class DaemonServer {
  private server: Server | null = null;
  private clients = new Map<string, ConnectedClient>();
  private handler: CommandHandler;
  private socketPath: string;
  private closeListeners = new Set<(client: ConnectedClient) => void>();
  /** Hidden conversations' events reach only their subscribers (app-registry.ts). */
  private isHiddenConversation: (convId: string) => boolean = () => false;

  private commandsReceived = 0;

  constructor(socketPath: string, handler: CommandHandler) {
    this.socketPath = socketPath;
    this.handler = handler;
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Named pipes on Windows don't leave stale files — no cleanup needed
      if (!isWindows && existsSync(this.socketPath)) {
        try { unlinkSync(this.socketPath); } catch (err) {
          reject(new Error(`Cannot remove stale socket: ${err}`));
          return;
        }
      }

      this.server = createServer((socket) => this.onConnection(socket));
      this.server.on("error", (err) => {
        log("error", `server: ${err.message}`);
        reject(err);
      });
      this.server.listen(this.socketPath, () => {
        log("info", `server: listening on ${this.socketPath}`);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const client of this.clients.values()) client.socket.destroy();
    this.clients.clear();
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    // Named pipes on Windows don't leave stale files — no cleanup needed
    if (!isWindows && existsSync(this.socketPath)) {
      try { unlinkSync(this.socketPath); } catch { /* already gone */ }
    }
    log("info", "server: stopped");
  }

  // ── Connection lifecycle ────────────────────────────────────────

  private onConnection(socket: Socket): void {
    const id = `c${++clientIdCounter}`;
    const client: ConnectedClient = {
      id,
      socket,
      subscriptions: new Set(),
      lines: new LineSplitter(),
      decoder: new StringDecoder("utf8"),
      capabilities: new Set(),
    };
    this.clients.set(id, client);
    log("info", `server: ${id} connected (${this.clients.size} total)`);

    socket.on("data", (data) => this.onData(client, data));
    socket.on("close", () => {
      this.clients.delete(id);
      log("info", `server: ${id} disconnected (${this.clients.size} remaining)`);
      this.notifyClosed(client);
    });
    socket.on("error", (err) => {
      log("warn", `server: ${id} error: ${err.message}`);
      this.clients.delete(id);
      this.notifyClosed(client);
    });
  }

  private readonly closed = new WeakSet<ConnectedClient>();

  private notifyClosed(client: ConnectedClient): void {
    if (this.closed.has(client)) return;
    this.closed.add(client);
    for (const convId of client.subscriptions) this.unsubscribe(client, convId);
    for (const listener of this.closeListeners) {
      try { listener(client); } catch (err) {
        log("error", `server: close listener failed for ${client.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Told once when a connection closes. */
  onClientClosed(listener: (client: ConnectedClient) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  setHiddenConversationFilter(isHidden: (convId: string) => boolean): void {
    this.isHiddenConversation = isHidden;
  }

  /**
   * Whether a broadcast goes to this client: STATE_UPDATES only to one that has the state. App clients and hidden
   * conversations' events go only to subscribers; app clients also learn of a
   * daemon shutdown.
   */
  private receivesBroadcast(client: ConnectedClient, event: Event, convId: string | undefined, hidden: boolean): boolean {
    if (!client.app && !hidden) return client.hasState === true || !STATE_UPDATES.has(event.type);
    if (convId !== undefined && client.subscriptions.has(convId)) return true;
    return client.app !== undefined && event.type === "daemon_shutdown";
  }

  private onData(client: ConnectedClient, data: Buffer | string): void {
    const chunk = typeof data === "string" ? data : (client.decoder ??= new StringDecoder("utf8")).write(data);
    client.lines.push(chunk, (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.sendTo(client, { type: "error", message: "Invalid JSON" });
        return;
      }
      if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
        this.sendTo(client, { type: "error", message: "Invalid command: missing 'type'" });
        return;
      }
      const cmd = parsed as Command;
      this.commandsReceived++;
      // A failed handler still answers the request, so the client's pending
      // reqId (and any optimistic state keyed on it) settles instead of hanging.
      const fail = (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        log("error", `server: handler error for ${cmd.type}: ${message}`);
        const reqId = "reqId" in cmd && typeof cmd.reqId === "string" ? cmd.reqId : undefined;
        const convId = "convId" in cmd && typeof cmd.convId === "string" ? cmd.convId : undefined;
        this.sendTo(client, { type: "error", ...(reqId ? { reqId } : {}), ...(convId ? { convId } : {}), message });
      };
      try {
        const result = job(`command ${cmd.type}`, () => this.handler(client, cmd));
        if (result instanceof Promise) result.catch(fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  /** Resolves once clients stopped asking for a moment and took everything sent to them, or after `limitMs`. */
  async answered(limitMs: number): Promise<void> {
    const until = performance.now() + limitMs;
    let before: number;
    do {
      before = this.commandsReceived;
      await Bun.sleep(10);
    } while (performance.now() < until && (this.commandsReceived !== before || [...this.clients.values()].some(({ socket }) => socket.writableLength > 0)));
  }

  // ── Event dispatch ──────────────────────────────────────────────

  sendTo(client: ConnectedClient, event: Event, measureBytes = false): number {
    return job("send to client", () => this.write(client, event, measureBytes));
  }

  private readonly sendOne = (client: ConnectedClient, event: Event) => this.sendTo(client, event);

  /** Reuse a line only within this synchronous fan-out. An event may be
   * mutated before the next send, and several wire formats can coexist. */
  private multicast() {
    if (this.clients.size < 2) return this.sendOne;
    const lines = new Map<Event, string>();
    return (client: ConnectedClient, event: Event) => job("send to client", () => this.write(client, event, false, lines));
  }

  private write(client: ConnectedClient, event: Event, measureBytes: boolean, lines?: Map<Event, string>): number {
    if (!canWrite(client.socket)) return 0;
    if (event.type === "conversations_list") client.hasState = true;
    if (client.providerProxyLink && event.type !== "error" && !PROVIDER_PROXY_LINK_EVENT_TYPES.has(event.type)) return 0;
    try {
      if (event.type === "queue_updated" && client.capabilities.has("queue-image-reuse")) {
        const snapshot = queueSnapshot(client, event);
        if (snapshot !== event) lines = undefined; // Reused images depend on this particular connection.
        event = snapshot;
      }
      // A stalled read can outlast a client_bash deadline. Withdraw a
      // command still waiting here instead of starting it just to cancel it.
      if (client.held && (event.type === "client_exec_cancel" || event.type === "provider_proxy_client_exec_cancel")) {
        const { execId } = event;
        const index = client.held.findIndex(line => typeof line !== "string" && "execId" in line && line.execId === execId);
        if (index >= 0) {
          client.held.splice(index, 1);
          return 0;
        }
      }
      let payload = lines?.get(event);
      if (payload === undefined) {
        payload = JSON.stringify(event) + "\n";
        lines?.set(event, payload);
      }
      if (client.held) {
        client.held.push(event.type === "client_exec_request" || event.type === "provider_proxy_client_exec"
          ? { execId: event.execId, payload } : payload);
      } else client.socket.write(payload);
      return measureBytes ? Buffer.byteLength(payload) : 0;
    } catch {
      // Socket dead — client will be cleaned up on close.
      return 0;
    }
  }

  /** Send an event whose array `field` holds `items`: JSON, comma-separated. */
  sendWith<E extends Event>(client: ConnectedClient, event: E, field: keyof E & string, items: Uint8Array): void {
    if (!canWrite(client.socket) || (client.providerProxyLink && !PROVIDER_PROXY_LINK_EVENT_TYPES.has(event.type))) return;
    const { [field]: _empty, ...rest } = event;
    for (const data of [`${JSON.stringify(rest).slice(0, -1)},${JSON.stringify(field)}:[`, items, "]}\n"]) {
      if (client.held) client.held.push(data); else client.socket.write(data);
    }
  }

  /**
   * Send an event whose array `field` goes on with what `read` gives, a piece
   * at a time as the client takes them. What else is sent to the client
   * meanwhile follows it; a second one waits for the first. Returns the bytes
   * written.
   */
  async sendRead<E extends Event>(client: ConnectedClient, event: E, field: keyof E & string, read: StoredRead): Promise<number> {
    while (client.sendingRead) await client.sendingRead;
    const sending = this.writeRead(client, event, field, read);
    client.sendingRead = sending;
    try { return await sending; } finally { client.sendingRead = undefined; }
  }

  private async writeRead<E extends Event>(client: ConnectedClient, event: E, field: keyof E & string, read: StoredRead): Promise<number> {
    const { socket } = client;
    if (!canWrite(socket) || (client.providerProxyLink && !PROVIDER_PROXY_LINK_EVENT_TYPES.has(event.type))) { read.close(); return 0; }
    if (event.type === "conversations_list") client.hasState = true;
    const held: HeldWrite[] = client.held = [];
    const { [field]: first, ...rest } = event;
    const items = JSON.stringify(first).slice(1, -1);
    let bytes = 0;
    const write = (data: string | Uint8Array) => { bytes += data.length; return socket.write(data); };
    try {
      write(`${JSON.stringify(rest).slice(0, -1)},${JSON.stringify(field)}:[${items}`);
      let any = items !== "";
      // Both next() and a wait for drain can resume after the client left.
      while (canWrite(socket)) {
        const piece = await read.next();
        if (!canWrite(socket)) break;
        if (!piece) { write("]}\n"); break; }
        if (any) write(",");
        any = true;
        if (!write(piece) && !read.inMemory) await drained(socket);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `server: ${event.type} stopped: ${message}`);
      // The line stays broken, which clients skip; the error answers the request.
      const { reqId, convId } = event as { reqId?: string; convId?: string };
      if (canWrite(socket)) write(`\n${JSON.stringify({ type: "error", ...(reqId ? { reqId } : {}), ...(convId ? { convId } : {}), message })}\n`);
    } finally {
      read.close();
      client.held = undefined;
      if (canWrite(socket)) for (const line of held) {
        socket.write(typeof line !== "string" && "payload" in line ? line.payload : line);
      }
    }
    return bytes;
  }

  broadcast(event: Event): void {
    this.broadcastToClients(event);
  }

  /** broadcast() to everyone but `except`. */
  broadcastExcept(event: Event, except: ConnectedClient): void {
    this.broadcastToClients(event, except);
  }

  private broadcastToClients(event: Event, except?: ConnectedClient): void {
    const convId = eventConversationId(event);
    const hidden = convId !== undefined && this.isHiddenConversation(convId);
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client !== except && this.receivesBroadcast(client, event, convId, hidden)) send(client, event);
      // Hidden deletions need the subscription for delivery. Afterwards even
      // a requester answered separately has left the deleted conversation.
      if (event.type === "conversation_deleted") this.unsubscribe(client, event.convId);
    }
  }

  /** Only connections that asked for pushes; older clients poll with ping updateStatusOnly. */
  broadcastUpdateStatus(status: UpdateStatus): void {
    const send = this.multicast();
    const event = { type: "update_status" as const, status };
    for (const client of this.clients.values()) {
      if (client.capabilities.has("update-status-push")) send(client, event);
    }
  }

  /** Changed history revisions, to TUIs that keep opened pages (never app clients). */
  broadcastHistoryRevisions(revs: Record<string, string>): void {
    const send = this.multicast();
    const event = { type: "history_revisions" as const, revs };
    for (const client of this.clients.values()) {
      if (client.capabilities.has("history-revisions") && !client.app) send(client, event);
    }
  }

  /**
   * Send the compact reorder delta to capable clients. Materialize the legacy
   * full sidebar snapshot at most once, and only when an older client that has the list needs it.
   */
  broadcastSidebarItemsReordered(
    event: Extract<Event, { type: "sidebar_items_reordered" }>,
    legacyEvent: () => Extract<Event, { type: "conversation_moved" }>,
  ): void {
    let legacy: Extract<Event, { type: "conversation_moved" }> | undefined;
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client.app) continue;
      if (client.capabilities.has("sidebar-reorder-delta")) {
        send(client, event);
      } else if (client.hasState) {
        legacy ??= legacyEvent();
        send(client, legacy);
      }
    }
  }

  /**
   * Send structural sidebar upserts/removals to capable clients. Older clients
   * that have the list still receive the canonical full snapshot, materialized at most once.
   */
  broadcastSidebarStatePatched(
    event: Extract<Event, { type: "sidebar_state_patched" }>,
    legacyEvent: () => Extract<Event, { type: "conversation_moved" }>,
  ): void {
    let legacy: Extract<Event, { type: "conversation_moved" }> | undefined;
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client.app) continue;
      if (client.capabilities.has("sidebar-state-patch")) {
        send(client, event);
      } else if (client.hasState) {
        legacy ??= legacyEvent();
        send(client, legacy);
      }
    }
  }

  /**
   * Push token statistics only to clients that still expect them unprompted.
   * The snapshot is large and costly, so it is built at most once and only
   * when such a client is connected; capable clients ask with get_token_stats.
   */
  broadcastLegacyTokenStats(snapshot: () => TokenStatsSnapshot): void {
    let event: Extract<Event, { type: "token_stats" }> | undefined;
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client.capabilities.has("token-stats-on-demand") || client.providerProxyLink || client.app || !client.hasState) continue;
      send(client, event ??= { type: "token_stats", stats: snapshot() });
    }
  }

  sendToSubscribers(convId: string, event: Event): void {
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client.subscriptions.has(convId)) send(client, event);
    }
  }

  sendToSubscribersExcept(convId: string, event: Event, except: ConnectedClient): void {
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (client !== except && client.subscriptions.has(convId)) send(client, event);
    }
  }

  /** Send capability-appropriate canonical history without breaking older clients. */
  sendHistoryUpdatedToSubscribers(
    convId: string,
    legacyEvent: Extract<Event, { type: "history_updated" }> | null,
    paginatedEvent: Extract<Event, { type: "history_updated" }>,
  ): void {
    let budgetedEvent: Extract<Event, { type: "history_updated" }> | undefined;
    let foldedEvent: typeof paginatedEvent | undefined;
    let chatEvent: typeof paginatedEvent | undefined;
    const send = this.multicast();
    for (const client of this.clients.values()) {
      if (!client.subscriptions.has(convId)) continue;
      if (client.capabilities.has("history-block-pagination") && client.capabilities.has("history-pagination")) {
        if (client.foldedSubscriptions?.has(convId) && client.capabilities.has("history-folded-elision")) {
          if (client.chatSubscriptions?.has(convId)) {
            send(client, chatEvent ??= budgetHistoryUpdatedEvent(paginatedEvent, undefined, true, true));
          } else send(client, foldedEvent ??= budgetHistoryUpdatedEvent(paginatedEvent, undefined, true));
        } else {
          send(client, budgetedEvent ??= budgetHistoryUpdatedEvent(paginatedEvent));
        }
        continue;
      }
      const event = client.capabilities.has("history-pagination") ? paginatedEvent : legacyEvent;
      if (event) send(client, event); // Whole histories may already be streaming.
    }
  }

  /** Whether compatibility requires materializing a complete history refresh. */
  hasLegacyHistorySubscribers(convId: string): boolean {
    for (const client of this.clients.values()) {
      if (client.subscriptions.has(convId)
          && !client.capabilities.has("history-pagination")) return true;
    }
    return false;
  }

  hasLegacyUnwindSubscribers(convId: string): boolean {
    for (const client of this.clients.values()) {
      if (client.subscriptions.has(convId)
          && !client.capabilities.has("targeted-unwind")) return true;
    }
    return false;
  }

  /**
   * Deliver the small delta to capable clients. Legacy clients receive their
   * old summary event and, only when subscribed to this conversation, a full
   * history fallback. This compatibility path never writes the sidebar index.
   */
  deliverConversationUnwind(
    event: Extract<Event, { type: "conversation_unwound" }>,
    requester: ConnectedClient,
    requesterEvent: Extract<Event, { type: "conversation_unwound" }>,
    broadcast: boolean,
    legacyHistory?: {
      legacy: Extract<Event, { type: "history_updated" }>;
      paginated: Extract<Event, { type: "history_updated" }>;
    },
  ): void {
    const hidden = this.isHiddenConversation(event.convId);
    for (const client of this.clients.values()) {
      if (client !== requester && !broadcast) continue;
      if (client !== requester && (client.app || hidden) && !client.subscriptions.has(event.convId)) continue;
      if (client.capabilities.has("targeted-unwind")) {
        this.sendTo(client, client === requester ? requesterEvent : event);
        continue;
      }
      this.sendTo(client, { type: "conversation_updated", summary: event.summary });
      if (legacyHistory && client.subscriptions.has(event.convId)) {
        this.sendTo(client, client.capabilities.has("history-pagination")
          ? legacyHistory.paginated
          : legacyHistory.legacy);
      }
    }
  }

  // ── Subscriptions ───────────────────────────────────────────────

  subscribe(client: ConnectedClient, convId: string, folded?: boolean, chat?: boolean): void {
    // A pending load can finish after the connection's final unsubscribe.
    if (this.closed.has(client)) return;
    if (chat) (client.chatSubscriptions ??= new Set()).add(convId);
    else if (folded !== undefined) client.chatSubscriptions?.delete(convId);
    if (folded) (client.foldedSubscriptions ??= new Set()).add(convId);
    else if (folded === false) client.foldedSubscriptions?.delete(convId);
    if (client.subscriptions.has(convId)) return;
    client.subscriptions.add(convId);
    this.notifySubscription(client, convId, true);
  }

  unsubscribe(client: ConnectedClient, convId: string): void {
    client.foldedSubscriptions?.delete(convId);
    client.chatSubscriptions?.delete(convId);
    if (client.subscriptions.delete(convId)) this.notifySubscription(client, convId, false);
  }

  private subscriptionListeners = new Set<(client: ConnectedClient, convId: string, subscribed: boolean) => void>();

  private notifySubscription(client: ConnectedClient, convId: string, subscribed: boolean): void {
    for (const listener of this.subscriptionListeners) {
      try { listener(client, convId, subscribed); } catch (err) {
        log("error", `server: subscription listener failed for ${client.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Told when a client starts or stops following a conversation, including by disconnecting. */
  onSubscriptionChanged(listener: (client: ConnectedClient, convId: string, subscribed: boolean) => void): () => void {
    this.subscriptionListeners.add(listener);
    return () => this.subscriptionListeners.delete(listener);
  }

  /** Check if any connected client is subscribed to a conversation. */
  hasSubscribers(convId: string): boolean {
    for (const client of this.clients.values()) {
      if (client.subscriptions.has(convId)) return true;
    }
    return false;
  }

  get clientCount(): number { return this.clients.size; }

  /** The connected clients. */
  clientList(): ConnectedClient[] {
    return [...this.clients.values()];
  }
}
