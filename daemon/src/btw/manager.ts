// Conversation-owned, durable `/btw` aside threads.
//
// A session freezes the source conversation's provider replay and settings, then
// runs separate agent turns whose only tools are an explicit read-only
// allowlist. Its questions/answers are not appended to model-visible chat history,
// but the panel state is persisted by conversation until explicitly closed.

import type { BtwCloseCommand, BtwFollowupCommand, BtwQueryCommand, Event } from "../protocol";
import type { DaemonServer, ConnectedClient } from "../server";
import { runAgentLoop } from "../agent";
import { hasConfiguredCredentials } from "../auth";
import * as convStore from "../conversations";
import { onConversationRemoved, onConversationRemoving } from "../conversation-lifecycle";
import { log } from "../log";
import type { Block, Conversation, ConversationBtw, ConversationBtwTurn, ProviderId, StoredMessage } from "../messages";
import * as persistence from "../persistence";
import { BtwWorkspaceError, prepareBtwFollowupRun, prepareBtwRun, runBtw, type PreparedBtwRun } from "./runner";
import { cloneBtw, ensureConversationBtwTurns, syncConversationBtwFromTurn, textFromBtwBlocks } from "./blocks";
import { BtwRuntime } from "./runtime";
import { BtwStateStore } from "./state-store";
import type {
  BtwCloseResult,
  BtwSession,
  BtwSessionCallbacks,
  BtwSessionDependencies,
} from "./types";

export class BtwSessionManager {
  private readonly runtime = new BtwRuntime();
  private disposed = false;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly stateStore: BtwStateStore;
  private readonly dependencies: BtwSessionDependencies;
  private readonly removeConversationListener: () => void;
  private readonly removingConversationListener: () => void;

  constructor(
    private readonly server: DaemonServer,
    private readonly callbacks: BtwSessionCallbacks,
    dependencies: Partial<BtwSessionDependencies> = {},
  ) {
    this.dependencies = {
      runAgentLoop: dependencies.runAgentLoop ?? runAgentLoop,
      hasConfiguredCredentials: dependencies.hasConfiguredCredentials ?? hasConfiguredCredentials,
      loadConversationBtwState: dependencies.loadConversationBtwState ?? persistence.loadConversationBtwState,
      saveConversationBtwState: dependencies.saveConversationBtwState ?? persistence.saveConversationBtwState,
      writeChange: dependencies.writeChange ?? (dependencies.saveConversationBtwState ? undefined : persistence.btwWriter() ?? undefined),
    };
    this.stateStore = new BtwStateStore(this.dependencies);
    this.removeConversationListener = onConversationRemoved((convId) => this.removeConversation(convId));
    this.removingConversationListener = onConversationRemoving((convId) => {
      const session = this.runtime.get(convId);
      if (session?.running) session.abort.abort("conversation-being-removed");
    });
  }

  hasRunningProvider(provider: ProviderId): boolean {
    return this.runtime.hasRunningProvider(provider);
  }

  /** Authoritative durable state for conversation loads and catch-up snapshots. */
  getSnapshot(convId: string): ConversationBtw | null {
    return this.stateStore.getSnapshot(convId);
  }

  sendSnapshot(client: ConnectedClient, convId: string): void {
    this.server.sendTo(client, {
      type: "btw_snapshot",
      convId,
      btw: this.stateStore.getSnapshot(convId),
    });
  }

  /** Test/service cleanup; durable panels intentionally remain available afterward. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.removeConversationListener();
    this.removingConversationListener();
    this.runtime.dispose();
    this.stateStore.dispose();
  }

  /** Order only mutations of the same panel. A slow commit cannot hold
   * up another conversation, a page read, or an ordinary Stop. */
  private async ordered<T>(id: string, action: () => Promise<T>, cancelled: T): Promise<T> {
    const previous = this.pending.get(id);
    const next = Promise.withResolvers<void>();
    this.pending.set(id, next.promise);
    try {
      if (previous) await previous;
      return this.disposed ? cancelled : await action();
    } finally {
      if (this.pending.get(id) === next.promise) this.pending.delete(id);
      next.resolve();
    }
  }

  close(client: ConnectedClient, convId: string, requestedSessionId?: string, notify = true,
    target: Pick<BtwCloseCommand, "expectedTurnId" | "reqId"> = {}): Promise<BtwCloseResult> {
    return this.ordered(convId, () => this.closePanel(client, convId, requestedSessionId, notify, target), "failed");
  }

  private async closePanel(client: ConnectedClient, convId: string, requestedSessionId: string | undefined, notify: boolean,
    target: Pick<BtwCloseCommand, "expectedTurnId" | "reqId">): Promise<BtwCloseResult> {
    const state = this.stateStore.get(convId);
    if (!state || (requestedSessionId && requestedSessionId !== state.sessionId)) {
      // A targeted close is idempotent. A replay after an ambiguous disconnect
      // still receives confirmation even when the original close already won.
      if (notify && requestedSessionId) {
        if (!this.stateStore.hasSeen(convId, requestedSessionId) && !await this.stateStore.commit(convId, requestedSessionId)) {
          this.sendSnapshot(client, convId);
          this.server.sendTo(client, { type: "error", convId, message: "Failed to persist BTW close; it will be retried after reconnect." });
          return "failed";
        }
        this.server.sendTo(client, {
          type: "btw_mutation_settled",
          reqId: target.reqId,
          convId,
          sessionId: requestedSessionId,
          mutation: "close",
        });
        this.emit(convId, { type: "btw_closed", convId, sessionId: requestedSessionId }, [client]);
        if (state && target.expectedTurnId !== undefined) this.sendSnapshot(client, convId);
      }
      return "already_closed";
    }

    if (target.expectedTurnId !== undefined && target.expectedTurnId !== (state.turns?.at(-1)?.id ?? state.sessionId)) {
      if (notify) this.refuse(client, { type: "btw_close", convId, sessionId: state.sessionId, reqId: target.reqId },
        "The aside has a newer question. It is still open.");
      return "failed";
    }
    const session = this.runtime.get(convId);
    if (!await this.stateStore.commit(convId, state.sessionId, null)) {
      this.server.sendTo(client, { type: "btw_snapshot", convId, btw: { ...state } });
      this.server.sendTo(client, { type: "error", convId, message: "Failed to persist BTW close; it will be retried after reconnect." });
      return "failed";
    }
    if (session?.id === state.sessionId) {
      this.runtime.delete(convId);
      if (session.running) session.abort.abort("btw-closed");
    }
    if (notify) {
      this.server.sendTo(client, {
        type: "btw_mutation_settled",
        reqId: target.reqId,
        convId,
        sessionId: state.sessionId,
        mutation: "close",
      });
      this.emit(
        convId,
        { type: "btw_closed", convId, sessionId: state.sessionId },
        this.runtime.requesterList(session, client),
      );
    }
    if (session) this.runtime.clearRequesters(session);
    log("info", `btw: closed session ${state.sessionId} for ${convId}${session?.running ? " (interrupted)" : ""}`);
    return "closed";
  }

  /** `older`: the messages before those in memory (readOlderMessages). */
  start(client: ConnectedClient, command: BtwQueryCommand, older?: readonly StoredMessage[]): Promise<void> {
    return this.ordered(command.convId, () => this.startTurn(client, command, older), undefined);
  }

  private async startTurn(client: ConnectedClient, command: BtwQueryCommand, older?: readonly StoredMessage[]): Promise<void> {
    const existingState = this.stateStore.get(command.convId);
    if (this.stateStore.hasSeen(command.convId, command.sessionId)) {
      if (this.stateStore.wasRefused(command.convId, command.sessionId)) {
        this.refuse(client, command, "The earlier aside question was not sent.");
        return;
      }
      // Session ids are stable mutation ids. Replaying an ambiguous query must
      // catch the requester up, not restart provider work, overwrite a newer
      // session, or resurrect a panel that another client already closed.
      const existingSession = existingState?.sessionId === command.sessionId
        ? this.runtime.get(command.convId)
        : undefined;
      if (existingSession) this.runtime.addRequester(existingSession, client);
      this.server.sendTo(client, {
        type: "btw_mutation_settled",
        reqId: command.reqId,
        convId: command.convId,
        sessionId: command.sessionId,
        mutation: "start",
      });
      this.server.sendTo(client, {
        type: "btw_snapshot",
        convId: command.convId,
        btw: this.stateStore.getSnapshot(command.convId),
      });
      return;
    }

    // Deletion retains the receipts above through undo. An unseen
    // question has no panel to display its text, so return it to its author.
    const conv = convStore.get(command.convId);
    if (!conv) return this.rejectQuestion(client, command, "This conversation is gone. Your question was not sent.");
    const query = command.query.trim();
    if (command.requireAbsent && existingState) {
      return this.rejectQuestion(client, command, "Another aside is already open. Your question was not sent.");
    }

    const startFailure = !query
      ? "Usage: /btw <query>"
      : this.callbacks.cannotStart?.(conv.provider)
        ?? (!this.dependencies.hasConfiguredCredentials(conv.provider)
          ? `Not authenticated for provider ${conv.provider}.`
          : null);
    if (startFailure) {
      return this.replaceWithError(client, command, conv, query, startFailure);
    }

    // Freeze every source setting and all replay data before starting any async
    // work. The live conversation may continue streaming and mutating afterward.
    let prepared: ReturnType<typeof prepareBtwRun>;
    try {
      prepared = prepareBtwRun(conv, command, query, older);
    } catch (error) {
      if (!(error instanceof BtwWorkspaceError)) throw error;
      return this.replaceWithError(client, command, conv, query, error.message);
    }

    const abort = new AbortController();
    const session: BtwSession = {
      id: command.sessionId,
      turnId: command.sessionId,
      convId: command.convId,
      provider: prepared.provider,
      abort,
      running: true,
      requesters: new Map(),
    };
    this.runtime.addRequester(session, client);
    const turn: ConversationBtwTurn = {
      id: command.sessionId,
      query,
      startedAt: command.startedAt,
      endedAt: null,
      phase: "running",
      blocks: [],
      text: "",
      status: "Thinking…",
    };
    const state: ConversationBtw = {
      sessionId: command.sessionId,
      provider: prepared.provider,
      model: prepared.model,
      query: turn.query,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      phase: turn.phase,
      blocks: turn.blocks,
      text: turn.text,
      status: turn.status,
      turns: [turn],
    };
    // A new query atomically replaces only this conversation's prior panel. If
    // the durable write fails, keep the previous session alive and authoritative.
    const previousState = this.stateStore.get(command.convId);
    const previousSession = this.runtime.get(command.convId);
    if (!await this.stateStore.commit(command.convId, command.sessionId, state)) {
      this.runtime.clearRequesters(session);
      this.server.sendTo(client, {
        type: "btw_snapshot",
        convId: command.convId,
        btw: previousState ? { ...previousState } : null,
      });
      this.server.sendTo(client, { type: "error", convId: command.convId, message: "Failed to persist BTW start; it will be retried after reconnect." });
      return;
    }
    if (!this.installSession(client, command, session, state)) return;
    if (previousSession?.running) previousSession.abort.abort("btw-replaced");
    if (previousState) {
      this.emit(command.convId, {
        type: "btw_closed",
        convId: command.convId,
        sessionId: previousState.sessionId,
      }, this.runtime.requesterList(previousSession, client));
    }
    if (previousSession) this.runtime.clearRequesters(previousSession);
    this.launchTurn(prepared, state, turn, session, "start");
  }

  /** Append a question to a retained BTW panel without replacing its identity/history. */
  followup(client: ConnectedClient, command: BtwFollowupCommand, older?: readonly StoredMessage[]): Promise<void> {
    return this.ordered(command.convId, () => this.followupTurn(client, command, older), undefined);
  }

  private async followupTurn(client: ConnectedClient, command: BtwFollowupCommand, older?: readonly StoredMessage[]): Promise<void> {
    const conv = convStore.get(command.convId);
    const existing = this.stateStore.get(command.convId);

    if (this.stateStore.hasSeen(command.convId, command.turnId)) {
      if (this.stateStore.wasRefused(command.convId, command.turnId)) {
        this.refuse(client, command, "The earlier follow-up was not sent.");
        return;
      }
      const live = this.runtime.get(command.convId);
      if (live?.id === command.sessionId && live.turnId === command.turnId) {
        this.runtime.addRequester(live, client);
      }
      this.server.sendTo(client, {
        type: "btw_mutation_settled",
        reqId: command.reqId,
        convId: command.convId,
        sessionId: command.sessionId,
        turnId: command.turnId,
        mutation: "followup",
      });
      this.sendSnapshot(client, command.convId);
      return;
    }

    if (!conv || !existing || existing.sessionId !== command.sessionId) {
      return this.rejectQuestion(client, command, !conv
        ? `Conversation ${command.convId} not found`
        : "That /btw session is no longer open.");
    }
    if (command.expectedTurnId !== undefined && command.expectedTurnId !== (existing.turns?.at(-1)?.id ?? existing.sessionId)) {
      return this.rejectQuestion(client, command, "The aside changed. Your follow-up was not sent.");
    }
    if (existing.phase === "running" || this.runtime.get(command.convId)?.running) {
      return this.rejectQuestion(client, command, "Wait for the current /btw answer before asking a follow-up.");
    }

    const query = command.query.trim();
    const startFailure = !query
      ? "Usage: /btw <query>"
      : this.callbacks.cannotStart?.(conv.provider)
        ?? (!this.dependencies.hasConfiguredCredentials(conv.provider)
          ? `Not authenticated for provider ${conv.provider}.`
          : null);
    if (startFailure) {
      return this.appendFollowupError(client, command, existing, query, startFailure);
    }

    const nextState = cloneBtw(existing);
    ensureConversationBtwTurns(nextState);
    let prepared: PreparedBtwRun;
    try {
      prepared = prepareBtwFollowupRun(conv, command, nextState, query, older);
    } catch (error) {
      if (!(error instanceof BtwWorkspaceError)) throw error;
      return this.appendFollowupError(client, command, existing, query, error.message);
    }

    const turn: ConversationBtwTurn = {
      id: command.turnId,
      query,
      startedAt: command.startedAt,
      endedAt: null,
      phase: "running",
      blocks: [],
      text: "",
      status: "Thinking…",
    };
    nextState.turns!.push(turn);
    syncConversationBtwFromTurn(nextState, turn);
    const session: BtwSession = {
      id: command.sessionId,
      turnId: command.turnId,
      convId: command.convId,
      provider: prepared.provider,
      abort: new AbortController(),
      running: true,
      requesters: new Map(),
    };
    this.runtime.addRequester(session, client);
    if (!await this.stateStore.commit(command.convId, command.turnId, nextState)) {
      this.runtime.clearRequesters(session);
      this.sendSnapshot(client, command.convId);
      this.server.sendTo(client, { type: "error", convId: command.convId, message: "Failed to persist BTW follow-up; it will be retried after reconnect." });
      return;
    }

    if (!this.installSession(client, command, session, nextState)) return;
    this.launchTurn(prepared, nextState, turn, session, "followup");
  }

  /** Shutdown or conversation removal can run after the writer has
   * committed the panel, before the caller resumes to launch it. */
  private installSession(client: ConnectedClient, command: BtwQueryCommand | BtwFollowupCommand,
    session: BtwSession, state: ConversationBtw): boolean {
    if (this.disposed) {
      this.runtime.clearRequesters(session);
      return false;
    }
    const current = this.stateStore.get(session.convId) === state;
    if (current) this.runtime.set(session.convId, session);
    else this.runtime.clearRequesters(session);
    this.server.sendTo(client, {
      type: "btw_mutation_settled",
      reqId: command.reqId,
      convId: command.convId,
      sessionId: command.sessionId,
      ...(command.type === "btw_followup"
        ? { mutation: "followup", turnId: command.turnId } as const
        : { mutation: "start" } as const),
    });
    if (!current) this.sendSnapshot(client, command.convId);
    return current;
  }

  private launchTurn(
    prepared: PreparedBtwRun,
    state: ConversationBtw,
    turn: ConversationBtwTurn,
    session: BtwSession,
    kind: "start" | "followup",
  ): void {
    const convId = session.convId;
    this.runtime.beginProvider(prepared.provider);
    if (kind === "start") {
      this.emit(convId, {
        type: "btw_started",
        sessionId: session.id,
        convId,
        query: turn.query,
        provider: prepared.provider,
        model: prepared.model,
        startedAt: turn.startedAt,
      }, [...session.requesters.keys()]);
    } else {
      this.emit(convId, {
        type: "btw_followup_started",
        sessionId: session.id,
        turnId: session.turnId,
        convId,
        query: turn.query,
        startedAt: turn.startedAt,
      }, [...session.requesters.keys()]);
    }

    const isCurrent = () => (
      this.runtime.isCurrent(convId, session)
      && this.stateStore.get(convId) === state
      && state.sessionId === session.id
      && state.turns?.at(-1) === turn
      && turn.id === session.turnId
    );
    const syncLatest = () => syncConversationBtwFromTurn(state, turn);
    const sendStatus = (status: string) => {
      if (!isCurrent()) return;
      turn.status = status;
      syncLatest();
      this.stateStore.persistSoon(convId);
      this.emit(convId, {
        type: "btw_status",
        convId,
        sessionId: session.id,
        turnId: session.turnId,
        status,
      }, [...session.requesters.keys()]);
    };
    const persistProgress = () => this.stateStore.persistSoon(convId);
    const matchingBlock = (type: "text" | "thinking"): Extract<Block, { type: "text" | "thinking" }> => {
      const last = turn.blocks?.at(-1);
      if (last?.type === type) return last;
      const block: Extract<Block, { type: "text" | "thinking" }> = { type, text: "" };
      (turn.blocks ??= []).push(block);
      syncLatest();
      return block;
    };
    const sendBlocks = (blocks: Block[]) => {
      if (!isCurrent()) return;
      turn.blocks = structuredClone(blocks);
      turn.text = textFromBtwBlocks(turn.blocks);
      syncLatest();
      persistProgress();
      this.emit(convId, {
        type: "btw_content",
        convId,
        sessionId: session.id,
        turnId: session.turnId,
        text: turn.text,
        blocks: structuredClone(turn.blocks),
      }, [...session.requesters.keys()]);
    };

    log("info", `btw: starting ${kind === "followup" ? "follow-up " : ""}turn ${session.turnId} in session ${session.id} for ${convId} (${prepared.provider}/${prepared.model}, snapshot=${prepared.snapshotSize})`);
    sendStatus("Thinking…");

    void runBtw(prepared, this.dependencies.runAgentLoop, session.abort.signal, {
      onStatus: sendStatus,
      onBlockStart: (blockType) => {
        if (!isCurrent()) return;
        (turn.blocks ??= []).push({ type: blockType, text: "" });
        syncLatest();
        persistProgress();
        this.emit(convId, {
          type: "btw_block_start",
          convId,
          sessionId: session.id,
          turnId: session.turnId,
          blockType,
        }, [...session.requesters.keys()]);
      },
      onTextChunk: (text) => {
        if (!isCurrent()) return;
        matchingBlock("text").text += text;
        turn.text += text;
        syncLatest();
        persistProgress();
        this.emit(convId, { type: "btw_text_chunk", convId, sessionId: session.id, turnId: session.turnId, text }, [...session.requesters.keys()]);
      },
      onThinkingChunk: (text) => {
        if (!isCurrent()) return;
        matchingBlock("thinking").text += text;
        syncLatest();
        persistProgress();
        this.emit(convId, { type: "btw_thinking_chunk", convId, sessionId: session.id, turnId: session.turnId, text }, [...session.requesters.keys()]);
      },
      onBlocksUpdate: sendBlocks,
      onToolCall: (block) => {
        if (!isCurrent()) return;
        (turn.blocks ??= []).push(structuredClone(block));
        syncLatest();
        persistProgress();
        this.emit(convId, {
          type: "btw_tool_call",
          convId,
          sessionId: session.id,
          turnId: session.turnId,
          toolCallId: block.toolCallId,
          toolName: block.toolName,
          input: block.input,
          summary: block.summary,
          ...(block.presentation ? { presentation: block.presentation } : {}),
        }, [...session.requesters.keys()]);
      },
      onToolResult: (block) => {
        if (!isCurrent()) return;
        (turn.blocks ??= []).push(structuredClone(block));
        syncLatest();
        persistProgress();
        this.emit(convId, {
          type: "btw_tool_result",
          convId,
          sessionId: session.id,
          turnId: session.turnId,
          toolCallId: block.toolCallId,
          toolName: block.toolName,
          output: block.output,
          isError: block.isError,
        }, [...session.requesters.keys()]);
      },
      onHeaders: headers => { if (!this.disposed) this.callbacks.onHeaders(prepared.provider, headers); },
    }).then(blocks => {
      if (!isCurrent()) return;
      session.running = false;
      sendBlocks(blocks);
      const endedAt = Date.now();
      turn.phase = "complete";
      turn.status = "Complete";
      turn.endedAt = endedAt;
      syncLatest();
      this.stateStore.persistNow(convId);
      this.emit(convId, { type: "btw_finished", convId, sessionId: session.id, turnId: session.turnId, endedAt }, [...session.requesters.keys()]);
      this.runtime.delete(convId);
      this.runtime.clearRequesters(session);
      log("info", `btw: completed turn ${session.turnId} in session ${session.id} for ${convId}`);
    }).catch(error => {
      // Providers may raise AbortError without this session being closed.
      if (!isCurrent() || session.abort.signal.aborted) return;
      session.running = false;
      const message = error instanceof Error ? error.message : String(error);
      const endedAt = Date.now();
      turn.phase = "error";
      turn.status = message;
      turn.endedAt = endedAt;
      syncLatest();
      this.stateStore.persistNow(convId);
      this.emit(convId, { type: "btw_error", convId, sessionId: session.id, turnId: session.turnId, message, endedAt }, [...session.requesters.keys()]);
      this.runtime.delete(convId);
      this.runtime.clearRequesters(session);
      log("warn", `btw: turn ${session.turnId} in session ${session.id} failed: ${message}`);
    }).finally(() => {
      this.runtime.finishProvider(prepared.provider);
      if (this.disposed) return;
      try {
        this.callbacks.onComplete(prepared.provider);
      } catch (error) {
        log("warn", `btw: completion callback failed for ${prepared.provider}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  private async rejectQuestion(client: ConnectedClient, command: BtwFollowupCommand | BtwQueryCommand, message: string): Promise<void> {
    const id = command.type === "btw_query" ? command.sessionId : command.turnId;
    if (!await this.stateStore.commit(command.convId, id, undefined, true)) {
      this.sendSnapshot(client, command.convId);
      this.server.sendTo(client, { type: "error", convId: command.convId, message: "Failed to save the aside receipt. It will be retried after reconnect." });
      return;
    }
    this.refuse(client, command, message);
  }

  private refuse(client: ConnectedClient, command: BtwFollowupCommand | BtwQueryCommand | (BtwCloseCommand & { sessionId: string }), message: string): void {
    const { reqId, convId, sessionId } = command;
    this.server.sendTo(client, {
      type: "btw_mutation_settled", convId, sessionId, reqId, refusal: message,
      mutation: command.type === "btw_query" ? "start" : command.type === "btw_followup" ? "followup" : "close",
      ...(command.type === "btw_followup" ? { turnId: command.turnId } : {}),
    });
    this.sendSnapshot(client, convId);
    this.server.sendTo(client, { type: "error", reqId, convId, message });
  }

  private async appendFollowupError(
    client: ConnectedClient,
    command: BtwFollowupCommand,
    existing: ConversationBtw,
    query: string,
    message: string,
  ): Promise<void> {
    const endedAt = Date.now();
    const nextState = cloneBtw(existing);
    const turns = ensureConversationBtwTurns(nextState);
    const turn: ConversationBtwTurn = {
      id: command.turnId,
      query,
      startedAt: command.startedAt,
      endedAt,
      phase: "error",
      blocks: [],
      text: "",
      status: message,
    };
    turns.push(turn);
    syncConversationBtwFromTurn(nextState, turn);
    if (!await this.stateStore.commit(command.convId, command.turnId, nextState)) {
      this.sendSnapshot(client, command.convId);
      this.server.sendTo(client, { type: "error", convId: command.convId, message: "Failed to persist BTW follow-up error; it will be retried after reconnect." });
      return;
    }
    this.server.sendTo(client, {
      type: "btw_mutation_settled",
      reqId: command.reqId,
      convId: command.convId,
      sessionId: command.sessionId,
      turnId: command.turnId,
      mutation: "followup",
    });
    this.emit(command.convId, {
      type: "btw_followup_started",
      sessionId: command.sessionId,
      turnId: command.turnId,
      convId: command.convId,
      query,
      startedAt: command.startedAt,
    }, [client]);
    this.emit(command.convId, {
      type: "btw_error",
      convId: command.convId,
      sessionId: command.sessionId,
      turnId: command.turnId,
      message,
      endedAt,
    }, [client]);
  }

  private async replaceWithError(
    client: ConnectedClient,
    command: BtwQueryCommand,
    conv: Conversation,
    query: string,
    message: string,
  ): Promise<void> {
    const endedAt = Date.now();
    const turn: ConversationBtwTurn = {
      id: command.sessionId,
      query,
      startedAt: command.startedAt,
      endedAt,
      phase: "error",
      blocks: [],
      text: "",
      status: message,
    };
    const btw: ConversationBtw = {
      sessionId: command.sessionId,
      provider: conv.provider,
      model: conv.model,
      query: turn.query,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      phase: turn.phase,
      blocks: turn.blocks,
      text: turn.text,
      status: turn.status,
      turns: [turn],
    };
    const previousState = this.stateStore.get(command.convId);
    const previousSession = this.runtime.get(command.convId);
    if (!await this.stateStore.commit(command.convId, command.sessionId, btw)) {
      this.server.sendTo(client, {
        type: "btw_snapshot",
        convId: command.convId,
        btw: previousState ? { ...previousState } : null,
      });
      this.server.sendTo(client, { type: "error", convId: command.convId, message: "Failed to persist BTW error state; it will be retried after reconnect." });
      return;
    }
    this.runtime.delete(command.convId);
    if (previousSession?.running) previousSession.abort.abort("btw-replaced");
    this.server.sendTo(client, {
      type: "btw_mutation_settled",
      reqId: command.reqId,
      convId: command.convId,
      sessionId: command.sessionId,
      mutation: "start",
    });
    if (previousState) {
      this.emit(command.convId, {
        type: "btw_closed",
        convId: command.convId,
        sessionId: previousState.sessionId,
      }, this.runtime.requesterList(previousSession, client));
    }
    if (previousSession) this.runtime.clearRequesters(previousSession);
    this.emit(command.convId, { type: "btw_snapshot", convId: command.convId, btw: { ...btw } }, [client]);
    this.emit(command.convId, {
      type: "btw_error",
      convId: command.convId,
      sessionId: command.sessionId,
      message,
      endedAt,
    }, [client]);
  }

  private emit(convId: string, event: Event, requesters: readonly ConnectedClient[] = []): void {
    this.server.sendToSubscribers(convId, event);
    for (const client of requesters) {
      if (!client.subscriptions.has(convId)) this.server.sendTo(client, event);
    }
  }

  private removeConversation(convId: string): void {
    const session = this.runtime.get(convId);
    if (session?.running) session.abort.abort("conversation-removed");
    if (session) this.runtime.clearRequesters(session);
    this.runtime.delete(convId);
    // Keep accepted-session receipts across recoverable trash/undo. They prevent
    // a disconnected client from resurrecting deleted work if this ID is restored.
    this.stateStore.remove(convId);
  }
}
