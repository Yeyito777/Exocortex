/**
 * Claude Code processes that outlive a turn.
 *
 * Claude Code runs background tasks (`run_in_background` shells, background
 * agents) inside its own process and starts a turn of its own when one
 * finishes. So a turn that leaves background tasks running keeps its process:
 * the conversation's next turns send their prompts into it, its tasks show as
 * the conversation's tasks, and when Claude Code starts a turn by itself the
 * daemon queues a notification message whose turn shows that work. Without
 * background tasks a process still stays briefly after its turn ends or is
 * interrupted, so queued and steering messages continue in it.
 *
 * Messages queued for the next turn while a turn runs are sent into it as
 * they are queued, and Claude Code takes them in at its next tool boundary,
 * as typed input in Claude Code itself (or runs them right after the turn's
 * result, which then goes on to answer them too). One edited or unqueued
 * before Claude Code took it is withdrawn.
 *
 * A process run by a relay (relay.ts) also outlives the daemon. A restart
 * detaches it instead of interrupting its turn, and the next daemon adopts it:
 * the relay replays what the old daemon had not saved, and replaying the
 * conversation shows the rest of the turn.
 */

import { createHash, randomUUID } from "node:crypto";
import { totalmem } from "os";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createAbortError, createDetachedTurnError, isDetachedTurnError } from "../../abort";
import type { ToolExecutor } from "../../agent";
import { readLinuxProcesses } from "../../commands";
import { restoreRunningBackgroundTask, setBackgroundTaskActive } from "../../conversation-activity";
import { getDaemonShutdownMode } from "../../daemon-lifecycle";
import { log } from "../../log";
import { buildUserContent, type ApiMessage } from "../../messages";
import type { QueuedInput, QueuedInputSource, StreamResult } from "../types";
import type { HostToolBinding } from "./host-tools";
import { buildClaudeUserContent, buildLiveSessionContent, buildQueuedInputContent, trailingUserMessages } from "./prompt";
import { hasOtherProviderTurns } from "../handoff";
import type { ClaudeRelay } from "./relay-client";
import { MAIN_ACCOUNT_ID } from "./accounts";
import { ApiCreditUsageMeter, type ApiCreditKey } from "./api-credits";
import { endsInterruptedTurn, REPLAYED_FIELD, resultPromptUuids, startsClaudeTurn, type RelayHistoryMark, type RelayResumePoint } from "./relay-protocol";
import { claudeSessionDir, SessionReminders } from "./session-reminders";
import { agentTitlesInHistory, answersPrompt, commitInterruptedRound, finalizeClaudeStream, pushClaudeMessage, takeQueuedInput, type ClaudeStreamState } from "./stream";
import type { AnthropicAssistantProviderData } from "./types";

type SdkRecord = Record<string, unknown>;
type SdkContent = SDKUserMessage["message"]["content"];
type ResumeData = AnthropicAssistantProviderData["anthropic"];

/** Query controls the SDK has without declaring them. */
interface QueuedInputControls {
  /** Withdraw a sent message Claude Code has not taken yet; false once it has. */
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  /** With cancelQueued, also withdraws every sent message it has not taken yet. */
  interrupt(options?: { cancelQueued?: boolean }): Promise<unknown>;
}

export type ClaudeRuntime = Pick<Query, "stopTask" | "backgroundTasks" | "close"> & QueuedInputControls & AsyncIterable<unknown>;
export type StartClaudeRuntime = (input: AsyncIterable<SDKUserMessage>, binding: () => Promise<HostToolBinding>) => ClaudeRuntime;

export interface ClaudeCodeSessionHooks {
  /** A conversation's task list changed. */
  tasksChanged(convId: string): void;
  /** Queue a turn to show work Claude Code started by itself; false when the conversation cannot take one. */
  wake(convId: string, text: string, wakeId: string): false | Promise<unknown>;
  /** Withdraw a queued wake whose work another turn already showed. */
  cancelWake(convId: string, wakeId: string): void;
  /** Claude Code refused to move a tool call to the background. */
  backgroundFailed(convId: string, reason: string): void;
}

export interface ClaudeCodeSessionOptions {
  /** The relay running the process; one that has said hello was started by an earlier daemon. */
  relay?: ClaudeRelay | null;
  /** Where the process forked its session. */
  resume?: ResumeData | null;
  /** For a new session (no resume point), the history it was started with. */
  history?: RelayHistoryMark | null;
  /** What Exocortex appended to Claude Code's system prompt when the process started. */
  system?: string;
  /** Claude account (accounts.ts) the process is signed in as; default `main`. */
  account?: string;
  /** The API-credit key (api-credits.ts) the process bills instead of the account's subscription. */
  apiCredit?: ApiCreditKey | null;
  /**
   * Stay running between turns instead of closing when idle (ephemeral app
   * conversations, which keep no session files to resume from). Closed when
   * the conversation ends, or by a turn needing other settings.
   */
  keepAlive?: boolean;
}

/** What a turn sends into a running process. */
export type LiveTurnInput =
  | { kind: "prompt"; content: SdkContent; messages: ApiMessage[] }
  /** Show the turn Claude Code is running by itself. */
  | { kind: "wake"; through?: SdkRecord }
  /** Only messages the process already has. */
  | { kind: "none" };

/** Claude Code keeps the watchdog quiet through long tool calls while it runs. */
export const HEARTBEAT_INTERVAL_MS = 60_000;

/**
 * How long processes without background tasks stay after their turn, so the
 * conversation's next turn (a follow-up, a late notification) runs in them
 * instead of starting and forking a new one. Kept under the prompt cache's
 * hour, so an idle process never pins a conversation to its Claude account
 * longer than its warm cache already does (routing.ts).
 */
export interface ClaudeIdlePolicy {
  /** A process idle this long closes. */
  keepMs: number;
  /** At most this many idle processes stay; past it the one idle longest closes. */
  maxIdle: number;
  /** Past this much memory (every live process, in bytes), idle processes close, idle longest first. */
  maxRssBytes: number;
}

/** Thirty minutes, at most 12 idle, and every live process together within a fifth of the machine's memory. */
const DEFAULT_IDLE_POLICY: ClaudeIdlePolicy = { keepMs: 30 * 60_000, maxIdle: 12, maxRssBytes: Math.round(totalmem() / 5) };
let idlePolicy = DEFAULT_IDLE_POLICY;
let readMemory = processTreesMemory;
let memoryCheckMs = 5_000;

export function setClaudeIdlePolicyForTest(policy: Partial<ClaudeIdlePolicy> | null, memory?: typeof processTreesMemory): void {
  // A previous suite can have closed its sessions while their five-second
  // memory check is still pending. It would suppress this policy's check.
  if (memoryCheck) clearTimeout(memoryCheck);
  memoryCheck = null;
  idlePolicy = policy ? { ...DEFAULT_IDLE_POLICY, ...policy } : DEFAULT_IDLE_POLICY;
  readMemory = memory ?? processTreesMemory;
  memoryCheckMs = policy ? 5 : 5_000;
}
/** How long an interrupted turn may take to end before its process is given up. */
const INTERRUPT_GRACE_MS = 30_000;
/** How long a host tool call from a turn Claude Code started waits for that turn to be shown. */
const BINDING_WAIT_MS = 60_000;
/** Allow in-flight receipts to follow a replayed result without waiting on an unsent prompt. */
const RECEIPT_GRACE_MS = 100;
/** The relay saw this send leave the old SDK. Allow more time for Claude Code to process it. */
const RELAY_RECEIPT_GRACE_MS = 500;
const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "stopped", "killed"]);
/** Claude Code's shell tools, whose running calls can move to the background. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
/**
 * How Claude Code reports a background command it stopped by itself (at its
 * time limit, or short of memory), which it answers with a turn. A task
 * stopped on request is reported by its description and gets no turn.
 */
const SELF_STOPPED_SUMMARY = /^Background command ".*" was stopped/s;
/** Claude Code's background task types, named for what runs them. */
const BACKGROUND_TASK_TOOLS: Record<string, string> = {
  local_bash: "Bash",
  local_agent: "Agent",
  remote_agent: "Agent",
  in_process_teammate: "Agent",
  local_workflow: "Workflow",
  monitor_mcp: "Monitor",
  monitor_ws: "Monitor",
  mcp_task: "MCP",
  dream: "Dream",
};
/** Tasks run by an agent rather than a command, reported like Exocortex subagents. */
const AGENT_TASK_TOOLS = new Set(["Agent", "Workflow"]);
/** How much of an agent's final report a completion notification carries, as for Exocortex subagents. */
const AGENT_RESULT_CHARS = 6000;
const WAKE_AUTOMATION_KIND = "background_task_completion";
const WAKE_KEY_PREFIX = "wake:";

let hooks: ClaudeCodeSessionHooks | null = null;
const sessions = new Map<string, ClaudeCodeSession>();

export function configureClaudeCodeSessions(next: ClaudeCodeSessionHooks | null): void {
  hooks = next;
}

export function getClaudeCodeSession(convId: string): ClaudeCodeSession | undefined {
  return sessions.get(convId);
}

/** Start a process for a conversation (or adopt one), replacing any it still had. */
export function openClaudeCodeSession(
  convId: string | undefined,
  key: string,
  start: StartClaudeRuntime,
  options: ClaudeCodeSessionOptions = {},
): ClaudeCodeSession {
  if (convId) sessions.get(convId)?.close("replaced by a new Claude Code process");
  const session = new ClaudeCodeSession(convId, key, start, options);
  if (convId) sessions.set(convId, session);
  return session;
}

/** Sessions running processes write to or forked from: never pruned (session-prune.ts). */
export function heldClaudeSessionIds(): string[] {
  return [...sessions.values()].flatMap(session => session.heldSessionIds);
}

export function closeAllClaudeCodeSessions(reason: string): void {
  for (const session of [...sessions.values()]) session.close(reason);
}

/** Leave every process running for the next daemon to adopt; ones without a relay cannot outlive this one and close. */
export function detachAllClaudeCodeSessions(reason: string): void {
  for (const session of [...sessions.values()]) session.detach(reason);
}

/** Close every process and wait (briefly) until their relays have stopped them. */
export async function stopAllClaudeCodeSessions(reason: string): Promise<void> {
  await Promise.all([...sessions.values()].map(session => session.stop(reason)));
}

/** What a process the daemon cannot measure (no relay pid, or no /proc) is assumed to use. */
const UNMEASURED_PROCESS_BYTES = 400 * 1024 ** 2;

/** Resident memory of each of these processes with its descendants (Linux /proc, read in the command worker); one that is unknown is left out. */
export async function processTreesMemory(pids: readonly number[]): Promise<Map<number, number>> {
  if (process.platform !== "linux") return new Map();
  const { processes } = await readLinuxProcesses(new Set());
  const own = new Map(processes.map(entry => [entry.pid, entry.memoryBytes]));
  const children = Map.groupBy(processes, entry => entry.ppid);
  const tree = (pid: number): number => (children.get(pid) ?? []).reduce((sum, child) => sum + tree(child.pid), own.get(pid) ?? 0);
  return new Map(pids.filter(pid => own.has(pid)).map(pid => [pid, tree(pid)]));
}

/** The idle processes, idle longest first. */
function idleSessions(): ClaudeCodeSession[] {
  return [...sessions.values()]
    .filter(session => !session.isClosed && session.idleFor !== null)
    .sort((a, b) => b.idleFor! - a.idleFor!);
}

let memoryCheck: ReturnType<typeof setTimeout> | null = null;

/**
 * Keep idle processes within the policy's caps: close the ones idle longest
 * past `maxIdle` now, and look at the memory a little later, once for every
 * process started or gone idle in between (a daemon start adopts dozens).
 */
function enforceIdleCaps(): void {
  const idle = idleSessions();
  while (idle.length > idlePolicy.maxIdle) {
    idle.shift()!.close(`more than ${idlePolicy.maxIdle} Claude Code processes were idle, and it was idle longest`);
  }
  if (idle.length === 0 || memoryCheck) return;
  memoryCheck = setTimeout(() => {
    void enforceMemoryCap()
      .catch(error => log("warn", `anthropic: could not check the memory of idle Claude Code processes: ${error instanceof Error ? error.message : error}`))
      .finally(() => { memoryCheck = null; });
  }, memoryCheckMs);
  memoryCheck.unref?.();
}

/**
 * While every live process together uses more than `maxRssBytes`, close the one
 * idle longest. A process running a turn or background tasks is never closed
 * here, only counted.
 */
async function enforceMemoryCap(): Promise<void> {
  if (idleSessions().length === 0) return;
  const live = [...sessions.values()].filter(session => !session.isClosed);
  const measured = await readMemory(live.map(session => session.pid).filter(pid => pid !== null));
  const usage = new Map(live.filter(session => !session.isClosed).map(session => [session, measured.get(session.pid ?? -1) ?? UNMEASURED_PROCESS_BYTES]));
  let total = [...usage.values()].reduce((sum, bytes) => sum + bytes, 0);
  // Who is idle is asked again: a turn may have started while the memory was read.
  for (const session of idleSessions()) {
    if (total <= idlePolicy.maxRssBytes) return;
    session.close(`Claude Code processes used ${formatBytes(total)}, over the ${formatBytes(idlePolicy.maxRssBytes)} cap, and it was idle longest`);
    total -= usage.get(session) ?? 0;
  }
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`;
}

function systemFingerprint(system: string): string {
  return createHash("sha256").update(system).digest("hex").slice(0, 32);
}

/**
 * Settings a running process was started with; a turn needing others starts a
 * new one. `proxyAlias` is the /proxy alias its requests go through, if any:
 * its environment points there, so toggling /proxy needs a new process.
 * Likewise a process is signed in as one Claude account (other than `main`,
 * which keeps the key it had before accounts existed), and one on API
 * credits bills one key.
 */
export function claudeSessionKey(model: string, effort: string | undefined, cwd: string, proxyAlias?: string | null, account?: string | null, apiCredit?: string | null): string {
  const key: string[] = [model, effort ?? null, cwd] as string[];
  if (proxyAlias) key.push(`proxy:${proxyAlias}`);
  else if (account && account !== MAIN_ACCOUNT_ID) key.push(`account:${account}`);
  if (!proxyAlias && apiCredit) key.push(`api-credit:${apiCredit}`);
  return JSON.stringify(key);
}

/** Prompt stream that stays open, so later turns can send into the same process. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private notify: (() => void) | null = null;
  private closed = false;

  push(message: SDKUserMessage): void {
    this.items.push(message);
    this.notify?.();
  }

  close(): void {
    this.closed = true;
    this.notify?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => { this.notify = resolve; });
      this.notify = null;
    }
  }
}

interface LiveTask {
  title: string;
  toolName: string;
  /** Set once the task is mirrored into the conversation's tasks. */
  startedAt?: number;
  /** The subagent task that launched it; its notifications are that agent's. */
  parentTaskId?: string;
}

/** A tool call holding up the turn that Claude Code can move to the background. */
interface ForegroundCall {
  startedAt: number;
  /** Claude Code has registered its task, about 3 s after it starts; until then it cannot move. */
  taskStarted: boolean;
  /** Moving it was asked for. */
  moving: boolean;
}

interface TaskNote {
  id: string;
  /** The task run it reports; the result of the turn that answers it names the same run. */
  runId?: string;
  status: string;
  title: string;
  toolName: string;
  summary?: string;
  outputFile?: string;
  /** Shown as the reason for a turn Claude Code started by itself. */
  shown?: boolean;
  /** Taken into a running turn, so no turn of its own answers it. */
  takenIn?: boolean;
}

/**
 * A turn's queued next-turn messages, sent into it as they are queued.
 * Claude Code reports taking one in (or dropping it) with a command_lifecycle
 * frame for the uuid it was sent with.
 */
class TurnInput {
  /** Sent and neither taken in nor dropped yet, by uuid. */
  private readonly sent = new Map<string, QueuedInput>();
  private readonly withdrawing = new Set<string>();
  private readonly edits = new Map<string, (cancelled: boolean) => void>();
  /** Commands Claude Code acknowledged. A prompt still in PromptQueue may never reach it. */
  private readonly acknowledged = new Map<string, QueuedInput>();
  /**
   * Queue entries Claude Code took in, by entry id. The entry stays queued
   * until its user message is committed, which can take seconds; a sync in
   * that window must not send it again, or it joins the turn twice.
   */
  private readonly taken = new Set<string>();
  private readonly unsubscribe: () => void;
  private syncScheduled = false;
  private ended = false;

  constructor(
    private readonly source: QueuedInputSource,
    private readonly send: (uuid: string, input: QueuedInput) => void,
    private readonly withdraw: (uuid: string) => Promise<boolean>,
    private readonly dropped: () => void,
    private readonly restored: Map<string, RestoredInput> | undefined,
    private readonly replayStarted: (message: SdkRecord) => void,
    replayOnly: boolean,
  ) {
    this.unsubscribe = source.subscribe(() => this.scheduleSync(), {
      has: id => this.taken.has(id) || (!this.ended && [...this.sent.values()].some(input => input.id === id)),
      withdraw: (id, change) => this.withdrawForEdit(id, change),
    });
    // At EOF bind only known UUIDs. No fresh sends, withdrawals or retries.
    if (replayOnly) this.stopSending();
    this.sync();
  }

  /** Only a positive cancellation reply or lifecycle event makes it safe to edit. */
  private async withdrawForEdit(id: string, change: () => boolean): Promise<boolean> {
    const uuid = [...this.sent].find(([, input]) => input.id === id)?.[0];
    if (!uuid || this.ended || this.taken.has(id) || this.withdrawing.has(uuid)) return false;
    this.withdrawing.add(uuid);
    const edit = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => this.edits.get(uuid)?.(false), RELAY_RECEIPT_GRACE_MS);
    this.edits.set(uuid, cancelled => {
      this.edits.delete(uuid);
      clearTimeout(timer);
      try { edit.resolve(cancelled && change()); }
      catch (error) { edit.reject(error); }
    });
    // A late cancellation after timeout still reoffers the original. Never
    // apply a change after telling the client we could not confirm it.
    void this.withdraw(uuid).then(cancelled => {
      if (cancelled) this.drop(uuid);
      else {
        this.withdrawing.delete(uuid);
        this.edits.get(uuid)?.(false);
      }
    });
    return edit.promise;
  }

  /** Claude Code has messages of this turn it has not taken in yet. */
  get waiting(): boolean {
    // A send still in the old daemon may never have reached Claude Code.
    // Match late lifecycle frames for it without blocking an unrelated result.
    for (const uuid of this.sent.keys()) {
      if (this.restored?.get(uuid)?.acknowledged !== false) return true;
    }
    return false;
  }

  get untaken(): string[] {
    return [...this.sent.keys()];
  }

  acknowledge(uuid: string, started: boolean): void {
    const input = this.sent.get(uuid);
    if (input) {
      this.acknowledged.set(uuid, input);
      // A started frame can wait behind another prompt's save. Protect the
      // original from edits as soon as we see it, including during Stop.
      if (started) this.taken.add(input.id);
    }
    const restored = this.restored?.get(uuid);
    if (restored) restored.acknowledged = true;
  }

  /** Include the input whose started frame is still being committed. */
  relayKeys(): string[] {
    const outstanding = new Map([...this.sent, ...this.acknowledged]);
    const keys: string[] = [];
    for (const [uuid, input] of outstanding) {
      const digest = queuedDigest(input.id, buildUserContent(input.text, input.images));
      keys.push(`${this.acknowledged.has(uuid) ? "queued" : "sent"}:${digest}:${uuid}`);
      // A save in progress can finish after the relay stops accepting delivery keys.
      if (!this.sent.has(uuid)) keys.push(`taking:${digest}`);
    }
    return keys;
  }

  committed(uuid: string): void {
    this.acknowledged.delete(uuid);
  }

  /** Claude Code took in the message sent as `uuid`; null if it is not one of this turn's. */
  take(uuid: string, message: SdkRecord): QueuedInput | null {
    const input = this.sent.get(uuid) ?? null;
    if (input) {
      this.taken.add(input.id);
      this.edits.get(uuid)?.(false);
      this.acknowledged.set(uuid, input);
      if (this.restored?.has(uuid)) this.scheduleSync();
      this.forget(uuid);
    } else {
      // Looking up an older reply target can delay the offer until after replay.
      const restored = this.restored?.get(uuid);
      if (restored) restored.started = message;
    }
    return input;
  }

  /** Claude Code dropped the message sent as `uuid`. */
  drop(uuid: string): void {
    const withdrawing = this.withdrawing.has(uuid) || this.restored?.has(uuid);
    if (!this.forget(uuid) || this.ended) return;
    this.edits.get(uuid)?.(true);
    this.acknowledged.delete(uuid);
    // Either the cancelled frame or the withdrawal reply can arrive first.
    // Send an edit once, before dropping the old version can end the turn.
    if (withdrawing) this.sync();
    this.dropped();
  }

  /** Leave the taken entries protected until their buffered starts drain. */
  stopSending(): void {
    if (this.ended) return;
    this.ended = true;
    for (const finish of this.edits.values()) finish(false);
  }

  end(): void {
    this.stopSending();
    this.unsubscribe();
  }

  private forget(uuid: string): boolean {
    this.withdrawing.delete(uuid);
    this.restored?.delete(uuid);
    return this.sent.delete(uuid);
  }

  private scheduleSync(): void {
    if (this.syncScheduled || this.ended) return;
    this.syncScheduled = true;
    queueMicrotask(() => {
      this.syncScheduled = false;
      if (!this.ended) this.sync();
    });
  }

  /** Send what is newly queued; withdraw what was edited or unqueued since it was sent. */
  private sync(): void {
    const pending = this.source.pending();
    for (const [uuid, sent] of this.sent) {
      if (this.withdrawing.has(uuid) || pending.some(input => sameInput(input, sent))) continue;
      this.withdrawing.add(uuid);
      void this.withdraw(uuid).then((withdrawn) => {
        if (withdrawn) this.drop(uuid);
        else this.withdrawing.delete(uuid);
      });
    }
    // A restored command may have been cancelled at detach. Keep its place
    // for a retry, but still bind later UUIDs so we can process their replay.
    let behindRestored = false;
    for (const input of pending) {
      if (this.taken.has(input.id)) continue;
      // Sent already, or an earlier version is still being withdrawn: Claude Code may take that in instead.
      const previous = [...this.sent].find(([, sent]) => sent.id === input.id);
      if (previous) {
        if (this.restored?.has(previous[0])) behindRestored = true;
        continue;
      }
      if (this.restored?.size) {
        const digest = queuedDigest(input.id, buildUserContent(input.text, input.images));
        const prior = [...this.restored].find(([, entry]) => entry.digest === digest);
        if (prior) {
          const [uuid, entry] = prior;
          this.sent.set(uuid, input);
          if (entry.acknowledged) this.acknowledged.set(uuid, input);
          behindRestored = true;
          if (entry.started) this.replayStarted(entry.started);
          continue;
        }
      }
      if (this.ended || behindRestored) continue;
      const uuid = randomUUID();
      this.sent.set(uuid, input);
      this.send(uuid, input);
    }
  }
}

/** The relay keeps delivery keys through detach. Never copy text or images into its hello. */
function queuedDigest(id: string, content: ApiMessage["content"]): string {
  return createHash("sha256").update(JSON.stringify([id, content])).digest("hex");
}

interface RestoredInput {
  digest: string;
  acknowledged: boolean;
  started?: SdkRecord;
}

function restoredInputs(delivered: Set<string>, buffer: SdkRecord[]): Map<string, RestoredInput> {
  const restored = new Map<string, RestoredInput>();
  for (const key of delivered) {
    if (!key.startsWith("queued:") && !key.startsWith("sent:")) continue;
    const [state, digest, uuid] = key.split(":");
    restored.set(uuid, { digest, acknowledged: state === "queued" });
  }
  // The prompt's result can precede the first acknowledgment in the same
  // replay. Keep the turn open for that command, still applying frames in order.
  if (restored.size) for (const frame of buffer) {
    if (frame.type !== "command_lifecycle") continue;
    const input = restored.get(str(frame.command_uuid) ?? "");
    if (input && (frame.state === "queued" || frame.state === "started" || frame.state === "cancelled")) input.acknowledged = true;
  }
  return restored;
}

/** A malformed UUID list must not turn into proof by dropping the bad members. */
function successfulAnswer(result?: SdkRecord): string[] {
  if (result?.subtype !== "success" || result.is_error !== false || result.parent_tool_use_id != null
      || (result.origin != null && asRecord(result.origin)?.kind !== "human")) return [];
  const ids = resultPromptUuids(result);
  const list = result.user_message_uuids;
  if (list !== undefined && (!Array.isArray(list) || list.length !== ids.length)) return [];
  if (ids.includes("") || (result.user_message_uuid !== undefined && !ids.includes(str(result.user_message_uuid) ?? ""))) return [];
  return ids;
}

function sameInput(a: QueuedInput, b: QueuedInput): boolean {
  return a.id === b.id && a.text === b.text && JSON.stringify(a.images ?? []) === JSON.stringify(b.images ?? []);
}

interface Turn {
  state: ClaudeStreamState;
  binding: HostToolBinding | null;
  hostLifetime: AbortController;
  /** The turn's queued next-turn messages, sent in once Claude Code has started the turn. */
  source: QueuedInputSource | null;
  input: TurnInput | null;
  /** SDK frames and host replies received while taken input is committed, in order. */
  backlog: (SdkRecord | (() => void))[] | null;
  /** One bounded wait for the first receipt of a sent-only command on adoption. */
  receiptTimer?: ReturnType<typeof setTimeout> | null;
  /** Stop signalled while received frames wait for an input save. */
  stopping?: boolean;
  /** Runtime exit behind frames waiting for an input save. */
  exit?: { error: unknown };
  /** The last consecutive buffered answer belonging to this wake. */
  wakeThrough?: SdkRecord;
  /** The result that ended the turn, once it has. */
  through?: string;
  reminders: SessionReminders;
  finish(result: StreamResult | null, error?: unknown): void;
}

function asRecord(value: unknown): SdkRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as SdkRecord : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function contentBlocks(message: SdkRecord): SdkRecord[] {
  const content = asRecord(message.message)?.content;
  return Array.isArray(content) ? content.map(asRecord).filter((block): block is SdkRecord => block !== null) : [];
}

/** The first frame of a response to the main thread. */
function startsModelCall(message: SdkRecord): boolean {
  return message.type === "stream_event" && !message.parent_tool_use_id && asRecord(message.event)?.type === "message_start";
}

function wakeIdOf(message: ApiMessage): string | null {
  const automation = message.metadata?.automation;
  return automation?.kind === WAKE_AUTOMATION_KIND && automation.sourceId ? automation.sourceId : null;
}

/** Identity of an Exocortex message sent into a process, stable across daemons. */
export function deliveryKey(message: ApiMessage): string {
  const wakeId = wakeIdOf(message);
  if (wakeId) return `${WAKE_KEY_PREFIX}${wakeId}`;
  return createHash("sha256").update(JSON.stringify([message.metadata?.startedAt ?? null, message.content])).digest("hex").slice(0, 32);
}

/** Identity of the history a new process was started with. */
export function historyMark(messages: ApiMessage[]): RelayHistoryMark {
  const hash = createHash("sha256");
  for (const message of messages) hash.update(`${message.role}:${deliveryKey(message)}\n`);
  return { count: messages.length, key: hash.digest("hex").slice(0, 32) };
}

function capText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * The notification message shown before a turn Claude Code started by itself,
 * in the format of Exocortex's own notifications: agents like a finished
 * subagent, other tasks like a finished background command.
 */
export function buildWakeText(notes: readonly TaskNote[]): string {
  if (notes.length === 0) return "[notification] Claude Code resumed work on its own.";
  return notes.map((note) => {
    const status = note.status === "completed" || note.status === "failed" ? note.status : "stopped";
    // Claude Code often reports a task's description as its summary.
    const summary = note.summary && note.summary !== note.title ? note.summary : undefined;
    if (AGENT_TASK_TOOLS.has(note.toolName)) return [
      `[notification] ${note.toolName} ${status}: ${note.id}`,
      `Task: ${note.title}`,
      ...(summary ? ["", `${status === "failed" ? "Error" : "Result"}:`, capText(summary, AGENT_RESULT_CHARS)] : []),
      ...(note.outputFile ? ["", `Output: ${note.outputFile}`] : []),
    ].join("\n");
    return [
      `[notification] Background task ${status}: ${note.id}`,
      `${note.toolName === "Bash" ? "Command" : "Task"}: ${note.title}`,
      ...(summary ? [`Status: ${summary}`] : []),
      ...(note.outputFile ? [`Output: ${note.outputFile}`] : []),
    ].join("\n");
  }).join("\n\n");
}

export class ClaudeCodeSession {
  readonly key: string;
  /** Claude account the process is signed in as. */
  readonly account: string;
  /** API-credit key the process bills, if it does not bill the subscription. */
  readonly apiCredit: ApiCreditKey | null;
  /** Counts what the process spends on its API-credit key. */
  private readonly creditMeter: ApiCreditUsageMeter | null;
  /** Fingerprint of the system prompt addition the process started with. */
  private readonly system: string;
  sessionId: string | null = null;
  private readonly input = new PromptQueue();
  private readonly runtime: ClaudeRuntime;
  private readonly relay: ClaudeRelay | null;
  /** Started by an earlier daemon. */
  private readonly adopted: boolean;
  /** History ending here matches the process: where it forked, then its latest committed round or turn. */
  private resumePoint: RelayResumePoint | null;
  /** Without a resume point, history starting like this matches it. */
  private readonly history: RelayHistoryMark | null;
  private turn: Turn | null = null;
  /** Messages of a turn Claude Code started while no Exocortex turn was showing it. */
  private buffer: SdkRecord[] = [];
  /** Wake queued for the buffered turn. */
  private wakeId: string | null = null;
  /** An adopted process's turn, held for the conversation's replay to show instead of a wake. */
  private held = false;
  /** The adopted runtime ended before the conversation could bind to its replay. */
  private heldExit?: { error: unknown; deadline: ReturnType<typeof setTimeout> };
  /** Exocortex messages the process has received, and the wakes it raised (deliveryKey). */
  private readonly delivered = new Set<string>();
  /** Restored sends still unresolved when the previous turn's receipt timer expired. */
  private expiredSends?: Set<string>;
  /** Last main-thread message read; with a relay, what an interrupt has consumed. */
  private lastSeenUuid: string | null = null;
  /** When a task began, if not when it joined the background: as an adopted process's relay first saw it, or as a tool call it moved from the foreground. */
  private readonly taskStarts: Record<string, number>;
  /** Finished tasks Claude Code has yet to answer, each with a turn of its own, in order. */
  private notes: TaskNote[] = [];
  /** The reminders found for a response, by the message that starts it. */
  private readonly reminders = new WeakMap<SdkRecord, string[]>();
  /** Main-thread model calls Claude Code has made since its last result. */
  private callsSinceResult = 0;
  /** Running tool calls Claude Code can move to the background, by tool use id. */
  private readonly foregroundCalls = new Map<string, ForegroundCall>();
  /** A task can register before its tool_use identifies the tool and thread. */
  private readonly earlyTaskIds = new Map<string, string | undefined>();
  private tasks = new Map<string, LiveTask>();
  /** Every task seen, kept after it ends: its notification can arrive after it left `tasks`. */
  private readonly seenTasks = new Map<string, LiveTask>();
  /** Titles of every task and agent seen, kept after they end so later calls can name them. */
  private readonly taskTitles = new Map<string, string>();
  private titlesFromHistory = false;
  /** After an interrupt, the rest of the interrupted turn up to its result. */
  private discard: { promptUuid: string | null; deadline: ReturnType<typeof setTimeout>; closeAfter: boolean } | null = null;
  private bindingWaiters: Array<{ resolve(binding: HostToolBinding): void; reject(error: Error): void }> = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the process last went idle (no turn, task or pending wake), while it stays so. */
  private idleSince: number | null = null;
  /** Claude Code reports what becomes of each message it is sent; without that, queued input waits for the turn to end. */
  private reportsLifecycle = false;
  private closed = false;
  private readonly keepAlive: boolean;

  constructor(private readonly convId: string | undefined, key: string, start: StartClaudeRuntime, options: ClaudeCodeSessionOptions = {}) {
    this.key = key;
    this.keepAlive = options.keepAlive === true;
    this.account = options.account ?? MAIN_ACCOUNT_ID;
    this.apiCredit = options.apiCredit ?? null;
    this.creditMeter = this.apiCredit ? new ApiCreditUsageMeter(this.apiCredit) : null;
    this.system = systemFingerprint(options.system ?? "");
    this.relay = options.relay ?? null;
    const hello = this.relay?.hello ?? null;
    this.adopted = hello !== null;
    const resume = hello ? hello.resume : options.resume;
    this.resumePoint = resume ? { sessionId: resume.sessionId, resumeAt: resume.resumeAt } : null;
    this.history = (hello ? hello.meta.history : options.history) ?? null;
    this.taskStarts = hello?.taskStarts ?? {};
    if (hello) {
      for (const deliveredKey of hello.delivered) this.delivered.add(deliveredKey);
      this.held = hello.pending;
    }
    this.runtime = start(this.input, () => this.turnBinding());
    void this.read();
    // Adopted with nothing running (its relay saw no live task): idle from now,
    // like a process whose turn just ended.
    if (this.adopted && !this.held && Object.keys(this.taskStarts).length === 0) queueMicrotask(() => this.settle());
    enforceIdleCaps();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Binding buffered lifecycle frames needs the original queued prompt, including its quote. */
  get hasQueuedReplay(): boolean {
    if (this.held) for (const key of this.delivered) {
      if (key.startsWith("queued:") || key.startsWith("sent:")) return true;
    }
    return false;
  }

  /** How long the process has been idle, or null while it is busy (or closed, or kept alive). */
  get idleFor(): number | null {
    return this.idleSince === null || !this.isIdle() ? null : Date.now() - this.idleSince;
  }

  /** The session the process writes, and the one it forked from. */
  get heldSessionIds(): string[] {
    return [this.sessionId, this.resumePoint?.sessionId].filter((id): id is string => typeof id === "string");
  }

  /** The relay's pid, the root of the process tree it runs; null without a relay or before it said hello. */
  get pid(): number | null {
    return this.heldExit ? null : this.relay?.hello?.pid ?? null;
  }

  /** Background tasks, or a turn Claude Code started by itself, that closing the process would stop. */
  get hasBackgroundWork(): boolean {
    return !this.closed && (this.tasks.size > 0 || this.wakeId !== null || this.held || this.buffer.length > 0);
  }

  /** The SDK reader can run ahead of the callbacks publishing tool blocks. */
  foregroundCallsAreVisible(ids: readonly string[]): boolean {
    for (const id of this.foregroundCalls.keys()) if (!ids.includes(id)) return false;
    return true;
  }

  /**
   * Move the running shell calls to the background, as Ctrl+B does in Claude
   * Code: each gets a "backgrounded" result at once and the turn goes on, and
   * the command stays one of the conversation's tasks. One whose task Claude
   * Code has yet to register moves as soon as it does. False when no call can move.
   */
  backgroundForegroundCalls(): boolean {
    if (this.closed || this.foregroundCalls.size === 0) return false;
    for (const [toolUseId, call] of this.foregroundCalls) {
      if (call.moving) continue;
      call.moving = true;
      if (call.taskStarted) this.moveToBackground(toolUseId, call);
    }
    return true;
  }

  /**
   * Whether the next turn can run here: same settings, and history still ends
   * where this process does (`pending` follows `resume`, the history's latest
   * resume point).
   */
  canContinue(key: string, resume: ResumeData | null, pending: ApiMessage[] = [], system?: string): boolean {
    if (this.closed || this.turn || key !== this.key) return false;
    if (this.heldExit && this.planInput(pending).kind !== "wake") return false;
    // A process only takes its system prompt when it starts. When that prompt
    // has since changed, start a new one, unless this one still has work
    // running that a new process would stop.
    if (system !== undefined && !this.systemMatches(system)
        && this.tasks.size === 0 && this.wakeId === null && !this.held) return false;
    if (this.resumePoint) {
      return resume?.sessionId === this.resumePoint.sessionId && resume.resumeAt === this.resumePoint.resumeAt;
    }
    // A new session that has not committed anything yet: history must still start as it did.
    const history = this.history;
    return resume === null && history !== null && pending.length >= history.count
      && historyMark(pending.slice(0, history.count)).key === history.key;
  }

  /** Whether the process started with this system prompt addition. */
  systemMatches(system: string): boolean {
    return systemFingerprint(system) === this.system;
  }

  /** An expired send can be answered before the queue's successor reaches this process. */
  private lateAnswers(pending: ApiMessage[] = []): { uuids: string[]; through?: SdkRecord } {
    const expired = this.expiredSends;
    if (!expired || !this.wakeId) return { uuids: [] };
    const first = this.buffer.findIndex(frame => frame.type === "result");
    const ids = successfulAnswer(this.buffer[first]);
    const uuids = ids.filter(uuid => expired.has(uuid));
    // Extend only across consecutive single-command successes matching
    // both the expired sends and the admitted queue in order.
    let through: SdkRecord | undefined;
    if (pending.length > 1 && ids.length === 1 && uuids.length === 1) {
      const order = expired.values();
      if (order.next().value === ids[0] && this.answeredEntry(pending[0], ids)) {
        for (let i = first + 1; i < this.buffer.length && uuids.length < pending.length; i++) {
          const frame = this.buffer[i];
          if (frame.type !== "result") continue;
          const next = successfulAnswer(frame);
          if (next.length !== 1 || order.next().value !== next[0] || !this.answeredEntry(pending[uuids.length], next)) break;
          uuids.push(next[0]);
          through = frame;
        }
      }
    }
    return { uuids, through };
  }

  private answeredEntry(message: ApiMessage, uuids: string[]): boolean {
    const id = message.metadata?.queueEntryId;
    if (!id || !uuids.length) return false;
    const digest = queuedDigest(id, message.content);
    return uuids.some(uuid => this.delivered.has(`sent:${digest}:${uuid}`));
  }

  /** The process has seen everything but user messages it was not sent; notifications it raised itself are not new. */
  planInput(pending: ApiMessage[]): LiveTurnInput {
    const tail = trailingUserMessages(pending);
    const unsent = tail.filter(message => !this.delivered.has(deliveryKey(message)));
    const { uuids, through } = this.lateAnswers(unsent);
    const fresh = through ? unsent.slice(uuids.length) : unsent.filter(message => {
      const id = message.metadata?.queueEntryId;
      if (this.held && id) return !this.delivered.has(`taking:${queuedDigest(id, message.content)}`);
      return !this.answeredEntry(message, uuids);
    });
    // Another model ran turns since this process's last point (`/model` away
    // and back): it has not seen them, so they go ahead of the new messages.
    const history = pending.slice(0, pending.length - tail.length);
    if (hasOtherProviderTurns(history, "anthropic")) {
      return { kind: "prompt", content: buildClaudeUserContent([...history, ...fresh]), messages: fresh };
    }
    if (fresh.length > 0) return { kind: "prompt", content: buildLiveSessionContent(fresh), messages: fresh };
    if (this.wakeId !== null || this.held) return { kind: "wake", through };
    if (tail.length === 0) return { kind: "prompt", content: buildLiveSessionContent([]), messages: [] };
    return { kind: "none" };
  }

  /**
   * Run one Exocortex turn: send `content` (stamped with the state's prompt
   * uuid) and stream until its result, or with null content show the turn
   * Claude Code is running by itself. `sent` are the messages `content`
   * carries; `queued`, messages queued to join the turn.
   */
  /** Learn the agents the conversation started before this process, once. */
  rememberAgentTitles(history: readonly ApiMessage[]): void {
    if (this.titlesFromHistory) return;
    this.titlesFromHistory = true;
    for (const [id, title] of agentTitlesInHistory(history)) if (!this.taskTitles.has(id)) this.taskTitles.set(id, title);
  }

  run(
    state: ClaudeStreamState,
    content: SdkContent | null,
    execute: ToolExecutor | undefined,
    signal: AbortSignal | undefined,
    sent: ApiMessage[] = [],
    queued?: QueuedInputSource,
    wakeThrough?: SdkRecord,
  ): Promise<StreamResult> {
    if (this.closed || (this.heldExit && content !== null)) return Promise.reject(new Error("Claude Code exited before finishing the turn."));
    if (this.turn) return Promise.reject(new Error("A Claude Code turn is already running in this conversation."));
    if (signal?.aborted) return Promise.reject(createAbortError());
    // Every turn of this process names the tasks and agents it has seen.
    state.taskTitles = this.taskTitles;

    return new Promise<StreamResult>((resolve, reject) => {
      const heartbeat = setInterval(() => state.callbacks.onActivity?.(), HEARTBEAT_INTERVAL_MS);
      const onAbort = () => this.abort(turn, signal?.reason);
      // MCP runs independently of the SDK reader. Stop outstanding host
      // calls when this turn ends, even if its caller is still alive.
      const hostLifetime = new AbortController();
      const hostSignal = signal ? AbortSignal.any([signal, hostLifetime.signal]) : hostLifetime.signal;
      const binding: HostToolBinding | null = execute ? {
        signal: hostSignal,
        async execute(calls, abort) {
          const results = await execute(calls, abort);
          // The executor and the SDK stream are independent. Keep only
          // finished replies for matching open calls on this main turn.
          if (!hostSignal.aborted && !abort?.aborted && !state.done) {
            for (const { toolCallId: id, toolName, output, isError, attachments, deferred } of results) {
              if (deferred || !calls.some(call => call.id === id && call.name === toolName)) continue;
              const remember = () => {
                if (state.openToolUses.has(id) && state.toolNames.get(id) === toolName) {
                  state.hostResults.set(id, { output, isError, attachments });
                } else if (id && !state.toolNames.has(id)) {
                  // Preserve wire order during a save. Even without a pending
                  // save, the SDK reader can be behind the MCP connection.
                  if (turn.backlog) turn.backlog.push(remember);
                  else (state.earlyHostResults ??= new Map()).set(id, { toolName, output, isError, attachments });
                }
              };
              remember();
            }
          }
          return results;
        },
      } : null;
      const turn: Turn = {
        state,
        hostLifetime,
        binding,
        source: queued ?? null,
        wakeThrough,
        input: null,
        backlog: null,
        reminders: new SessionReminders(claudeSessionDir(state.cwd, this.account)),
        finish: (result, error) => {
          clearInterval(heartbeat);
          if (turn.receiptTimer) clearTimeout(turn.receiptTimer);
          signal?.removeEventListener("abort", onAbort);
          hostLifetime.abort();
          if (result) return resolve(result);
          // A failed or closed process can lose the last of several tool
          // results. On detach the relay still owns those running calls.
          try {
            if (!isDetachedTurnError(error)) commitInterruptedRound(state);
          } catch (commitError) {
            return reject(commitError);
          }
          reject(error);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const onProviderRound = state.callbacks.onProviderRound;
      if (onProviderRound) {
        state.callbacks = {
          ...state.callbacks,
          onProviderRound: (round) => {
            onProviderRound(round);
            this.committed(round.messages.at(-1)?.providerData?.anthropic);
          },
        };
      }

      this.turn = turn;
      this.clearIdleTimer();
      if (turn.binding) {
        for (const waiter of this.bindingWaiters.splice(0)) waiter.resolve(turn.binding);
      }

      if (this.held) {
        // This turn shows the adopted process's turn: wakes an earlier daemon queued for it are moot.
        this.held = false;
        // Reconnect the old UUIDs before processing even the first buffered
        // result or lifecycle frame. Edits are distinct versions of an entry.
        if (content === null && turn.source) {
          const restored = restoredInputs(this.delivered, this.buffer);
          if (restored.size) {
            this.reportsLifecycle = true;
            this.startInput(turn, restored);
          }
        }
        for (const deliveredKey of this.delivered) {
          if (deliveredKey.startsWith(WAKE_KEY_PREFIX)) hooks?.cancelWake(this.convId ?? "", deliveredKey.slice(WAKE_KEY_PREFIX.length));
        }
      }
      if (this.wakeId && (content !== null || this.lateAnswers().uuids.length > 0)) {
        // This prompt or its already buffered answer shows the work before the wake runs.
        hooks?.cancelWake(this.convId ?? "", this.wakeId);
      }
      this.expiredSends = undefined;
      this.wakeId = null;
      while (this.turn === turn && this.buffer.length > 0) this.route(this.buffer.shift()!);
      if (this.heldExit) {
        clearTimeout(this.heldExit.deadline);
        this.runtimeExited(this.heldExit.error);
        return;
      }
      // The shown turn ended with more buffered: another turn Claude Code started.
      for (const message of this.buffer.splice(0)) this.route(message);
      if (content !== null && this.turn === turn) {
        this.markDelivered(sent.map(deliveryKey));
        // A prompt can carry what finished before it; at worst a later turn of its own goes unexplained.
        this.takeInNotes();
        this.input.push({ type: "user", uuid: state.promptUuid ?? randomUUID(), message: { role: "user", content }, parent_tool_use_id: null } as SDKUserMessage);
      } else if (this.turn === turn) {
        this.startInput(turn);
      }
    });
  }

  close(reason: string): void {
    this.end(reason, true);
  }

  /**
   * Let go of the process without stopping it: its relay keeps it running for
   * the next daemon. A running turn ends here as detached, and continues there.
   */
  detach(reason: string): void {
    this.end(reason, false);
  }

  /** Close the process and wait (briefly) until its relay has stopped it. */
  async stop(reason: string): Promise<void> {
    const relay = this.relay;
    this.close(reason);
    await relay?.terminate();
  }

  private end(reason: string, stop: boolean): void {
    if (this.closed) return;
    this.creditMeter?.flushAll();
    const detaching = !stop && this.relay !== null;
    this.closed = true;
    if (this.convId && sessions.get(this.convId) === this) sessions.delete(this.convId);
    this.clearIdleTimer();
    if (this.discard) clearTimeout(this.discard.deadline);
    if (this.heldExit) clearTimeout(this.heldExit.deadline);
    log("info", `anthropic: ${detaching ? "detaching from" : "closing"} the Claude Code process for ${this.convId ?? "a turn"} (${reason})`);
    // Queued messages it was sent stay queued for the next daemon's turn to send.
    if (detaching && !this.heldExit && this.turn?.input) {
      this.relay!.delivered(this.turn.input.relayKeys());
      for (const uuid of this.turn.input.untaken) void this.withdrawInput(uuid);
    }
    this.turn?.input?.end();
    // Detached first, so closing the SDK side neither ends its input nor kills it.
    if (detaching) this.relay!.detach();
    if (!this.heldExit) this.releaseRuntime();
    const turn = this.turn;
    this.turn = null;
    turn?.finish(null, detaching ? createDetachedTurnError() : new Error("Claude Code exited before finishing the turn."));
  }

  private releaseRuntime(): void {
    this.input.close();
    try { this.runtime.close(); } catch { /* best-effort */ }
    this.setTasks(new Map());
    this.foregroundCalls.clear();
    for (const waiter of this.bindingWaiters.splice(0)) waiter.reject(new Error("The Claude Code process closed."));
  }

  /**
   * Find the reminders Claude Code added to the request `message` starts to
   * answer. What it sends next waits meanwhile, so they are shown before it.
   */
  private async readReminders(turn: Turn, message: SdkRecord): Promise<void> {
    const sessionId = str(message.session_id) ?? this.sessionId;
    if (!sessionId) return;
    const found = await turn.reminders.take(sessionId);
    if (found.length > 0) this.reminders.set(message, found);
  }

  private async read(): Promise<void> {
    try {
      for await (const message of this.runtime) {
        const record = asRecord(message);
        if (!record) continue;
        if (this.turn && startsModelCall(record)) await this.readReminders(this.turn, record);
        this.dispatch(record);
      }
      this.runtimeExited(new Error("Claude Code exited before finishing the turn."));
    } catch (error) {
      this.runtimeExited(error);
    }
  }

  private runtimeExited(error: unknown): void {
    if (this.closed) return;
    // Adoption and binding happen separately at boot. Retain a received
    // result or a known start for the matching replay, never for a new prompt.
    if (this.held && this.buffer.length) {
      const restored = restoredInputs(this.delivered, this.buffer);
      if (this.buffer.some(frame => frame.type === "result" || (frame.type === "command_lifecycle"
          && frame.state === "started" && restored.has(str(frame.command_uuid) ?? "")))) {
        const deadline = setTimeout(() => this.close("its replay was never bound"), BINDING_WAIT_MS);
        deadline.unref?.();
        this.heldExit = { error, deadline };
        this.releaseRuntime();
        return;
      }
    }
    const turn = this.turn;
    if (turn) {
      // No fresh input or retry can reach this process. Still apply received
      // frames in order, including any other inputs Claude Code took in.
      // Even an empty backlog means the last start is still being saved.
      // Finish that save before reporting EOF or dispatching a successor.
      if (turn.backlog) {
        turn.input?.stopSending();
        turn.exit = { error };
        turn.hostLifetime.abort();
        return;
      }
      // No more starts can arrive. Untaken entries stay queued. A started
      // entry still needs its own result, regardless of when its save finished.
      turn.input?.end();
      turn.input = null;
      this.complete(turn);
    }
    this.fail(error);
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    const turn = this.turn;
    this.turn = null;
    turn?.input?.end();
    turn?.finish(null, error);
    this.close(`it stopped: ${error instanceof Error ? error.message : String(error)}`);
  }

  private dispatch(message: SdkRecord): void {
    // A child result is only liveness. In particular it cannot end the
    // interrupt drain or the wait for a receipt from the main thread.
    if (message.type === "result" && message.parent_tool_use_id) {
      this.turn?.state.callbacks.onActivity?.();
      return;
    }
    if (message.type === "command_lifecycle") this.reportsLifecycle = true;
    const sessionId = str(message.session_id);
    if (sessionId && !message.parent_tool_use_id) this.sessionId = sessionId;
    const uuid = str(message.uuid);
    if (uuid && !message.parent_tool_use_id) this.lastSeenUuid = uuid;
    if (message.type === "system" && message.subtype === "background_tasks_changed") this.updateTasks(message.tasks);
    this.trackForegroundCalls(message);
    // Every API call the process makes is billed to its key, turns of its own included.
    // Replayed messages (after a daemon restart) were counted by the daemon that saw them first.
    if (this.creditMeter && message.type === "stream_event" && message[REPLAYED_FIELD] !== true) {
      this.creditMeter.observe(message.event, str(message.parent_tool_use_id) ?? "main");
    }
    this.route(message);
  }

  private trackForegroundCalls(message: SdkRecord): void {
    if (message.type === "result") {
      if (this.turn && !this.discard && !answersPrompt(this.turn.state, message)) return;
      this.foregroundCalls.clear();
      this.earlyTaskIds.clear();
    } else if (message.type === "assistant" && !message.parent_tool_use_id) {
      for (const block of contentBlocks(message)) {
        const id = str(block.id);
        if (block.type !== "tool_use" || !id || !SHELL_TOOLS.has(str(block.name) ?? "") || asRecord(block.input)?.run_in_background === true) continue;
        if (this.foregroundCalls.has(id) || this.turn?.state.toolNames.has(id)) continue;
        const startedAt = Date.now();
        this.foregroundCalls.set(id, { startedAt, taskStarted: this.earlyTaskIds.has(id), moving: false });
        const taskId = this.earlyTaskIds.get(id);
        if (taskId) this.taskStarts[taskId] ??= startedAt;
        this.earlyTaskIds.delete(id);
      }
    } else if (message.type === "user") {
      for (const block of contentBlocks(message)) {
        if (block.type !== "tool_result") continue;
        const id = str(block.tool_use_id) ?? "";
        this.foregroundCalls.delete(id);
        this.earlyTaskIds.delete(id);
      }
    } else if (message.type === "system" && message.subtype === "task_started" && message.is_backgrounded === false) {
      const id = str(message.tool_use_id);
      if (!id) return;
      // task_started also registers agents and their commands. Only the
      // main thread's shell tool_use above makes a call eligible to move.
      const call = this.foregroundCalls.get(id);
      if (!call) {
        this.earlyTaskIds.set(id, str(message.task_id));
        return;
      }
      call.taskStarted = true;
      // Once moved, its clock keeps counting from when the call started.
      const taskId = str(message.task_id);
      if (taskId) this.taskStarts[taskId] ??= call.startedAt;
      if (call.moving) this.moveToBackground(id, call);
    }
  }

  private moveToBackground(toolUseId: string, call: ForegroundCall): void {
    // Whatever stops it moving, a call still running can be asked for again.
    this.runtime.backgroundTasks(toolUseId).then((moved) => {
      if (!moved) call.moving = false;
    }, (error) => {
      const reason = error instanceof Error ? error.message : String(error);
      log("warn", `anthropic: moving Claude Code tool call ${toolUseId} to the background failed: ${reason}`);
      call.moving = false;
      if (!this.closed && this.convId) hooks?.backgroundFailed(this.convId, reason);
    });
  }

  /** Hand a message to the turn showing it, or hold it for a turn Claude Code started by itself. */
  private route(message: SdkRecord): void {
    if (this.closed) return;
    if (this.discard) {
      if (message.type !== "result") return;
      const { closeAfter } = this.discard;
      if (endsInterruptedTurn(this.discard.promptUuid, message)) {
        clearTimeout(this.discard.deadline);
        this.discard = null;
      }
      this.notes = [];
      // Interrupting a process an earlier daemon started is how to get a fresh
      // one (current tools and instructions); background tasks still keep it.
      if (closeAfter && !this.discard && !this.turn && this.tasks.size === 0 && this.wakeId === null) {
        this.close("its interrupted turn ended, and an earlier daemon started it");
        return;
      }
      this.settle();
      return;
    }
    // Without a matching receipt, a new turn belongs to its own wake. Don't
    // fold an unrelated result or the start of a background turn into ours.
    if (this.turn?.receiptTimer && (startsClaudeTurn(message) || message.type === "result")) {
      this.complete(this.turn, false);
    }
    if (this.turn) {
      // Record receipt even if a preceding input is still being saved.
      if (message.type === "command_lifecycle" && (message.state === "queued" || message.state === "started")) {
        this.turn.input?.acknowledge(str(message.command_uuid) ?? "", message.state === "started");
      }
      if (this.turn.backlog) this.turn.backlog.push(message);
      else this.deliver(this.turn, message);
      return;
    }
    if (message.type === "command_lifecycle" && message.state === "cancelled") {
      this.expiredSends?.delete(str(message.command_uuid) ?? "");
    }
    if (this.wakeId !== null || this.held) {
      this.buffer.push(message);
      return;
    }
    this.noteProgress(message);
    if (!this.heldExit && startsClaudeTurn(message)) {
      this.buffer.push(message);
      this.requestWake();
    }
  }

  /**
   * Track the finished tasks Claude Code's turns of its own answer. Claude
   * Code answers each finished task with a turn of its own, whose result names
   * the task's run, unless a running turn takes it in first: a model call after
   * a tool round carries every task that finished before it.
   */
  private noteProgress(message: SdkRecord): void {
    if (message.type === "result") {
      this.answered(message);
      this.callsSinceResult = 0;
    } else if (message.type === "system" && message.subtype === "task_notification") {
      this.noteTask(message);
    } else if (startsModelCall(message)) {
      if (this.callsSinceResult++ > 0) this.takeInNotes();
    }
  }

  private takeInNotes(): void {
    for (const note of this.notes) note.takenIn = true;
  }

  /** Forget the finished tasks a turn answered or took in. */
  private answered(result: SdkRecord): void {
    const origin = asRecord(result.origin);
    const runId = origin?.kind === "task-notification" ? str(origin.runId) : undefined;
    // Without a run id, Claude Code answered the task shown for the turn.
    const answeredIndex = origin?.kind !== "task-notification" ? -1
      : runId ? this.notes.findIndex(note => note.runId === runId)
      : this.notes.findIndex(note => note.shown);
    this.notes = this.notes.filter((note, i) => i !== answeredIndex && !note.takenIn);
  }

  private deliver(turn: Turn, message: SdkRecord): void {
    if (message.type === "command_lifecycle") {
      this.lifecycle(turn, message);
      return;
    }
    try {
      this.noteProgress(message);
      for (const text of this.reminders.get(message) ?? []) turn.state.callbacks.onProviderReminder?.(text);
      pushClaudeMessage(turn.state, message);
    } catch (error) {
      this.failTurn(turn, error);
      return;
    }
    if (message.type === "result" && turn.state.done) {
      // Continue only while the exact next answer is already buffered.
      if (turn.wakeThrough && this.buffer.includes(turn.wakeThrough)) turn.state.done = false;
      else turn.through = str(message.uuid);
    }
    this.complete(turn);
  }

  /** End the turn at its result, unless Claude Code has queued input of it still to take in. */
  private complete(turn: Turn, waitForReceipt = true): void {
    if (this.turn !== turn || turn.stopping || !turn.state.done || turn.backlog || turn.input?.waiting) return;
    // Only restored sends without an acknowledgment can still be outstanding
    // here. The SDK may yield the result and receipt in separate reads. Expiry
    // leaves the entry queued and never counts as acceptance or cancellation.
    const untaken = turn.input?.untaken;
    if (waitForReceipt && turn.receiptTimer !== null && untaken?.length) {
      turn.receiptTimer ??= setTimeout(() => {
        turn.receiptTimer = null;
        this.complete(turn);
      }, untaken.some(uuid => this.relay?.hello?.unanswered?.includes(uuid)) ? RELAY_RECEIPT_GRACE_MS : RECEIPT_GRACE_MS);
      return;
    }
    let result: StreamResult;
    try {
      result = finalizeClaudeStream(turn.state);
    } catch (error) {
      this.failTurn(turn, error);
      return;
    }
    if (turn.receiptTimer === null && untaken?.length) this.expiredSends = new Set(untaken);
    this.turn = null;
    turn.input?.end();
    turn.finish(result);
    this.committed(result.assistantProviderData?.anthropic, turn.through);
    // Kept briefly even without tasks: a task that ended late in the turn can
    // still get a turn of its own, and a quick follow-up reuses the process.
    this.settle();
  }

  private failTurn(turn: Turn, error: unknown): void {
    if (this.turn !== turn) return;
    this.turn = null;
    turn.input?.end();
    turn.finish(null, error);
    this.close(`its turn failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** What became of a message Claude Code was sent. */
  private lifecycle(turn: Turn, message: SdkRecord): void {
    const uuid = str(message.command_uuid);
    if (!uuid) return;
    if (message.state === "started") {
      // Queued input waits until the turn's own prompt has started, so that prompt is taken first.
      if (uuid === turn.state.promptUuid) this.startInput(turn);
      const input = turn.input?.take(uuid, message);
      if (input) this.takeInput(turn, uuid, input);
    } else if (message.state === "cancelled") {
      turn.input?.drop(uuid);
    }
  }

  private startInput(turn: Turn, restored?: Map<string, RestoredInput>): void {
    if (turn.input || !turn.source || !this.reportsLifecycle || this.turn !== turn) return;
    turn.input = new TurnInput(
      turn.source,
      (uuid, input) => this.input.push({ type: "user", uuid, priority: "next", message: { role: "user", content: buildQueuedInputContent(input) }, parent_tool_use_id: null } as SDKUserMessage),
      (uuid) => this.withdrawInput(uuid),
      () => this.complete(turn),
      restored,
      message => this.route(message),
      !!this.heldExit,
    );
  }

  private async withdrawInput(uuid: string): Promise<boolean> {
    try { return await this.runtime.cancelAsyncMessage?.(uuid) ?? false; }
    catch (error) {
      log("warn", `anthropic: withdrawing a queued message from Claude Code failed: ${error instanceof Error ? error.message : error}`);
      return false;
    }
  }

  /**
   * Claude Code took in queued input: commit it to the conversation where it
   * joined the turn, holding what Claude Code sends meanwhile.
   */
  private takeInput(turn: Turn, uuid: string, input: QueuedInput): void {
    const onQueuedInput = turn.state.callbacks.onQueuedInput;
    takeQueuedInput(turn.state, uuid);
    if (!onQueuedInput) return turn.input?.committed(uuid);
    turn.backlog = [];
    onQueuedInput([input]).then((messages) => {
      turn.input?.committed(uuid);
      this.markDelivered(messages.map(deliveryKey));
      this.drainBacklog(turn);
    }, (error) => {
      turn.backlog = null;
      this.failTurn(turn, error);
    });
  }

  /**
   * A stopped turn keeps its in-flight tool calls. Only the turn is
   * interrupted, as in Claude Code itself: background tasks keep running, and
   * a steering message or follow-up continues in this process. A daemon
   * restart instead leaves the turn running for the next daemon to show.
   */
  private abort(turn: Turn, reason: unknown): void {
    if (this.turn !== turn) return;
    if (reason === "daemon-restart" && this.relay) {
      this.detach("the daemon is restarting");
      return;
    }
    const through = this.lastSeenUuid;
    if (!turn.backlog) return this.finishAbort(turn, through);
    // Stop the runtime now, but commit the inputs and replies already
    // received before cutting off the transcript at this exact frame.
    turn.stopping = true;
    turn.input?.stopSending();
    turn.hostLifetime.abort();
    const interrupt = this.heldExit || turn.exit ? undefined
      : this.runtime.interrupt(turn.input?.untaken.length ? { cancelQueued: true } : undefined);
    // Its rejection belongs to this interrupt once the save settles.
    interrupt?.catch(() => {});
    const finish = () => {
      // A second started frame may have opened a new save.
      if (turn.backlog) turn.backlog.push(finish);
      else this.finishAbort(turn, through, interrupt);
    };
    turn.backlog.push(finish);
  }

  private finishAbort(turn: Turn, through: string | null, interrupt?: Promise<unknown>): void {
    this.turn = null;
    turn.input?.end();
    const untaken = turn.input?.untaken ?? [];
    turn.finish(null, createAbortError());
    if (this.closed) return;
    if (this.heldExit || turn.exit) return this.close("its process exited before Stop completed");
    if (turn.state.done) {
      // Its result is in: Claude Code was only still to take in queued input.
      this.relay?.commit(through, null);
      for (const uuid of untaken) void this.withdrawInput(uuid);
    } else {
      // The Claude Code turn now running answers the last queued input it took in, or the prompt.
      const promptUuid = turn.state.inputUuids.at(-1) ?? turn.state.promptUuid;
      // Everything read so far is saved; the relay drops the rest of the turn.
      this.relay?.commit(through, null, { promptUuid });
      // A follow-up can itself be stopped before the first result arrives.
      // Only the current interrupt may time out or fail this process.
      if (this.discard) clearTimeout(this.discard.deadline);
      const deadline = setTimeout(() => this.close("its interrupted turn did not end"), INTERRUPT_GRACE_MS);
      deadline.unref?.();
      const discard = { promptUuid, deadline, closeAfter: this.adopted };
      this.discard = discard;
      (interrupt ?? this.runtime.interrupt(untaken.length > 0 ? { cancelQueued: true } : undefined)).catch((error) => {
        if (this.discard === discard) this.fail(error);
      });
    }
  }

  private drainBacklog(turn: Turn): void {
    const backlog = turn.backlog ?? [];
    turn.backlog = null;
    for (const message of backlog) {
      if (typeof message !== "function") this.route(message);
      else if (this.turn === turn) message();
    }
    // Another started frame can have opened a new backlog for the same turn.
    if (turn.exit && !turn.backlog) this.runtimeExited(turn.exit.error);
  }

  private requestWake(): void {
    const wakeId = randomUUID();
    this.wakeId = wakeId;
    this.markDelivered([`${WAKE_KEY_PREFIX}${wakeId}`]);
    this.clearIdleTimer();
    // Claude Code answers finished tasks in order, one turn each.
    const note = this.notes.find(candidate => !candidate.shown);
    if (note) note.shown = true;
    const text = buildWakeText(note ? [note] : []);
    const refused = () => {
      // A restarting daemon queues nothing; the next one adopts the process and shows the turn.
      if (getDaemonShutdownMode() === "restart") this.detach("the daemon is restarting");
      else this.close("no turn can show what it started by itself");
    };
    const queued = this.convId && hooks?.wake(this.convId, text, wakeId);
    if (queued) queued.catch(() => { if (this.wakeId === wakeId) refused(); });
    else refused();
  }

  private markDelivered(keys: string[]): void {
    for (const deliveredKey of keys) this.delivered.add(deliveredKey);
    this.relay?.delivered(keys);
  }

  /** History now ends at `data`: the process continues from here, and its relay can forget what came before. */
  private committed(data: ResumeData | undefined, through?: string): void {
    if (!data?.resumeAt) return;
    this.resumePoint = { sessionId: data.sessionId, resumeAt: data.resumeAt };
    this.relay?.commit(through ?? data.resumeAt, this.resumePoint);
  }

  private noteTask(message: SdkRecord): void {
    const id = str(message.task_id);
    const status = str(message.status);
    // Ambient tasks (watchers) are not activity.
    if (!id || !status || !TERMINAL_TASK_STATUSES.has(status) || message.ambient === true) return;
    const task = this.tasks.get(id) ?? this.seenTasks.get(id);
    // A task a subagent launched reports to that subagent, as an Exocortex subagent's own tasks do.
    if (task?.parentTaskId) return;
    const summary = str(message.summary);
    // Only the tasks Claude Code answers with a turn of their own are noted.
    if ((status === "stopped" || status === "killed") && !SELF_STOPPED_SUMMARY.test(summary ?? "")) return;
    const runId = str(message.run_id);
    this.notes.push({
      id,
      ...(runId ? { runId } : {}),
      status,
      title: task?.title ?? summary ?? id,
      toolName: task?.toolName ?? "Task",
      ...(summary ? { summary } : {}),
      ...(str(message.output_file) ? { outputFile: str(message.output_file) } : {}),
    });
  }

  private updateTasks(raw: unknown): void {
    const live = new Map<string, LiveTask>();
    for (const entry of Array.isArray(raw) ? raw : []) {
      const task = asRecord(entry);
      const id = str(task?.task_id);
      // Ambient tasks (watchers) are not activity.
      if (!task || !id || task.ambient === true) continue;
      const taskType = str(task.task_type) ?? "task";
      const parentTaskId = str(task.parent_task_id);
      const seen: LiveTask = {
        title: str(task.description) || id,
        toolName: task.shell_kind === "monitor" ? "Monitor" : BACKGROUND_TASK_TOOLS[taskType] ?? taskType,
        ...(parentTaskId ? { parentTaskId } : {}),
      };
      this.seenTasks.set(id, { ...seen });
      this.taskTitles.set(id, seen.title);
      live.set(id, seen);
    }
    this.setTasks(live);
    this.settle();
  }

  /** Mirror Claude Code's live tasks as the conversation's background tasks. */
  private setTasks(live: Map<string, LiveTask>): void {
    const convId = this.convId;
    if (!convId) {
      this.tasks = live;
      return;
    }
    let changed = false;
    for (const id of this.tasks.keys()) {
      if (!live.has(id)) changed = setBackgroundTaskActive(convId, id, false) || changed;
    }
    for (const [id, task] of live) {
      const known = this.tasks.get(id);
      task.startedAt = known?.startedAt ?? this.taskStarts[id] ?? Date.now();
      // A known task is updated only when its description or kind changed.
      if (known && known.title === task.title && known.toolName === task.toolName) continue;
      const startedAt = task.startedAt;
      changed = setBackgroundTaskActive(convId, id, true, {
        title: task.title,
        startedAt,
        toolName: task.toolName,
        backgroundedAt: startedAt,
        // Claude Code starts no turn for a task it was told to stop, so the
        // stop is never shown as a turn's reason: nothing to suppress.
        stop: () => {
          this.runtime.stopTask(id).catch((error) => {
            log("warn", `anthropic: stopping Claude Code task ${id} failed: ${error instanceof Error ? error.message : error}`);
            // It runs on, so it can be stopped again.
            restoreRunningBackgroundTask(id);
          });
          return true;
        },
      }) || changed;
    }
    this.tasks = live;
    if (changed) hooks?.tasksChanged(convId);
  }

  /** Nothing needs the process: no turn, task, pending wake, held or interrupted turn. */
  private isIdle(): boolean {
    return !this.closed && !this.keepAlive && !this.turn && this.tasks.size === 0 && this.wakeId === null
      && !this.held && !this.discard && this.buffer.length === 0;
  }

  /**
   * Close once nothing has needed the process for the idle policy's time, or
   * sooner when the idle caps need room. Going idle again does not extend a
   * wait already running.
   */
  private settle(): void {
    if (!this.isIdle() || this.idleTimer) return;
    this.idleSince = Date.now();
    const keepMs = idlePolicy.keepMs;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isIdle()) this.close(`idle with no background tasks for ${formatDuration(keepMs)}`);
    }, keepMs);
    this.idleTimer.unref?.();
    enforceIdleCaps();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.idleSince = null;
  }

  /** The turn a host tool call runs under; Claude Code can make one before its own turn is shown. */
  private turnBinding(): Promise<HostToolBinding> {
    if (this.closed || this.heldExit || this.turn?.exit) return Promise.reject(new Error("The Claude Code process closed."));
    if (this.discard || this.turn?.stopping) return Promise.reject(new Error("Claude Code is still interrupting the previous turn."));
    const current = this.turn?.binding;
    if (current) return Promise.resolve(current);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (binding: HostToolBinding) => { clearTimeout(timer); resolve(binding); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      const timer = setTimeout(() => {
        this.bindingWaiters = this.bindingWaiters.filter(entry => entry !== waiter);
        reject(new Error("No Exocortex turn is showing this Claude Code turn, so its Exocortex tools are unavailable."));
      }, BINDING_WAIT_MS);
      this.bindingWaiters.push(waiter);
    });
  }
}
