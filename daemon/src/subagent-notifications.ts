/**
 * Durable detached-send completion notifications.
 *
 * The running target -> notifying-parent relationship cannot live only in a
 * Promise callback: that callback disappears when the daemon restarts. This
 * sidecar is written before a detached turn starts, transitions to `ready` when
 * the target outcome is known, and is removed only after the notification user
 * message is durably present in the parent's transcript. Historical API names
 * retain "subagent", while `trackAsSubagent` distinguishes actual child work
 * from sends to ordinary existing conversations.
 *
 * Report contract 2 (Dec 11 2026, docs/delegation-models.md): an agent's final
 * text is a private work log. A child reports by messaging its parent (exo
 * message); these records are the safety net. A turn that owes a report (its
 * task, or a turn its parent asked for) and ends without one tells the parent
 * "finished without a report" with its work log; any other turn that ends
 * cleanly sends nothing. Failures and stops are reported as before. Records
 * without `contract: 2` (turns begun before the change) report their final
 * text as they always did.
 */

import { copyFileSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { dataDir } from "@exocortex/shared/paths";
import type { ParentNotificationTarget } from "./protocol";
import { MAX_EXO_SUBAGENT_DEPTH, type Block, type StoredMessage, type SubagentQuestion, type TaskReply, type UserMessageAutomation } from "./messages";
import * as convStore from "./conversations";
import type { QueuedMessage } from "./message-queue";
import { hasMessageMetadata } from "./persistence";
import { diskSettled, flushDiskSync, removeFileSoon, writeFileSoon } from "./disk-queue";
import { log } from "./log";

const FILE_VERSION = 1;

type PendingReport = { queueId: string; parentConvId: string; since: number };
// A delayed receipt check may overlap a new report that has not reached
// its queue yet. Only the previous daemon's attempts need reconciliation.
const restoredReports = new WeakSet<PendingReport>();

export interface PendingSubagentNotification {
  id: string;
  childConvId: string;
  parentConvId: string;
  task: string;
  maxChars?: number;
  childStartedAt: number;
  subagentMaxDepth: number | null;
  /** Whether this detached turn is a child subagent task owned by the parent. */
  trackAsSubagent: boolean;
  /** The target was the child's policy parent. A separate CLI recipient must not follow a policy change. */
  followsParent?: true;
  /** After a crash during reparent, check the earlier recipient too until both receipts are known. */
  previousParentConvId?: string;
  /** Proposed destination while removing a ready notice from its old queue. */
  transferTo?: string;
  /** What woke a subagent whose task already reported (a follow-up turn), for the notice. */
  trigger?: string;
  /**
   * The parent asked for this turn: its own message started or joined it, so
   * the turn reports even when the child is still waiting on more work.
   */
  asked?: boolean;
  /** 2: the child reports by message and this record is the safety net. Absent: its final text is its report. */
  contract?: 2;
  /** Contract 2: this turn owes its parent a report (its task, a turn the parent asked for, or a debt a held record carried over). */
  owesReport?: boolean;
  /** Contract 2: the child messaged the parent during this turn. */
  reported?: boolean;
  /** Follow-up number within this notification. The task itself is zero. */
  questionNumber?: number;
  /** Explicit answers awaiting their queue receipts. A move can change the
   * current parent but not the destination of a message already sent. */
  pendingReports?: PendingReport[];
  /**
   * running: the turn is in flight. held: it ended while the child still waits
   * on something that will wake it (its subagents, a wake, queued input) and
   * the parent did not ask; the notice is kept, not sent, until the next turn
   * replaces it or nothing is left to wake the child (then it is sent).
   * ready: the notice is being delivered.
   */
  state: "running" | "held" | "ready";
  /** Complete model-visible parent prompt. On a running turn, a fallback for Stop during cleanup. */
  text?: string;
  /** Only the queued copy survived. Without its original text we cannot rule out an edit. */
  textFromQueue?: true;
  /** An owner edit superseded the work log. Only this queue row may send it. */
  editedQueueId?: string;
  createdAt: number;
  updatedAt: number;
}

interface PendingSubagentNotificationsFile {
  version: typeof FILE_VERSION;
  updatedAt: number;
  notifications: PendingSubagentNotification[];
}

export interface SubagentNotificationOutcome {
  ok: boolean;
  blocks: Block[];
  error?: string;
  aborted?: boolean;
  watchdog?: boolean;
  /** True only for the intentional abort used to hand a stream to a new daemon. */
  daemonRestart?: boolean;
  /** What the child still waits on when the turn ends (see subagent-pending-work). */
  pendingWork?: string[];
  /** Something pending will wake the child again soon (its subagents, a wake due soon, queued input). */
  awaitsWake?: boolean;
  /** The turn's finalizer already settled its records (see AssistantTurnOutcome). */
  notificationsSettled?: boolean;
}

export interface SubagentNotificationRuntime {
  begin(
    parent: ParentNotificationTarget,
    childConvId: string,
    task: string,
    childStartedAt: number,
    subagentMaxDepth: number | null,
    trackAsSubagent?: boolean,
    trigger?: string,
    asked?: boolean,
  ): PendingSubagentNotification;
  complete(childConvId: string, outcome: SubagentNotificationOutcome): void;
  deliverReady(childConvId?: string): void;
  /** A successor can fail before its queue entry reaches the idle pump. */
  noticeRefused?(queueId: string, outcome: { error?: string; retryableAdmission?: true }): void;
  /**
   * Automated input reached a subagent's turn (admitted it, or joined it at a
   * tool boundary): its parent's or a sibling's message, its own subagent's
   * result, a finished background task, a wake. When no record is reporting
   * this turn yet, report it to the subagent's parent like a task.
   */
  relayFollowUp?(convId: string, automation: UserMessageAutomation, text: string, startedAt: number): void;
  /** The owner's own prompt started or joined a subagent's turn: show it under its parent, unreported. */
  trackOwnerTurn?(convId: string, startedAt: number): void;
  /**
   * Send held notices whose child is idle with nothing left to wake it soon (all
   * children when omitted). Runs on a timer, when a task ends and at boot.
   */
  releaseHeld?(childConvId?: string): void;
  /**
   * A child moved to another parent: its unsent notices (running, held, and
   * ready ones not yet being delivered) follow it. Returns how many moved.
   */
  retarget?(childConvId: string, fromParentId: string, toParentId: string, subagentMaxDepth: number | null): number;
}

const notifications = new Map<string, PendingSubagentNotification>();
const runtimeByServer = new WeakMap<object, SubagentNotificationRuntime>();
let loaded = false;
/**
 * Records that may have been delivered already: those on disk when the
 * daemon started (the last one can have stopped between the delivery and
 * forgetting the record), and those whose delivery failed, maybe after the
 * prompt was stored. Only a lookup of this failure may resolve it. A retry
 * may itself fail while a slower lookup of the previous attempt is pending.
 */
const uncertain = new Map<string, symbol>();

// A receipt retry can finish after recovery has restored a held task to the
// sidebar. The current handler owns that entry and its subscribers.
type HeldReceiptListener = (record: PendingSubagentNotification) => void;
let heldReceiptListener: HeldReceiptListener | undefined;
export function onHeldSubagentReceipt(listener: HeldReceiptListener): () => void {
  heldReceiptListener = listener;
  return () => { if (heldReceiptListener === listener) heldReceiptListener = undefined; };
}

/** A cancellation repeated after queue removal must still finish writing the notice file. */
const withdrawing = new Set<string>();
/** Pending strict removals are omitted only from the proposed file contents. */
const pullingBack = new Set<string>();

export function pendingSubagentNotificationsPath(): string {
  return join(dataDir(), "subagent-notifications.json");
}

function normalizeRecord(raw: unknown): PendingSubagentNotification | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Partial<PendingSubagentNotification>;
  if (typeof record.id !== "string" || !record.id.trim()) return null;
  if (typeof record.childConvId !== "string" || !record.childConvId.trim()) return null;
  if (typeof record.parentConvId !== "string" || !record.parentConvId.trim()) return null;
  if (typeof record.task !== "string") return null;
  if (record.state !== "running" && record.state !== "held" && record.state !== "ready") return null;
  if (!Number.isFinite(record.childStartedAt) || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)) return null;
  if (record.state !== "running" && typeof record.text !== "string") return null;

  const maxChars = typeof record.maxChars === "number" && Number.isFinite(record.maxChars) && record.maxChars > 0
    ? Math.floor(record.maxChars)
    : undefined;
  const subagentMaxDepth = typeof record.subagentMaxDepth === "number"
    && Number.isInteger(record.subagentMaxDepth)
    && record.subagentMaxDepth >= 0
    && record.subagentMaxDepth <= MAX_EXO_SUBAGENT_DEPTH
      ? record.subagentMaxDepth
      : null;
  return {
    id: record.id,
    childConvId: record.childConvId,
    parentConvId: record.parentConvId,
    task: record.task,
    ...(maxChars ? { maxChars } : {}),
    childStartedAt: Number(record.childStartedAt),
    subagentMaxDepth,
    // Version-1 records predate cross-conversation classification and were all
    // projected as subagent activity, so retain that behavior when reloading.
    trackAsSubagent: record.trackAsSubagent !== false,
    ...(record.followsParent === true ? { followsParent: true as const } : {}),
    ...(record.state === "ready" && typeof record.transferTo === "string" && record.transferTo ? { transferTo: record.transferTo } : {}),
    ...(typeof record.previousParentConvId === "string" && record.previousParentConvId ? { previousParentConvId: record.previousParentConvId } : {}),
    ...(typeof record.trigger === "string" && record.trigger ? { trigger: record.trigger } : {}),
    ...(record.asked === true ? { asked: true } : {}),
    ...(record.contract === 2 ? { contract: 2 as const } : {}),
    ...(record.contract === 2 && record.owesReport === true ? { owesReport: true } : {}),
    ...(record.contract === 2 && record.reported === true ? { reported: true } : {}),
    ...(record.contract === 2 && record.questionNumber && Number.isSafeInteger(record.questionNumber) && record.questionNumber > 0
      ? { questionNumber: record.questionNumber } : {}),
    ...(record.contract === 2 && Array.isArray(record.pendingReports) && record.pendingReports.length
      && record.pendingReports.every(item => typeof item?.queueId === "string" && item.queueId
        && typeof item.parentConvId === "string" && item.parentConvId)
      ? { pendingReports: record.pendingReports.map(({ queueId, parentConvId, since }) => ({
        queueId, parentConvId, since: Number.isFinite(since) ? since : Number(record.childStartedAt),
      })) } : {}),
    state: record.state,
    ...(record.state !== "running" ? { text: record.text! } : {}),
    ...(record.state === "ready" && record.textFromQueue === true ? { textFromQueue: true as const } : {}),
    ...(record.state === "ready" && typeof record.editedQueueId === "string" && record.editedQueueId ? { editedQueueId: record.editedQueueId } : {}),
    createdAt: Number(record.createdAt),
    updatedAt: Number(record.updatedAt),
  };
}

export function reloadPendingSubagentNotifications(): PendingSubagentNotification[] {
  const path = pendingSubagentNotificationsPath();
  flushDiskSync(path);
  notifications.clear();
  uncertain.clear();
  withdrawing.clear();
  pullingBack.clear();
  loaded = true;
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<PendingSubagentNotificationsFile>;
    if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.notifications)) {
      throw new Error("unsupported version or missing notifications array");
    }
    for (const raw of parsed.notifications) {
      const record = normalizeRecord(raw);
      if (!record) continue;
      notifications.set(record.id, record);
      for (const report of record.pendingReports ?? []) restoredReports.add(report);
      // The database can already hold the result of a running or held task
      // before its corresponding file replacement reaches disk.
      uncertain.set(record.id, Symbol());
    }
  } catch (err) {
    log("error", `subagent notifications: cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
    // The next save replaces it; keep the unreadable original for recovery.
    try { copyFileSync(path, `${path}.corrupt-${Date.now()}`); } catch { /* best effort */ }
  }
  return listPendingSubagentNotifications();
}

function ensureLoaded(): void {
  if (!loaded) reloadPendingSubagentNotifications();
}

function storedNotifications(): PendingSubagentNotification[] {
  const records: PendingSubagentNotification[] = [];
  for (const record of notifications.values()) {
    if (pullingBack.has(record.id)) continue;
    records.push(record.state === "running" && record.text !== undefined
      ? { ...record, state: "ready", pendingReports: undefined }
      : record);
  }
  return records;
}

function save(): void {
  const path = pendingSubagentNotificationsPath();
  if (notifications.size === 0 || (pullingBack.size >= notifications.size && [...notifications.keys()].every(id => pullingBack.has(id)))) {
    removeFileSoon(path);
    return;
  }
  writeFileSoon(path, () => JSON.stringify({
    version: FILE_VERSION,
    updatedAt: Date.now(),
    notifications: storedNotifications(),
  } satisfies PendingSubagentNotificationsFile, null, 2) + "\n", {
    mode: 0o600,
    onError: err => log("error", `subagent notifications: could not save: ${err instanceof Error ? err.message : String(err)}`),
  });
}

/** A running notice can replay its task on its own after a crash. Save a
 * stopped notice before acknowledging Stop, but let the normal finalizer
 * collect partial output and decide when to notify the parent. */
export function rememberSubagentStop(childConvId: string): void {
  const id = runningSubagentNotificationId(childConvId);
  const record = id && notifications.get(id);
  if (!record || record.text !== undefined) return;
  record.text = buildSubagentNotificationText(record, { ok: false, aborted: true, blocks: [] });
  save();
}

export function pendingSubagentNotificationsStored(childConvId?: string): Promise<void> {
  // A retried Stop can arrive after the child's finalizer. Check both its
  // running and settled notices, but never gate unrelated chats on this file.
  if (childConvId !== undefined && ![...notifications.values()].some(record => record.childConvId === childConvId)) {
    return Promise.resolve();
  }
  return diskSettled(pendingSubagentNotificationsPath(), save);
}

/** Unknown originals (including a queue that survived its sidecar) must
 * never overwrite the owner's version with a reconstructed work log. */
export function isEditedQueuedNotice(entry: QueuedMessage): boolean {
  if (!entry.subagentNotificationId) return false;
  ensureLoaded();
  const record = notifications.get(entry.subagentNotificationId);
  return !record || !!record.textFromQueue || entry.text !== record.text || entry.timing !== "next-turn" || !!entry.images?.length;
}

const savingEdits = new WeakMap<PendingSubagentNotification, Promise<void>>();

/** A crash after a queue removal but before its acknowledgement must never
 * restore a superseded work log. Store only the queue identity here. */
export function recordNoticeEdit(entry: QueuedMessage): Promise<void> | undefined {
  if (!entry.subagentNotificationId) return;
  ensureLoaded();
  const record = notifications.get(entry.subagentNotificationId);
  if (!record || record.state !== "ready" || record.parentConvId !== entry.convId) return;
  const previous = record.editedQueueId;
  const id = isEditedQueuedNotice(entry) ? entry.id : undefined;
  if (id === previous) return savingEdits.get(record);
  if (id) record.editedQueueId = id;
  else delete record.editedQueueId;
  save();
  const stored = diskSettled(pendingSubagentNotificationsPath()).catch(error => {
    if (notifications.get(record.id) === record && record.editedQueueId === id) {
      if (previous) record.editedQueueId = previous;
      else delete record.editedQueueId;
      save();
    }
    throw new Error(`Could not save the edited report receipt: ${error}`);
  }).finally(() => { if (savingEdits.get(record) === stored) savingEdits.delete(record); });
  savingEdits.set(record, stored);
  return stored;
}

export function listPendingSubagentNotifications(
  options: { childConvId?: string; state?: PendingSubagentNotification["state"] } = {},
): PendingSubagentNotification[] {
  ensureLoaded();
  return [...notifications.values()]
    .filter((record) => !options.childConvId || record.childConvId === options.childConvId)
    .filter((record) => !options.state || record.state === options.state)
    .map((record) => ({ ...record }));
}

export function beginPendingSubagentNotification(
  parent: ParentNotificationTarget,
  childConvId: string,
  task: string,
  childStartedAt: number,
  subagentMaxDepth: number | null,
  trackAsSubagent = true,
  trigger?: string,
  asked = false,
  contract: 1 | 2 = 2,
): PendingSubagentNotification {
  ensureLoaded();
  // A held notice is superseded by the child's next turn for the same parent:
  // that turn's reply is the newer result, so the held one is never sent.
  // Under contract 2 the held record is a report still owed: the next turn
  // carries the debt.
  const superseded = [...notifications.values()].filter((record) =>
    record.childConvId === childConvId && record.state === "held" && record.parentConvId === parent.convId
  );
  const alreadyRunning = [...notifications.values()].find((record) =>
    record.childConvId === childConvId && record.state === "running"
  );
  if (alreadyRunning) {
    if (alreadyRunning.parentConvId === parent.convId && alreadyRunning.childStartedAt === childStartedAt) {
      for (const held of superseded) notifications.delete(held.id);
      if (superseded.length > 0) save();
      return { ...alreadyRunning };
    }
    throw new Error(`Subagent ${childConvId} already has an interrupted parent notification pending; replay or abort it before starting another detached task.`);
  }

  const now = Date.now();
  const record: PendingSubagentNotification = {
    id: `${childConvId}:${childStartedAt}:${Math.random().toString(36).slice(2, 10)}`,
    childConvId,
    parentConvId: parent.convId,
    task,
    ...(typeof parent.maxChars === "number" && parent.maxChars > 0 ? { maxChars: Math.floor(parent.maxChars) } : {}),
    childStartedAt,
    subagentMaxDepth,
    trackAsSubagent,
    ...(trackAsSubagent && convStore.getPolicyMetadata(childConvId)?.subagentPolicy?.parentConversationId === parent.convId
      ? { followsParent: true as const } : {}),
    ...(trigger ? { trigger } : {}),
    ...(asked ? { asked: true } : {}),
    ...(contract === 2 ? {
      contract: 2 as const,
      ...(asked || !trigger || superseded.length > 0 ? { owesReport: true } : {}),
    } : {}),
    state: "running",
    createdAt: now,
    updatedAt: now,
  };
  // A wake inherits the same debt and any answer still being written or
  // checked. A fresh task or parent question needs a new answer.
  if (contract === 2 && trigger && !asked && superseded.length) {
    const reports = superseded.flatMap(held => held.pendingReports ?? []);
    if (reports.length) record.pendingReports = reports;
    if (reports.some(report => restoredReports.has(report))) uncertain.set(record.id, Symbol());
  }
  // One write replaces the held notice.
  for (const held of superseded) {
    notifications.delete(held.id);
    uncertain.delete(held.id);
  }
  notifications.set(record.id, record);
  save();
  return { ...record };
}

/** "Woken by" line of a follow-up turn's notice, from the parent's point of view. */
export function followUpTrigger(automation: UserMessageAutomation, parentConvId: string): string {
  const from = (id: string | undefined) => {
    if (!id) return "another conversation";
    const title = convStore.getIndexedSummary(id)?.title?.trim();
    return title ? `exo:${id} (${capText(title, 60)})` : `exo:${id}`;
  };
  switch (automation.kind) {
    case "exo_send":
      return automation.sourceId === parentConvId ? "your message" : `a message from ${from(automation.sourceId)}`;
    case "subagent_completion": return `a report from its subagent ${from(automation.sourceId)}`;
    case "background_task_completion": return "one of its background tasks finishing";
    case "chrono_wake":
    case "chrono_hard_wake": return "a wake it scheduled";
    case "external_notification": return "an external notification";
    case "goal_continuation": return "goal continuation";
    default: return automation.kind;
  }
}

function joinText(blocks: Block[]): string {
  return blocks
    .filter((block): block is Extract<Block, { type: "text" }> => block.type === "text")
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

/**
 * The child's final message of the turn: its text after the last tool call,
 * without the progress lines it wrote along the way (the full turn stays in
 * its conversation). An empty final message falls back to the last non-empty
 * text block.
 */
export function finalTextFromBlocks(blocks: Block[]): string {
  const lastTool = blocks.findLastIndex((block) => block.type === "tool_call" || block.type === "tool_result");
  return joinText(blocks.slice(lastTool + 1))
    || joinText(blocks.filter((block) => block.type === "text" && block.text.trim()).slice(-1));
}

function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

/**
 * Whether a turn's notice is held rather than sent: it ended normally while
 * something pending will wake the child again soon, and the parent did not ask.
 */
export function holdsSubagentNotification(record: Pick<PendingSubagentNotification, "asked">, outcome: SubagentNotificationOutcome): boolean {
  return outcome.ok && !outcome.aborted && outcome.awaitsWake === true && record.asked !== true;
}

export function buildSubagentNotificationText(
  record: PendingSubagentNotification,
  outcome: SubagentNotificationOutcome,
): string {
  const title = (convStore.getIndexedSummary(record.childConvId)?.title || record.task.split("\n")[0] || "subagent task").trim();
  const stopped = outcome.aborted === true && !outcome.watchdog;
  const held = holdsSubagentNotification(record, outcome);
  const pending = stopped ? [] : outcome.pendingWork ?? [];
  const text = finalTextFromBlocks(outcome.blocks);
  const body = stopped
    ? text
    : outcome.ok
      ? (text || "(subagent completed without text output)")
      : (outcome.error || "Subagent did not complete successfully.");
  // A held notice is sent only once what it waited on is gone without waking it.
  const status = stopped ? "stopped" : !outcome.ok ? "failed" : held ? "replied"
    : pending.length > 0 ? "replied (still working)" : "completed";
  const section = stopped ? "Partial output" : outcome.ok ? "Result" : "Error";
  return [
    `[notification] Subagent ${status}: exo:${record.childConvId}`,
    `Task: ${capText(title, 160)}`,
    ...(record.trigger ? [`Woken by: ${record.trigger}`] : []),
    ...(stopped ? ["", "Its turn was stopped before it finished (from the TUI, or cancelled). It reports again only if something wakes it."] : []),
    ...(held
      ? ["", `Its latest reply, sent late: that turn ended while it still waited on ${pending.join(", ")}, and nothing has woken it since. It reports again only if something wakes it.`]
      : pending.length > 0 ? ["", `Still waiting on: ${pending.join(", ")}. You get another notice when it finishes.`] : []),
    ...(body ? ["", `${section}:`, capText(body, record.maxChars ?? 6000)] : []),
    "",
    "Full details:",
    `Inspect conversation ${record.childConvId} through daemon IPC (load_conversation/load_conversation_history); read shared/src/protocol.ts for fields.`,
    `Follow up: exo message {conversation: "${record.childConvId}", text}`,
  ].join("\n");
}

/**
 * The safety net's notice (contract 2): a turn that owed its parent a report
 * ended without messaging it. Its work log (final text) goes along, capped as
 * a result is.
 */
export function buildUnreportedNotificationText(
  record: PendingSubagentNotification,
  outcome: SubagentNotificationOutcome,
): string {
  // An ask's prompt starts with a header naming who asks (exocortex-tool-runtime askHeader); the task is what follows.
  const task = record.task.replace(/^\[message from [^\n]*\]\n+/, "");
  const title = (convStore.getIndexedSummary(record.childConvId)?.title || task.split("\n")[0] || "subagent task").trim();
  const held = holdsSubagentNotification(record, outcome);
  const pending = outcome.pendingWork ?? [];
  const text = finalTextFromBlocks(outcome.blocks);
  const child = record.trackAsSubagent;
  return [
    child
      ? `[notification] Subagent finished without a report: exo:${record.childConvId}`
      : `[notification] Conversation finished without a reply: exo:${record.childConvId}`,
    `Task: ${capText(title, 160)}`,
    ...(record.trigger ? [`Woken by: ${record.trigger}`] : []),
    "",
    held
      ? `Its turn ended without messaging you while it still waited on ${pending.join(", ")}, and nothing has woken it since.`
      : `Its turn ended without messaging you${pending.length > 0 ? ` (still waiting on: ${pending.join(", ")})` : ""}.`,
    "Below is its work log (its final text, not written for you).",
    "",
    "Work log:",
    text ? capText(text, record.maxChars ?? 6000) : "(no text)",
    "",
    "Full details:",
    `Inspect conversation ${record.childConvId} through daemon IPC (load_conversation/load_conversation_history); read shared/src/protocol.ts for fields.`,
    `Follow up: exo message {conversation: "${record.childConvId}", text}`,
  ].join("\n");
}

/**
 * How a contract-2 record settles: a failure or stop is reported as before;
 * a turn that reported, or owed nothing, ends silently (null); a turn that
 * owed a report and sent none gets the safety net's notice.
 */
function settleContract2(record: PendingSubagentNotification, outcome: SubagentNotificationOutcome): "failure" | "unreported" | null {
  if (!outcome.ok || outcome.aborted) return "failure";
  if (record.reported || !record.owesReport) return null;
  return "unreported";
}

/**
 * Before startup rebuilds Tasks, a running child or a pending notification
 * can still wake its parent. Two stored answers may be recovered together.
 * A silent one owes no further wake, regardless of their order on disk.
 */
export function parentsAwaitingSubagentReports(completed: ReadonlyMap<string, SubagentNotificationOutcome>): Set<string> {
  const awaiting = new Set<string>();
  for (const record of listPendingSubagentNotifications()) {
    if (record.state === "ready" && convStore.noticeCannotWake(record.id)) continue;
    if (record.state === "running") {
      const outcome = completed.get(record.childConvId);
      if (!outcome && !record.trackAsSubagent) continue;
      if (outcome && record.contract === 2 && settleContract2(record, outcome) === null) continue;
    }
    awaiting.add(record.parentConvId);
  }
  return awaiting;
}

/**
 * Atomically settle every running notification associated with one child.
 * Daemon-restart aborts deliberately remain running for replay by the next
 * process, and an outcome its turn already settled is not applied again (it
 * would land on a queued successor's record); every other outcome becomes
 * ready, a stop as a "stopped" notice so the child does not silently vanish
 * from its parent, except a turn the parent did not ask for that ends while
 * something will wake the child again: that one is held (see the state
 * field), replacing any older held notice for the same parent. A parent's own
 * `exo abort` cancels the records first (cancelRunningSubagentNotifications).
 */
export function settlePendingSubagentNotifications(
  childConvId: string,
  outcome: SubagentNotificationOutcome,
): { ready: PendingSubagentNotification[]; removed: PendingSubagentNotification[] } {
  ensureLoaded();
  const running = [...notifications.values()].filter((record) =>
    record.childConvId === childConvId && record.state === "running"
  );
  if (running.length === 0 || outcome.notificationsSettled || (outcome.aborted && outcome.daemonRestart)) {
    return { ready: [], removed: [] };
  }

  const now = Date.now();
  const removed: PendingSubagentNotification[] = [];
  const settled: PendingSubagentNotification[] = [];
  for (const record of running) {
    const contract2 = record.contract === 2 ? settleContract2(record, outcome) : undefined;
    if (contract2 === null) {
      notifications.delete(record.id);
      removed.push({ ...record });
      continue;
    }
    if (contract2 === "failure") delete record.pendingReports;
    settled.push({
      ...record,
      // A failure is sent at once; a missing report waits like a held reply.
      state: contract2 !== "failure" && holdsSubagentNotification(record, outcome) ? "held" : "ready",
      text: contract2 === "unreported" ? buildUnreportedNotificationText(record, outcome) : buildSubagentNotificationText(record, outcome),
      updatedAt: now,
    });
  }
  for (const record of settled) notifications.set(record.id, record);
  // One held notice per child and parent: the newest replaces an older one.
  for (const record of settled.filter((candidate) => candidate.state === "held")) {
    for (const older of [...notifications.values()]) {
      if (older.id !== record.id && older.state === "held" && older.childConvId === record.childConvId
        && older.parentConvId === record.parentConvId) notifications.delete(older.id);
    }
  }
  save();
  return {
    ready: settled.filter((record) => record.state === "ready").map((record) => ({ ...record })),
    removed,
  };
}

function reportTargets(childConvId: string, parentConvId: string): PendingSubagentNotification[] {
  ensureLoaded();
  return [...notifications.values()].filter(record =>
    record.childConvId === childConvId && record.parentConvId === parentConvId && record.contract === 2);
}

function clearReport(record: PendingSubagentNotification, queueId: string): boolean {
  if (!record.pendingReports?.some(report => report.queueId === queueId)) return false;
  record.pendingReports = record.pendingReports.filter(report => report.queueId !== queueId);
  if (!record.pendingReports.length) delete record.pendingReports;
  return true;
}

function reportOwner(target: PendingSubagentNotification, queueId?: string): PendingSubagentNotification | undefined {
  const original = notifications.get(target.id);
  if (original || !queueId) return original;
  // A wake can take over a held notice while the queue write is in flight.
  for (const record of notifications.values()) {
    if (record.childConvId === target.childConvId && record.pendingReports?.some(report => report.queueId === queueId)) return record;
  }
}

/** Until the receipt is durable, the queue entry can be the only evidence
 * the child reported. A withdrawal must not leave a fallback to send on boot. */
function protectReportReceipt(queueId: string): void {
  withdrawing.add(queueId);
  void diskSettled(pendingSubagentNotificationsPath()).then(() => { withdrawing.delete(queueId); }, () => {
    // Keep this ID so a pullback can retry the save.
  });
}

/** Pay the questions this message could answer when it was written. */
function markReported(targets: PendingSubagentNotification[], queueId?: string): PendingSubagentNotification[] {
  const dropped: PendingSubagentNotification[] = [];
  let changed = false;
  for (const target of targets) {
    const record = reportOwner(target, queueId);
    if (!record) continue;
    const confirmed = queueId && clearReport(record, queueId);
    if (!confirmed && record !== target) continue;
    if (confirmed) changed = true;
    if (record.state === "running" && !record.reported) {
      record.reported = true;
      record.updatedAt = Date.now();
      changed = true;
    } else if (record.state === "held" || (confirmed && record.state === "ready")) {
      // The turn can end during delivery. Only the fallback for this exact
      // answer can be withdrawn. Failures and fresh questions clear its IDs.
      notifications.delete(record.id);
      dropped.push({ ...record });
      changed = true;
    }
  }
  if (changed) save();
  if (queueId) protectReportReceipt(queueId);
  return dropped;
}

export function markSubagentNotificationsReported(childConvId: string, parentConvId: string): PendingSubagentNotification[] {
  return markReported(reportTargets(childConvId, parentConvId));
}

/** Persist the link to an explicit answer before the parent's queue can
 * outlive the child's "reported" flag. Ordinary notes have no such debt. */
export function prepareSubagentReport(childConvId: string, parentConvId: string) {
  const targets = reportTargets(childConvId, parentConvId);
  const owed = targets.filter(record => record.state === "held"
    || (record.state === "running" && record.owesReport && !record.reported));
  const queueId = owed.length ? crypto.randomUUID() : undefined;
  const prepare = async (id: string) => {
    for (const record of owed) record.pendingReports = [...record.pendingReports ?? [], { queueId: id, parentConvId, since: record.childStartedAt }];
    try {
      save();
      await diskSettled(pendingSubagentNotificationsPath());
    } catch {
      throw new Error("Could not save this report before sending. Retry after storage recovers.");
    }
  };
  return {
    queueId,
    ready: queueId ? prepare(queueId) : undefined,
    current: () => owed.some(target => {
      const record = reportOwner(target, queueId);
      return record?.parentConvId === parentConvId && record.pendingReports?.some(report => report.queueId === queueId);
    }),
    sent: () => markReported(targets, queueId),
    [Symbol.dispose]() {
      if (!queueId) return;
      let changed = false;
      for (const target of owed) {
        const record = reportOwner(target, queueId);
        if (record && clearReport(record, queueId)) changed = true;
      }
      if (changed) save();
    },
  };
}

export function runningSubagentNotificationId(childConvId: string): string | undefined {
  ensureLoaded();
  for (const record of notifications.values()) {
    if (record.childConvId === childConvId && record.state === "running") return record.id;
  }
}

/**
 * Only the starter handles a failed admission. It can return from loading the
 * chat after Stop released its handoff and a successor took over. Even an idle
 * child can have a new running record (e.g. asleep in Chrono). With no record
 * left the starter can still clean up its parent's activity marker.
 */
export function canFinishSubagentAdmission(childConvId: string, notificationId: string | undefined): boolean {
  if (convStore.isStreaming(childConvId)) return false;
  const current = runningSubagentNotificationId(childConvId);
  if (current !== undefined) return current === notificationId;
  // A successor waiting for its own children keeps the activity marker too.
  for (const record of notifications.values()) {
    if (record.childConvId === childConvId && record.state === "held") return false;
  }
  return true;
}

/** The running record reporting `childConvId`'s turn to `parentConvId`, if any. */
export function runningSubagentNotification(childConvId: string, parentConvId: string): PendingSubagentNotification | null {
  ensureLoaded();
  const record = [...notifications.values()].find((candidate) =>
    candidate.childConvId === childConvId && candidate.parentConvId === parentConvId && candidate.state === "running");
  return record ? { ...record } : null;
}

/** Send a child's held notices: nothing it waited on is left to wake it. */
export function releaseHeldSubagentNotifications(childConvId: string): PendingSubagentNotification[] {
  ensureLoaded();
  const held = [...notifications.values()].filter((record) => record.childConvId === childConvId && record.state === "held");
  if (held.length === 0) return [];
  const now = Date.now();
  const ready = held.map((record): PendingSubagentNotification => ({ ...record, state: "ready", updatedAt: now }));
  for (const record of ready) notifications.set(record.id, record);
  save();
  return ready.map((record) => ({ ...record }));
}

export function subagentQuestionNumber(notificationId: string): number | undefined {
  ensureLoaded();
  return notifications.get(notificationId)?.questionNumber;
}

/** Administrative queue notices use the parent's identity but ask nothing. */
export function subagentQuestionSource(automation: UserMessageAutomation, text: string): string | undefined {
  return automation.kind === "exo_send" && !text.startsWith("[exo] ") ? automation.sourceId : undefined;
}

function reopensDebt(record: PendingSubagentNotification): boolean {
  return record.contract === 2 && (!record.owesReport || !!record.reported || !!record.pendingReports?.length);
}

/** Relay runs after the prompt save. An interrupted replay needs the same
 * evidence if the daemon stops between that save and the notice update. */
export function stampQueuedSubagentQuestion(childConvId: string, prompt: StoredMessage, text: string): void {
  const { automation, queueEntryId, startedAt } = prompt.metadata ?? {};
  const parent = queueEntryId && automation && subagentQuestionSource(automation, text);
  if (!parent) return;
  const policy = convStore.getPolicyMetadata(childConvId)?.subagentPolicy;
  if (policy?.parentConversationId !== parent || policy.detached || childConvId === parent || !convStore.hasConversation(parent)) return;
  const record = runningSubagentNotification(childConvId, parent);
  if (!record || !reopensDebt(record) || isTaskPrompt(record, startedAt)) return;
  prompt.metadata = {
    ...prompt.metadata!, subagentPromptQuestion: { id: record.id, number: (record.questionNumber ?? 0) + 1 },
  };
}

function isTaskPrompt(record: PendingSubagentNotification, startedAt: number | undefined): boolean {
  return !record.trigger && record.childStartedAt === startedAt;
}

function markAsked(record: PendingSubagentNotification, questionNumber: number): void {
  delete record.pendingReports;
  const owes = record.contract === 2 ? { owesReport: true, reported: false, questionNumber } : {};
  notifications.set(record.id, { ...record, asked: true, ...owes, updatedAt: Date.now() });
}

/** The prompt or its answer can reach disk before the question's notification update.
 * A report for this question (or a later one) must still silence its fallback.
 * Recovery may resume a turn that has yet to answer. */
export function recoverSubagentQuestion(notificationId: string, questionNumber?: number): void {
  const record = notifications.get(notificationId);
  if (record?.contract !== 2 || record.state !== "running") return;
  // Keep both sources through a second restart until this verified question
  // (or miss) and the earlier parent's receipt check have both been applied.
  const checkedMove = !!record.previousParentConvId && !uncertain.has(notificationId);
  const asked = questionNumber !== undefined && questionNumber > (record.questionNumber ?? 0);
  if (!checkedMove && !asked) return;
  if (checkedMove) delete record.previousParentConvId;
  if (asked) markAsked(record, questionNumber);
  save();
}

/**
 * Mark a child's running records for this parent as asked: the parent's
 * message joined the turn. A record whose own task was admitted at
 * `messageStartedAt` is that message, not a question about it.
 */
export function markSubagentNotificationsAsked(childConvId: string, parentConvId: string, messageStartedAt?: number): SubagentQuestion | undefined {
  ensureLoaded();
  let changed = false;
  let question: SubagentQuestion | undefined;
  for (const record of notifications.values()) {
    if (record.childConvId !== childConvId || record.parentConvId !== parentConvId || record.state !== "running") continue;
    // A legacy record asked once is asked; under contract 2 each question resets the report.
    if (record.asked && record.contract !== 2) continue;
    // Only the original task can look like an unasked message from the
    // parent. A follow-up started by another input in the same queue drain
    // can share this timestamp, but the parent's question is a separate ask.
    if (isTaskPrompt(record, messageStartedAt)) continue;
    // Contract 2: the question needs an answer, even if the turn reported before it came.
    const number = (record.questionNumber ?? 0) + 1;
    markAsked(record, number);
    if (record.contract === 2) question = { id: record.id, number };
    changed = true;
  }
  if (changed) save();
  return question;
}

/** Record which ready notices are known not to be in flight. This file must
 * reach disk before their old queue rows can disappear. The saved parent
 * policy, never the intent alone, tells recovery whether the move committed. */
export async function prepareNoticeTransfer(entries: readonly { subagentNotificationId?: string }[], to: string): Promise<() => void> {
  const records = entries.map(entry => {
    const record = entry.subagentNotificationId && notifications.get(entry.subagentNotificationId);
    if (!record || record.state !== "ready" || record.transferTo) throw new Error("A queued notice changed. Retry the move.");
    return record;
  });
  const clear = () => {
    for (const { id } of records) {
      const current = notifications.get(id);
      if (current?.transferTo === to) delete current.transferTo;
    }
    save();
  };
  for (const record of records) {
    // The move preflight already verified the unedited prompt.
    delete record.editedQueueId;
    record.transferTo = to;
  }
  try {
    save();
    await diskSettled(pendingSubagentNotificationsPath());
  } catch {
    clear();
    throw new Error("Cannot reparent until the queued notices can be saved. Retry after storage recovers.");
  }
  return clear;
}

/**
 * Point a child's unsent records at a new parent (reparenting). Ready ones in
 * `skipIds` (already being delivered) stay with the old parent. Returns the
 * moved records.
 */
export function retargetSubagentNotifications(
  childConvId: string,
  fromParentId: string,
  toParentId: string,
  subagentMaxDepth: number | null,
  skipIds: ReadonlySet<string> = new Set(),
): PendingSubagentNotification[] {
  ensureLoaded();
  const moved: PendingSubagentNotification[] = [];
  for (const record of [...notifications.values()]) {
    if (record.childConvId !== childConvId || record.parentConvId !== fromParentId || skipIds.has(record.id) || pullingBack.has(record.id)) continue;
    // A provider can receive a queued prompt before its receipt reaches the
    // transcript. Like a direct send in skipIds, leave delivery on that parent.
    if (record.state === "ready" && convStore.isSubagentNotificationInFlight(fromParentId, record.id)) continue;
    const next = { ...record, parentConvId: toParentId, subagentMaxDepth, updatedAt: Date.now() };
    notifications.set(record.id, next);
    moved.push({ ...next });
  }
  if (moved.length > 0) save();
  return moved;
}

/**
 * Drop a child's unsent records: its parent stopped it and needs no notice.
 * Held ones go too unless `keepHeld` (a daemon stop leaves them for later).
 */
export function cancelRunningSubagentNotifications(childConvId: string, options: { keepHeld?: boolean } = {}): PendingSubagentNotification[] {
  ensureLoaded();
  const running = [...notifications.values()].filter((record) =>
    record.childConvId === childConvId && (record.state === "running" || (record.state === "held" && !options.keepHeld))
  );
  for (const record of running) notifications.delete(record.id);
  if (running.length > 0) save();
  return running.map((record) => ({ ...record }));
}

export function acknowledgeSubagentNotification(notificationId: string): boolean {
  ensureLoaded();
  if (!notifications.delete(notificationId)) return false;
  save();
  return true;
}

/** A strict pullback keeps the queue row until both writes succeed. Keep the
 * retry record available for rollback too. A concurrent parent abort can
 * still cancel it, and an undo cannot deliver it before the write settles. */
async function pullBackNotice(id: string): Promise<void> {
  pullingBack.add(id);
  try {
    save();
    await diskSettled(pendingSubagentNotificationsPath());
    notifications.delete(id);
  } finally {
    pullingBack.delete(id);
    if (notifications.has(id)) save();
  }
}

export function pullingBackSubagentNotification(id: string): boolean {
  return pullingBack.has(id);
}

/** Only an explicit withdrawal cancels the notice. Delete/undo can still restore a lost queue entry. */
export function withdrawQueuedSubagentNotification(queueId: string, entry?: QueuedMessage): Promise<void> | undefined {
  const notificationId = entry?.subagentNotificationId;
  if (entry?.automation?.kind === "exo_send" && entry.id === queueId) {
    ensureLoaded();
    // A pullback can precede startup's async transcript checks. The actual
    // queue entry proves this precise answer, including after a reparent.
    const targets = [...notifications.values()].filter(record => record.childConvId === entry.automation?.sourceId
      && record.pendingReports?.some(report => report.queueId === queueId && report.parentConvId === entry.convId));
    if (targets.length) {
      for (const record of markReported(targets, queueId)) if (record.state === "held") heldReceiptListener?.(record);
    }
  }
  if (notificationId && convStore.getQueuedMessageById(queueId, { includeTrash: true })?.subagentNotificationId === notificationId) {
    ensureLoaded();
    if (notifications.has(notificationId)) return pullBackNotice(notificationId);
  }
  if (notificationId && acknowledgeSubagentNotification(notificationId)) withdrawing.add(queueId);
  if (!withdrawing.has(queueId)) return;
  return pendingSubagentNotificationsStored().then(() => { withdrawing.delete(queueId); });
}

/** Explicit daemon stop cancels all autonomous post-start delivery/recovery. */
export function clearPendingSubagentNotifications(): number {
  ensureLoaded();
  const count = notifications.size;
  if (count === 0) return 0;
  notifications.clear();
  save();
  return count;
}

export function removePendingSubagentNotificationsForConversation(convId: string): number {
  ensureLoaded();
  const ids = [...notifications.values()]
    .filter((record) => record.childConvId === convId || record.parentConvId === convId)
    .map((record) => record.id);
  for (const id of ids) notifications.delete(id);
  if (ids.length > 0) save();
  return ids.length;
}

/** True once the original detached task is durably present in child history. */
export function hasSubagentTaskStarted(record: PendingSubagentNotification): boolean {
  return convStore.hasUserTask(record.childConvId, record.childStartedAt, record.task);
}

/**
 * Recover the narrow crash window where the child response reached its durable
 * transcript but the Promise callback/sidecar transition did not run. Partial
 * restart-aborted responses have a later ✗ system marker and are not accepted.
 */
export function completedSubagentOutcomeFromHistory(
  record: PendingSubagentNotification,
): SubagentNotificationOutcome | null {
  return hasSubagentTaskStarted(record) ? outcomeOf(convStore.completedTaskText(record.childConvId, record.childStartedAt, record.id)) : null;
}

function outcomeOf(text: string[] | null): SubagentNotificationOutcome | null {
  if (!text) return null;
  // History keeps only the turn's text, not where its tool calls fell: report the last of it.
  const last = text.findLast(part => part.trim());
  const blocks: Block[] = last ? [{ type: "text", text: last }] : [];
  return { ok: true, blocks };
}

/** How far each running subagent's task had come when the daemon stopped, by notification ID. */
type TaskProgress = {
  started: boolean;
  outcome: SubagentNotificationOutcome | null;
  /** A completed answer can outlive its report record while the journal still names its turn. */
  completed?: { childConvId: string; newerPrompt: boolean; turnId?: string };
  questionNumber?: number;
  unreadable?: never;
} | {
  unreadable: { childConvId: string; startedAt: number };
  started?: never;
  outcome?: never;
  completed?: never;
  questionNumber?: never;
};
export type SubagentProgress = ReadonlyMap<string, TaskProgress>;

/** A matching queued notice proves that a formerly running or held turn
 * has already reported. Its queue also records the recipient after a move. */
function restoreNoticeRecipients(): void {
  if (!uncertain.size) return;
  let changed = false;
  const queued = new Set<string>();
  for (const entry of convStore.listInternalQueuedMessages({ includeTrash: true })) {
    const id = entry.subagentNotificationId;
    if (!id || !uncertain.has(id)) continue;
    queued.add(id);
    const record = notifications.get(id);
    if (!record || (record.state === "ready" && entry.convId === record.parentConvId)) continue;
    notifications.set(id, {
      ...record, state: "ready", parentConvId: entry.convId, updatedAt: Date.now(),
      ...(record.text === undefined ? { text: entry.text, textFromQueue: true } : {}),
    });
    changed = true;
  }
  // The policy commits before the notice file. A queued copy or a
  // delivery already in progress owns its destination. Unsent work follows
  // the saved assignment, but a receipt at either parent still retires it.
  for (const [id, record] of notifications) {
    if (!uncertain.has(id)) continue;
    const intent = record.transferTo;
    if (intent) {
      delete record.editedQueueId;
      delete record.transferTo;
      changed = true;
    }
    if (queued.has(id) || (record.state === "ready" ? !intent : !record.followsParent)) continue;
    const child = convStore.getPolicyMetadata(record.childConvId);
    const policy = child?.subagentPolicy;
    if (intent && (!policy?.reparented || policy.parentConversationId !== intent)) {
      // An interrupted rollback keeps the original recipient. Still check
      // both transcripts if the database was behind the file.
      if (intent !== record.parentConvId) record.previousParentConvId = intent;
      continue;
    }
    if (!child || !policy?.reparented || !policy.parentConversationId || policy.parentConversationId === record.parentConvId) continue;
    notifications.set(id, {
      ...record, previousParentConvId: record.parentConvId, parentConvId: policy.parentConversationId,
      subagentMaxDepth: child.subagentMaxDepth, updatedAt: Date.now(),
    });
    changed = true;
  }
  if (changed) save();
}

/** Only a restored, unfinished task with a potentially silent outcome needs
 * this extra read. A new report would first have saved the new number. */
function* questionProbes(record: PendingSubagentNotification) {
  if (!reopensDebt(record)) return;
  const number = (record.questionNumber ?? 0) + 1;
  // The running snapshot predates recipient recovery. The question can
  // have reached the child on either side of the saved parent change.
  const moved = record.followsParent && notifications.get(record.id);
  const other = moved && moved.state === "running" && (moved.previousParentConvId === record.parentConvId
    ? moved.parentConvId : record.previousParentConvId);
  for (const source of other ? [record.parentConvId, other] : [record.parentConvId]) {
    const fields = {
      "subagentPromptQuestion.id": record.id, "subagentPromptQuestion.number": number,
      "automation.kind": "exo_send", "automation.sourceId": source,
    };
    yield { number, args: [record.childConvId, fields, { since: record.childStartedAt }] as const };
  }
}

function taskProgress(childConvId: string, started: boolean, reply: TaskReply | null, restored: boolean, question?: number): TaskProgress {
  return {
    started, outcome: outcomeOf(reply?.text ?? null),
    ...(reply && restored ? { completed: { childConvId, newerPrompt: reply.newerPrompt, turnId: reply.turnId } } : {}),
    ...(restored ? { questionNumber: reply?.questionNumber ?? question } : {}),
  };
}

/** Only when startup could not verify this task in its worker. */
export function taskProgressFromHistory(
  record: PendingSubagentNotification, started?: boolean, restored = true,
): TaskProgress {
  const { childConvId, childStartedAt, task, id } = record;
  try {
    started ??= convStore.hasUserTask(childConvId, childStartedAt, task);
    const reply = started ? convStore.completedTaskReply(childConvId, childStartedAt, id) : null;
    if (restored && started && !reply) {
      for (const probe of questionProbes(record)) {
        if (hasMessageMetadata(...probe.args)) return taskProgress(childConvId, started, reply, restored, probe.number);
      }
    }
    return taskProgress(childConvId, started, reply, restored);
  } catch (error) {
    log("error", `subagent notifications: cannot read progress for ${childConvId}: ${error}`);
    return { unreadable: { childConvId, startedAt: childStartedAt } };
  }
}

/** Check running tasks and delivery receipts in the loader's workers. */
export async function readSubagentProgress(): Promise<SubagentProgress> {
  // Keep the old running records through the journal check, including any
  // whose queued or delivered reports retire them during this read.
  const records = listPendingSubagentNotifications({ state: "running" });
  const restored = new Set(records.filter(record => uncertain.has(record.id)).map(record => record.id));
  const remaining = records.values();
  restoreNoticeRecipients();
  const progress = new Map<string, TaskProgress>();
  // A failed receipt read leaves that notice uncertain. Delivery will retry
  // it. Handle the failure now, while the other workers check running tasks.
  const ready = resolveUncertainNotifications().catch(error => {
    log("error", `subagent notifications: could not check delivery: ${error instanceof Error ? error.message : error}`);
  });
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const record of remaining) {
      const { id, childConvId, childStartedAt, task } = record;
      let started: boolean | undefined;
      try {
        started = await convStore.askOffThread("hasUserTask", childConvId, childStartedAt, task);
        const reply = started ? await convStore.askOffThread("completedTaskReply", childConvId, childStartedAt, id) : null;
        let question: number | undefined;
        if (restored.has(id) && started && !reply) {
          for (const probe of questionProbes(record)) {
            if (await convStore.askOffThread("hasMessageMetadata", ...probe.args)) {
              question = probe.number;
              break;
            }
          }
        }
        progress.set(id, taskProgress(childConvId, started, reply, restored.has(id), question));
      } catch (error) {
        // Retry only this task while we still know its ID. A queued or paid
        // notice may already be absent by the time the journal is consumed.
        log("warn", `subagent notifications: retrying progress read for ${childConvId}: ${error}`);
        progress.set(id, taskProgressFromHistory(record, started, restored.has(id)));
      }
    }
  })).finally(() => ready); // Even the synchronous fallback must see which notices were already received.
  return progress;
}

/** Not to be delivered before resolveUncertainNotifications has read its parent's transcript. */
export function mayHaveBeenDelivered(notificationId: string): boolean {
  return uncertain.has(notificationId);
}

export function notificationDeliveryFailed(notificationId: string): void {
  if (notifications.has(notificationId) || convStore.noticeInTrash(notificationId)) uncertain.set(notificationId, Symbol());
}

async function explicitReportAccepted(record: PendingSubagentNotification, reports: PendingReport[]): Promise<boolean> {
  for (const { queueId, parentConvId } of reports) {
    const entry = convStore.getQueuedMessageById(queueId);
    if (entry?.convId === parentConvId && entry.automation?.kind === "exo_send"
      && entry.automation.sourceId === record.childConvId) return true;
  }
  for (const { queueId, parentConvId, since } of reports) {
    if (await convStore.askOffThread("hasMessageMetadata", parentConvId, {
      queueEntryId: queueId, "automation.kind": "exo_send", "automation.sourceId": record.childConvId,
    }, { since })) return true;
  }
  return false;
}

/** Read whether the uncertain ones are in their parents' transcripts: those are forgotten, the others can be delivered. */
export async function resolveUncertainNotifications(ids: Iterable<string> = uncertain.keys()): Promise<void> {
  ensureLoaded();
  const results = await Promise.allSettled([...ids].map(async id => {
    const attempt = uncertain.get(id);
    const record = notifications.get(id);
    if (!record) {
      const queued = convStore.noticeInTrash(id);
      if (queued && convStore.hasConversation(queued.convId)) {
        const delivered = await convStore.queueEntryDelivered(queued.convId, queued.id, queued.createdAt);
        if (uncertain.get(id) !== attempt) return;
        if (convStore.hasConversation(queued.convId)) convStore.restoreNoticeFromTrash(queued.convId, id, delivered);
      }
      uncertain.delete(id);
      return;
    }
    if (record.editedQueueId && !convStore.queuedMessageEdit(record.editedQueueId)) {
      const row = convStore.getQueuedMessageById(record.editedQueueId, { includeTrash: true });
      const exact = row?.subagentNotificationId === id && row.convId === record.parentConvId;
      if (!exact && !record.transferTo && !convStore.listInternalQueuedMessages({ includeTrash: true }).some(entry => entry.subagentNotificationId === id)) {
        // Explicit removal, delivery or permanent discard got to disk first.
        acknowledgeSubagentNotification(id);
        uncertain.delete(id);
        return;
      }
      // A correction back to the original may have committed before the
      // file caught up. A replacement row owns its own receipt, too.
      if (!exact || !isEditedQueuedNotice(row)) {
        delete record.editedQueueId;
        save();
      }
    }
    const reports = record.pendingReports?.filter(report => restoredReports.has(report));
    const received = (parent: string) => convStore.askOffThread("hasMessageMetadata", parent, { subagentNotificationId: id }, { since: record.childStartedAt });
    // A reparent and the new parent's receipt may both precede the file.
    // A send already in flight can still have reached the former parent.
    const policy = record.trackAsSubagent ? convStore.getPolicyMetadata(record.childConvId)?.subagentPolicy : null;
    const movedTo = policy?.reparented && policy.parentConversationId;
    const delivered = (record.previousParentConvId && await received(record.previousParentConvId))
      || await received(record.parentConvId)
      || (movedTo && movedTo !== record.parentConvId && await received(movedTo));
    const answered = !delivered && reports?.length && await explicitReportAccepted(record, reports);
    if (uncertain.get(id) !== attempt) return;
    const current = notifications.get(id);
    const checking = reports && current?.pendingReports?.some(report => reports.includes(report));
    const retired = delivered || !!(checking && answered && current?.state !== "running");
    if (current?.state === "ready" && (retired || convStore.hasConversation(current.parentConvId))) {
      convStore.restoreNoticeFromTrash(current.parentConvId, id, retired);
    }
    if (retired) {
      if (acknowledgeSubagentNotification(id) && current?.state === "held") heldReceiptListener?.(current);
    } else if (current) {
      let changed = false;
      if (checking) {
        // An explicit report pays only the matching question. Its turn can
        // still need replay, and a subsequent failure must still be reported.
        if (answered) current.reported = true;
        for (const report of reports) clearReport(current, report.queueId);
        changed = true;
      }
      const pendingQuestion = current.state === "running" && current.followsParent && reopensDebt(current);
      if (!pendingQuestion && record.previousParentConvId && current.previousParentConvId === record.previousParentConvId) {
        // Preserve the running question's identity for a report saving now.
        delete current.previousParentConvId;
        changed = true;
      }
      if (changed) save();
    }
    if (checking && answered) for (const report of reports) protectReportReceipt(report.queueId);
    uncertain.delete(id);
  }));
  // One failed read cannot let recovery run ahead of another parent's receipt.
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}

export function registerSubagentNotificationRuntime(server: object, runtime: SubagentNotificationRuntime): void {
  runtimeByServer.set(server, runtime);
}

export function getSubagentNotificationRuntime(server: object): SubagentNotificationRuntime | undefined {
  return runtimeByServer.get(server);
}

/** Test-only state reset. */
export function resetPendingSubagentNotificationsForTest(): void {
  notifications.clear();
  uncertain.clear();
  withdrawing.clear();
  pullingBack.clear();
  loaded = true;
  removeFileSoon(pendingSubagentNotificationsPath());
  flushDiskSync();
}
