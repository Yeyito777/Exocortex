import { isEphemeralConversation } from "./app-registry";
import { isFastMode, isQueuedObligation, type FastMode } from "@exocortex/shared/messages";
/**
 * Durable daemon-owned message queue.
 *
 * Both stream-relative messages (steer/next-turn/message-end) and `/queue` idle-wait
 * messages live here. Every mutation is saved at once, but only an added entry
 * is waited for: whoever adds one is told that it is queued, and clients see
 * it, once it is stored, so nothing accepted is ever lost. An entry whose
 * removal a crash undoes is recognized by its delivered message.
 */

import { randomUUID } from "node:crypto";
import { log } from "./log";
import type { ImageAttachment } from "./messages";
import type { QueuedInputOffers } from "./providers/types";
import { queueContentHash } from "@exocortex/shared/history-delta";
import type { QueueTiming, ReviewedQueueEntry, QueuedMessageInfo, QueueWaitTarget, UserMessageAutomation, UnwindConversationCommand } from "./protocol";
import * as persistence from "./persistence";

export interface QueuedMessage extends QueuedMessageInfo {
  /** Delegation budget installed if this queue entry starts a later turn. */
  subagentMaxDepth?: number | null;
  /** Durable completion notification represented by this queue item. */
  subagentNotificationId?: string;
  /** A rejected owner edit awaits correction or withdrawal. */
  rejectedNotice?: true;
}

export interface GlobalIdleQueueOptions {
  id?: string;
  command?: QueuedMessageInfo["command"];
  automation?: UserMessageAutomation;
  replyTo?: string;
  target?: "conversation" | "new-conversation";
  provider?: QueuedMessageInfo["provider"];
  model?: QueuedMessageInfo["model"];
  effort?: QueuedMessageInfo["effort"];
  fastMode?: FastMode;
  folderId?: string | null;
  waitTarget?: QueueWaitTarget;
  createdAt?: number;
}

type QueueChangedListener = (messages: QueuedMessageInfo[]) => void;

let messages: QueuedMessage[] = [];
let changedListener: QueueChangedListener | null = null;
const observers = new Set<() => void>();
/** Ephemeral delivery gates used by destructive operations such as unwind. */
const deliverySuspended = new Set<string>();
// An edited child report is still owed on undo. Keep the actual row in the
// durable queue, but out of every visible or dispatchable view while deleted.
// Its recipient's trash record reconstructs this gate after a restart.
const inTrash = new WeakSet<QueuedMessage>();
/** Entries added whose save is under way. A turn may take one already: what it does is stored behind them. */
const arriving = new Map<string, Promise<void>>();
/** Keep edits out of delivery until their replacement is actually stored. */
type QueueEdit = { before: QueuedMessage; stored?: Promise<void>; preparing?: true } & (
  | { after: QueuedMessage; swap?: true }
  | { after: null; swap?: false; transferring?: "preparing" | "removing" }
);
const editing = new Map<string, QueueEdit>();
/** A provider took the entry, or the daemon is writing or verifying its prompt. */
const taken = new Map<string, Promise<void>>();
/** A failed startup must not release an unverified prompt to a waiting edit. */
const unverified = new Set<string>();
/** Outstanding provider sends, before the provider tells us what it took. */
const offersByConversation = new Map<string, QueuedInputOffers>();
// A retry of an enqueue cannot undo a successful pullback or unwind, just
// as it cannot deliver a stored prompt again. Keep only the stable client ID.
const settledIds = new Set<string>();
const startedAt = Date.now();
/** Used for daemon-owned wakes only. Client clocks cannot exclude a previous delivery. */
const CLOCK_MARGIN_MS = 10 * 60_000, AHEAD_MS = 60_000;
let persistenceFailureForTest: Error | null = null;

function publicEntry(entry: QueuedMessage): QueuedMessageInfo {
  const {
    subagentMaxDepth: _subagentMaxDepth,
    subagentNotificationId: _subagentNotificationId,
    rejectedNotice: _rejectedNotice,
    ...info
  } = cloneEntry(entry);
  return info;
}

function cloneEntry(entry: QueuedMessage): QueuedMessage {
  return {
    ...entry,
    ...(entry.automation ? { automation: { ...entry.automation } } : {}),
    ...(entry.command ? { command: { ...entry.command } } : {}),
    ...(entry.images ? { images: entry.images.map(image => ({ ...image })) } : {}),
  };
}

/** Ephemeral app conversations' queued messages live only in memory. */
function durableMessages(entries: QueuedMessage[]): QueuedMessage[] {
  return entries.some(entry => isEphemeralConversation(entry.convId)) ? entries.filter(entry => !isEphemeralConversation(entry.convId)) : entries;
}

/**
 * Apply a mutation, save the queue file and tell listeners. `memoryOnly`: it
 * changes only an ephemeral conversation's entries, which are not in the file
 * (one a restart handed over exists before the file is loaded).
 */
function mutateAndCommit<T>(mutation: () => T, memoryOnly = false): T {
  // Mutations replace or reorder entries, never edit them in place. Preserve
  // their identity on rollback so an unrelated pending edit still owns its row.
  const previous = messages.slice();
  let result: T;
  try {
    result = mutation();
    if (!memoryOnly) {
      void saveQueue();
    }
  } catch (error) {
    messages = previous;
    throw error;
  }
  changed();
  return result;
}

// Queue saves replace the whole snapshot. A repeated cancellation (already
// absent in memory) must wait for the first one's write as well. Null means
// the latest snapshot was refused and needs a fresh write before an ack.
let pendingSnapshot: Promise<void> | null | undefined;

function saveQueue(): Promise<void> | undefined {
  if (persistenceFailureForTest) throw persistenceFailureForTest;
  // Other entries can change during a save. Every later snapshot must also
  // carry the proposed edit until its own write succeeds or is withdrawn.
  const snapshot = editing.size ? messages.slice() : messages;
  if (editing.size) for (const edit of new Set(editing.values())) applyEdit(snapshot, edit);
  const saving = pendingSnapshot = persistence.saveQueuedMessages(durableMessages(snapshot));
  if (saving) void saving.then(
    () => { if (pendingSnapshot === saving) pendingSnapshot = undefined; },
    () => { if (pendingSnapshot === saving) pendingSnapshot = null; },
  );
  return saving;
}

/** Capture the current save without waiting on unrelated future changes. */
export function queuedChangesStored(): Promise<void> | undefined {
  return pendingSnapshot === null ? saveQueue() : pendingSnapshot;
}

function changed(): void {
  changedListener?.(listQueuedMessages());
  notifyObservers();
}

/**
 * The one way into the queue. Resolves once the entry is stored; rejects, with
 * the entry taken out again, when it cannot be. An ID already queued is left as
 * it is.
 */
async function add(entry: QueuedMessage): Promise<QueuedMessage> {
  const { id, convId } = entry;
  const existing = messages.find(candidate => candidate.id === id);
  if (existing) {
    await arriving.get(id);
    return cloneEntry(existing);
  }
  messages.push(entry);
  const queued = cloneEntry(entry);
  if (!isEphemeralConversation(convId)) {
    let saving: Promise<void> | undefined;
    try { saving = saveQueue(); }
    catch (error) {
      messages = messages.filter(candidate => candidate.id !== id);
      throw error;
    }
    if (saving) {
      const arrival = saving.catch(error => withdraw(id, convId, error)).finally(() => { arriving.delete(id); });
      arriving.set(id, arrival);
      notifyObservers(); // turns, which see it already
      await arrival;
    }
  }
  changed();
  return queued;
}

async function withdraw(id: string, convId: string, error: unknown): Promise<void> {
  // A turn that has taken it stores it as a prompt, or leaves it here.
  await persistence.saved(convId).catch(() => {});
  const receipt = taken.get(id);
  if (receipt) await receipt;
  if (!messages.some(entry => entry.id === id)) return;
  mutateAndCommit(() => { messages = messages.filter(entry => entry.id !== id); });
  throw error;
}

// A handoff or idle dispatch has selected this entry for preflight. It can
// still be edited or withdrawn, but moving it would not change who starts.
const admitting = new Set<string>();
export function holdQueuedPosition(id: string): Disposable | null {
  if (admitting.has(id)) return null;
  admitting.add(id);
  return { [Symbol.dispose]() { admitting.delete(id); } };
}

/** Reserve just these entries until the daemon knows whether their prompts are stored. */
export function holdQueuedInputs(inputs: readonly { id: string }[]): Disposable {
  const settled = Promise.withResolvers<void>();
  // A repeated receipt for the same entry must not release the first one's gate.
  for (const { id } of inputs) if (!taken.has(id)) taken.set(id, settled.promise);
  return {
    [Symbol.dispose]() {
      for (const { id } of inputs) if (taken.get(id) === settled.promise) taken.delete(id);
      settled.resolve();
    },
  };
}

/** A provider receipt closes the edit window before preparation, an ordinary drain only at the save. */
export async function storeTakenMessages<T>(inputs: readonly { id: string }[] | undefined, store: () => Promise<T>): Promise<T> {
  if (!inputs?.length) return store();
  using receipt = holdQueuedInputs(inputs);
  return await store();
}

export function storingTakenMessage(id: string): Promise<void> | undefined { return taken.get(id); }

export function isSubagentNotificationInFlight(convId: string, notificationId: string): boolean {
  const offers = offersByConversation.get(convId);
  return (taken.size > 0 || !!offers || editing.size > 0) && messages.some(entry => {
    if (entry.convId !== convId || entry.subagentNotificationId !== notificationId) return false;
    const edit = editing.get(entry.id);
    return taken.has(entry.id) || !!offers?.has(entry.id) || (edit?.after === null && !edit.transferring);
  });
}

/** Moving a notice rebuilds the original prompt, losing edits meant for this chat. */
export function hasEditedSubagentNotice(convId: string, notificationId: string, text: string | undefined): boolean {
  const changed = (entry: QueuedMessage) => entry.text !== text || entry.timing !== "next-turn" || !!entry.images?.length;
  return messages.some(entry => {
    if (entry.convId !== convId || entry.subagentNotificationId !== notificationId) return false;
    const edit = editing.get(entry.id);
    return changed(entry) || (!!edit?.after && !edit.swap && changed(edit.after));
  });
}

/** A notice awaiting correction or undo cannot wake the recipient. */
export function noticeCannotWake(notificationId: string): boolean {
  return messages.some(entry => entry.subagentNotificationId === notificationId && (entry.rejectedNotice || inTrash.has(entry)));
}

/** A correction can finish after the failure but before the pump handles it. */
export function watchRejectedNotice(id: string): () => boolean {
  const rejected = messages.find(entry => entry.id === id);
  return () => !!rejected && !messages.includes(rejected);
}

/** Keep the edited row as the only copy eligible for correction. Losing
 * the save must not release it to a running provider or another pump. */
export async function holdRejectedNotice(id: string): Promise<void> {
  const index = messages.findIndex(entry => entry.id === id);
  const entry = messages[index];
  if (!entry?.subagentNotificationId || inTrash.has(entry) || editing.has(id) || entry.rejectedNotice) return;
  messages[index] = { ...entry, rejectedNotice: true };
  let saving: Promise<void> | undefined;
  try {
    if (!isEphemeralConversation(entry.convId)) saving = saveQueue();
  } catch (error) {
    pendingSnapshot = null;
    throw error;
  } finally {
    changed();
  }
  await saving;
}

/** The writer's receipt for an edit whose delivery is still gated. */
export function queuedMessageEdit(id: string): Promise<void> | undefined { return editing.get(id)?.stored; }

/** Check a queue head without attaching another waiter on every scheduler pass. */
export function isQueuedMessageChanging(id: string): boolean { return arriving.has(id) || editing.has(id); }

/** A new draft owns its conversation ID from insertion until the conversation
 * exists, even during the initial write or after a restart before recovery. */
export function hasQueuedDraftConversation(convId: string): boolean {
  return messages.some(entry => entry.convId === convId && entry.target === "new-conversation");
}

/** For an entry being added or edited: resolves once it is stored or refused. */
export function queuedMessageSettled(id: string): Promise<void> | undefined {
  return (arriving.get(id) ?? queuedMessageEdit(id))?.catch(() => {});
}

function notifyObservers(): void {
  for (const observer of [...observers]) observer();
}

/** Install the daemon-server broadcaster/scheduler hook. */
export function setQueuedMessagesChangedListener(listener: QueueChangedListener | null): void {
  changedListener = listener;
}

/** Call `observer` after every change to what getQueuedMessages returns. Returns a function that stops it. */
export function observeQueuedMessages(observer: () => void, convId?: string, offers?: QueuedInputOffers): () => void {
  observers.add(observer);
  if (convId && offers) offersByConversation.set(convId, offers);
  return () => {
    observers.delete(observer);
    if (convId && offers && offersByConversation.get(convId) === offers) offersByConversation.delete(convId);
  };
}

/** Refuse stale edits, including a late cancellation after Stop or another turn. */
export function tryChangeQueuedInput(id: string, change: () => boolean): boolean | Promise<boolean> {
  // A prompt can start writing as the command resumes from its entry lookup.
  const prior = queuedMessageEdit(id) ?? taken.get(id);
  if (prior) return prior.catch(() => {}).then(() => tryChangeQueuedInput(id, change));
  const entry = messages.find(candidate => candidate.id === id);
  if (!entry || inTrash.has(entry) || unverified.has(id)) return false;
  const offers = offersByConversation.get(entry.convId);
  if (!offers?.has(id)) return change();
  return offers.withdraw?.(id, () =>
    offersByConversation.get(entry.convId) === offers && messages.includes(entry) && !inTrash.has(entry) && !taken.has(id) && change()
  ) ?? false;
}

/**
 * Load queue state after conversations have loaded, dropping already-accepted
 * crash-window entries. Ephemeral conversations' entries were never in the
 * file: the ones a graceful restart handed over (adoptQueuedMessages) stay.
 */
export function loadQueuedMessagesFromDisk(deliveredQueueIds: ReadonlySet<string> = new Set()): number {
  deliverySuspended.clear();
  unverified.clear();
  const loaded = persistence.loadQueuedMessages();
  const unwindTombstones = persistence.loadUnwindQueueTombstones();
  for (const id of unwindTombstones) settledIds.add(id);
  const seen = new Set<string>();
  const kept = loaded.filter((entry) => {
    if (seen.has(entry.id) || deliveredQueueIds.has(entry.id) || unwindTombstones.has(entry.id)) return false;
    if (entry.subagentNotificationId && persistence.hasDeletedConversation(entry.convId)) inTrash.add(entry);
    seen.add(entry.id);
    return true;
  });
  if (kept.length !== loaded.length || unwindTombstones.size > 0) {
    void persistence.saveQueuedMessages(durableMessages(kept));
    persistence.acknowledgeRecoveredUnwindQueueCleanup();
  }
  messages = [...kept, ...messages.filter(entry => isEphemeralConversation(entry.convId) && !seen.has(entry.id))];
  changed();
  return messages.length;
}

/** Committed public queue, in FIFO order. Older chat opens include only that stream's entries. */
export function listQueuedMessages(streamConvId?: string): QueuedMessageInfo[] {
  if (streamConvId !== undefined && deliverySuspended.has(streamConvId)) return [];
  return messages.filter(entry => (streamConvId === undefined || (entry.convId === streamConvId && entry.source === "daemon"))
    && !inTrash.has(entry) && !arriving.has(entry.id)).map(publicEntry);
}

/** Internal snapshot including delegation/notification metadata. */
export function listInternalQueuedMessages({ forDispatch = false, includeTrash = false } = {}): QueuedMessage[] {
  const result: QueuedMessage[] = [];
  for (const entry of messages) {
    if ((forDispatch && entry.rejectedNotice) || (!includeTrash && inTrash.has(entry))) continue;
    result.push(cloneEntry(entry));
  }
  return result;
}

/** A rewind supersedes follow-ups, including those hidden during the interrupt.
 * Check the live queue rather than the last public snapshot. A pending write
 * can still change what deleting an apparently unchanged row would discard. */
export function canDiscardReviewedQueue(convId: string, expected: NonNullable<UnwindConversationCommand["expectedQueue"]>): boolean {
  const seen = new Map(expected.map(item => [item.id, item]));
  for (const entry of messages) {
    if (entry.convId !== convId || isQueuedObligation(entry.automation)) continue;
    const id = entry.id, item = seen.get(id);
    if (!item || item.timing !== entry.timing || arriving.has(id) || editing.has(id) || taken.has(id) || unverified.has(id)
        || item.content !== queueContentHash(entry)) return false;
  }
  return true;
}

/** Pending work includes stream-relative entries temporarily hidden by an unwind. */
export function countQueuedMessages(convId: string, { forDispatch = false } = {}): number {
  let count = 0;
  for (const entry of messages) {
    if (entry.convId === convId && entry.source === "daemon" && !inTrash.has(entry) && !(forDispatch && entry.rejectedNotice)) count++;
  }
  return count;
}

/**
 * Stream-relative entries in FIFO order. An entry being edited still counts
 * for status, deduplication and handoff, but cannot join a running turn yet.
 */
export function getQueuedMessages(convId: string, { forDelivery = false, forDispatch = false } = {}): QueuedMessage[] {
  if (deliverySuspended.has(convId)) return [];
  const result: QueuedMessage[] = [];
  let moving = false, waitingForEdit = false;
  for (const entry of messages) {
    if (entry.convId !== convId || entry.source !== "daemon" || inTrash.has(entry)) continue;
    if (forDelivery) {
      const edit = editing.get(entry.id);
      if (edit?.swap) moving = true;
      else if (edit) {
        // A refused pullback or a retimed edit can leave this prompt
        // first at the next tool boundary. Explicit steers still interrupt.
        if ((edit.after || !edit.transferring) && !waitsForTurnEnd(entry)) waitingForEdit = true;
        continue;
      }
      // Keep offers already on the wire visible to avoid withdrawing them.
      if ((moving || (waitingForEdit && entry.timing === "next-turn"))
          && !offersByConversation.get(convId)?.has(entry.id)) continue;
    }
    if (entry.rejectedNotice && (forDelivery || forDispatch)) continue;
    const copy = cloneEntry(entry);
    if (copy.rejectedNotice) delete copy.rejectedNotice; // Conversation snapshots go to clients.
    result.push(copy);
  }
  return result;
}

/** A suspended sleep is part of the current response. Its handoff and
 * the idle pump may skip a prompt only if it still waits after an edit. */
export function waitsForTurnEnd(entry: Pick<QueuedMessage, "id" | "timing">): boolean {
  if (entry.timing !== "message-end") return false;
  const edit = editing.get(entry.id);
  return !edit?.after || edit.swap === true || edit.after.timing === "message-end";
}

/** Any pending input for this turn can be taken at its next tool boundary. */
export function hasQueuedNextTurn(convId: string): boolean {
  return getQueuedMessages(convId, { forDelivery: true }).some(entry => !waitsForTurnEnd(entry));
}

export function hasQueuedUserSteer(convId: string): boolean {
  return getQueuedMessages(convId, { forDelivery: true }).some(entry => entry.timing === "steer" && !entry.automation);
}

export function suspendQueuedMessageDelivery(convId: string): void {
  deliverySuspended.add(convId);
  notifyObservers();
}

export function resumeQueuedMessageDelivery(convId: string): void {
  deliverySuspended.delete(convId);
  notifyObservers();
}

export function isQueuedMessageDeliverySuspended(convId: string): boolean {
  return deliverySuspended.has(convId);
}

export function getQueuedMessageById(id: string, { includeTrash = false } = {}): QueuedMessage | undefined {
  const entry = messages.find(candidate => candidate.id === id);
  return entry && (includeTrash || !inTrash.has(entry)) ? cloneEntry(entry) : undefined;
}

/**
 * An ephemeral conversation's entries, which a graceful restart handed over
 * in place of the queue file. Returns how many were new. The file does not
 * change (and is not loaded yet when a restart's handover is taken over).
 */
export function adoptQueuedMessages(entries: readonly QueuedMessage[]): number {
  const known = new Set(messages.map(entry => entry.id));
  const adopted = entries.filter(entry => isEphemeralConversation(entry.convId) && !known.has(entry.id)).map(cloneEntry);
  if (adopted.length > 0) mutateAndCommit(() => { messages.push(...adopted); }, true);
  return adopted.length;
}

/** Push an ordinary stream-relative queue entry (`add`). Returns its durable identity. */
export function pushQueuedMessage(
  convId: string,
  text: string,
  timing: QueueTiming,
  images?: ImageAttachment[],
  subagentMaxDepth?: number | null,
  subagentNotificationId?: string,
  id: string = randomUUID(),
  createdAt = Date.now(),
  automation?: UserMessageAutomation,
  replyTo?: string,
): Promise<QueuedMessage> {
  return add({
    id,
    convId,
    text,
    timing,
    images,
    source: "daemon",
    createdAt,
    ...(automation ? { automation: { ...automation } } : {}),
    ...(replyTo ? { replyTo } : {}),
    subagentMaxDepth,
    subagentNotificationId,
  });
}

/** Push a `/queue` entry whose readiness is evaluated by the daemon. */
export function pushGlobalIdleQueuedMessage(
  convId: string,
  text: string,
  images?: ImageAttachment[],
  options: GlobalIdleQueueOptions = {},
): Promise<QueuedMessage> {
  return add({
    id: options.id ?? randomUUID(),
    convId,
    text,
    ...(options.automation ? { automation: { ...options.automation } } : {}),
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.command ? { command: { ...options.command } } : {}),
    timing: "message-end",
    images,
    source: "global-idle",
    createdAt: options.createdAt ?? Date.now(),
    ...(options.target ? { target: options.target } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(isFastMode(options.fastMode) ? { fastMode: options.fastMode } : {}),
    ...("folderId" in options ? { folderId: options.folderId ?? null } : {}),
    ...(options.waitTarget && options.waitTarget.type !== "global" ? { waitTarget: options.waitTarget } : {}),
  });
}

/** Remove one entry by stable identity. */
export function removeQueuedMessageById(id: string): boolean {
  const index = messages.findIndex(entry => entry.id === id);
  if (index === -1) return false;
  mutateAndCommit(() => messages.splice(index, 1), isEphemeralConversation(messages[index].convId));
  return true;
}

function removeEntries(ids: Iterable<string>, reason: "withdrawal" | "delivery" | "unwind" | "abort" | "purge"): number {
  const remove = new Set(ids);
  if (remove.size === 0 && reason !== "unwind") return 0;
  const remaining = messages.filter(entry => !remove.has(entry.id));
  const removed = messages.length - remaining.length;
  if (removed === 0 && reason !== "unwind") return 0;
  if (reason === "withdrawal") {
    mutateAndCommit(() => { messages = remaining; });
  } else {
    // A committed prompt, a history cut or a parent abort is final. A
    // failed cleanup cannot put these entries back into circulation.
    messages = remaining;
    try { void saveQueue(); }
    catch (error) {
      pendingSnapshot = null;
      if (reason === "unwind") throw error; // Keep the cut's recovery tombstones.
      const what = reason === "abort" ? "aborted input" : reason === "purge" ? "purged notice" : "delivered prompt";
      log("warn", `message queue: ${what} cleanup will retry: ${error instanceof Error ? error.message : error}`);
    } finally {
      if (removed) changed();
    }
  }
  return removed;
}

export function removeQueuedMessagesById(ids: Iterable<string>): number {
  return removeEntries(ids, "withdrawal");
}

/** A parent's abort must still signal the entire tree if a queue save
 * throws. The caller waits for queuedChangesStored before acknowledging it. */
export function discardAbortedInputs(convId: string): void {
  const ids: string[] = [];
  for (const entry of messages) {
    if (entry.convId !== convId || entry.source !== "daemon" || !entry.automation) continue;
    ids.push(entry.id);
    settledIds.add(entry.id);
  }
  if (ids.length) removeEntries(ids, "abort");
}

/** A committed cut supersedes these exact enqueues. Rewrite even an
 * unchanged queue before retiring tombstones inherited from an earlier cut. */
export function discardUnwoundMessages(ids: readonly string[]): void {
  for (const id of ids) settledIds.add(id);
  removeEntries(ids, "unwind");
}

/** Apply confirmed receipts even when another failed. Boot will fail, but
 * clients may already be waiting to pull a draft out of this queue. */
export function finishReceiptChecks(entries: readonly QueuedMessage[], checks: readonly PromiseSettledResult<boolean>[]): number {
  unverified.clear();
  const delivered: string[] = [];
  let failure: PromiseRejectedResult | undefined;
  for (const [index, check] of checks.entries()) {
    if (check.status === "rejected") {
      failure ??= check;
      unverified.add(entries[index].id);
    } else if (check.value) delivered.push(entries[index].id);
  }
  const removed = removeDeliveredMessages(delivered);
  if (failure) throw failure.reason;
  return removed;
}

/** A receipt recognized on reconnect must outlive a trim of its prompt. */
export function noteQueueDelivery(id: string): void {
  settledIds.add(id);
}

/** A stored prompt is the receipt even if cleaning up the queue fails. */
export function removeDeliveredMessages(ids: readonly string[]): number {
  const removed = removeEntries(ids, "delivery");
  for (const id of ids) noteQueueDelivery(id);
  return removed;
}

/** An internal event with this timestamp is no earlier daemon's. False for a missing or wrong time. */
function madeSinceStart(at: number | undefined): boolean {
  return typeof at === "number" && at > startedAt + CLOCK_MARGIN_MS && at < Date.now() + AHEAD_MS;
}

/**
 * Whether a replayed enqueue is already settled by prompt delivery or this
 * daemon's strict pullback or unwind. Undefined when the conversation needs checking
 * for delivery before startup. Only delivered prompts leave history there.
 */
export function queuedMessageDelivered(id: string, createdAt?: number): boolean | undefined {
  if (settledIds.has(id)) return true;
  return madeSinceStart(createdAt) ? false : undefined;
}

/** Force the current in-memory queue snapshot to the durable queue file. */
export function persistQueuedMessagesSnapshot(): void {
  void saveQueue();
}

/** Remove the first ordinary queue entry with matching text. */
export function removeQueuedMessage(convId: string, text: string): boolean {
  const entry = messages.find(candidate => candidate.source === "daemon" && candidate.convId === convId && candidate.text === text);
  return entry ? removeQueuedMessageById(entry.id) : false;
}

/** Hand a ready plain `/queue` entry to its conversation's active turn as a steer. */
export function steerGlobalIdleQueuedMessage(id: string): boolean {
  if (editing.has(id)) return false;
  const index = messages.findIndex(entry => entry.id === id && entry.source === "global-idle" && !entry.command);
  if (index === -1) return false;
  const { convId, text, images, createdAt, automation, replyTo } = messages[index];
  mutateAndCommit(() => {
    messages[index] = {
      id, convId, text, timing: "next-turn", source: "daemon", createdAt,
      ...(images ? { images } : {}),
      ...(automation ? { automation } : {}),
      ...(replyTo ? { replyTo } : {}),
    };
  }, isEphemeralConversation(convId));
  return true;
}

/** Apply by identity: a separate deletion or delivery must not be undone. */
function applyEdit(queue: QueuedMessage[], edit: QueueEdit): void {
  const { before, after, swap } = edit;
  const index = queue.indexOf(before);
  if (index === -1 || edit.preparing) return;
  if (after === null) {
    if (edit.transferring === "preparing") return;
    queue.splice(index, 1);
    return;
  }
  if (swap) {
    const other = queue.indexOf(after);
    if (other === -1) return;
    queue[other] = before;
  }
  queue[index] = after;
}

/** Edits, swaps and pullbacks are invisible until their saves succeed. */
function stageEdit(
  edit: QueueEdit,
  afterSave?: () => Promise<void> | undefined,
  beforeSave?: (entry: QueuedMessage) => Promise<void> | undefined,
): Promise<void> | undefined {
  const { before, after, swap } = edit;
  editing.set(before.id, edit);
  if (swap) editing.set(after.id, edit);
  const release = () => {
    editing.delete(before.id);
    if (swap) editing.delete(after.id);
  };
  const finish = (stored: boolean) => {
    release();
    if (stored) {
      if (after === null) settledIds.add(before.id);
      applyEdit(messages, edit);
    }
    changed();
  };
  const write = () => {
    const saving = !isEphemeralConversation(before.convId) || (swap && !isEphemeralConversation(after.convId)) ? saveQueue() : undefined;
    return afterSave ? (saving ? saving.then(afterSave) : afterSave()) : saving;
  };
  let saving: Promise<void> | undefined;
  try {
    const receipt = beforeSave?.(before);
    if (!receipt) saving = write();
    else {
      // A legacy report has no edit receipt yet. Keep it in unrelated
      // snapshots until the old fallback can no longer escape on restart.
      edit.preparing = true;
      saving = receipt.then(() => {
        if (!messages.includes(before)) throw new Error("This message is no longer queued.");
        delete edit.preparing;
        return write();
      });
    }
  } catch (error) { release(); throw error; }
  if (!saving) finish(true);
  else {
    edit.stored = saving.then(() => finish(true), async error => {
      finish(false);
      // The writer retries even the last refused snapshot. Replace it
      // before returning the error, also correcting any later snapshots
      // that included this edit while keeping other pending changes.
      if (!edit.preparing && messages.includes(before)) await saveQueue();
      throw error;
    });
    void edit.stored.catch(() => {});
    notifyObservers();
  }
  return edit.stored;
}

/** Remove the old copies before any transferred report can reach a new
 * parent. Otherwise a crash after delivery there can replay the old queue.
 * The notices still belong to the old parent until the whole plan passes
 * validation a second time, so even a crash right after this save is safe. */
export async function transferQueuedNotices<T>(
  ids: ReadonlySet<string>,
  prepare: (entries: readonly QueuedMessage[]) => Promise<() => void>,
  validate: () => () => Promise<T>,
): Promise<T> {
  const entries = messages.filter(entry => ids.has(entry.id));
  if (entries.length !== ids.size || entries.some(entry => editing.has(entry.id) || unverified.has(entry.id))) {
    throw new Error("A queued notice is changing. Retry the move.");
  }
  const gate = Promise.withResolvers<void>();
  const edits = entries.map<QueueEdit>(before => ({ before, after: null, transferring: "preparing", stored: gate.promise }));
  for (const edit of edits) editing.set(edit.before.id, edit);
  let clearIntent: (() => void) | undefined;
  const release = () => {
    for (const entry of entries) editing.delete(entry.id);
    clearIntent?.();
    gate.resolve();
  };
  let commit: () => Promise<T>;
  let proposed = false;
  try {
    // The prior insert must settle before a later removal is allowed to
    // transfer ownership. A refused insert withdraws its own queue row.
    const arrivals = entries.map(entry => arriving.get(entry.id)).filter(Boolean);
    notifyObservers();
    if (arrivals.length) await Promise.all(arrivals);
    // Until this intent is durable, other queue snapshots must still
    // include these rows, even though delivery is already gated.
    clearIntent = await prepare(entries);
    for (const edit of edits) if (edit.after === null) edit.transferring = "removing";
    const saving = saveQueue();
    proposed = true;
    if (saving) await saving;
    if (entries.some(entry => !messages.includes(entry))) throw new Error("A queued notice was removed. Retry the move.");
    commit = validate();
  } catch (error) {
    release();
    // Supersede any pending snapshots that included the proposed transfer.
    changed();
    if (proposed) await saveQueue();
    throw error;
  }
  messages = messages.filter(entry => !ids.has(entry.id));
  release();
  try { return commit(); }
  finally { changed(); }
}

/** A queued slash command has no new prompt to prove it ran. Take its row
 * durably before any provider work. A shutdown defers the command unless
 * Stop already cancelled this admission. */
export async function consumeQueuedCommand(id: string, stopped: () => boolean, shuttingDown: () => boolean): Promise<boolean> {
  const before = messages.find(entry => entry.id === id);
  if (!before?.command) return false;
  if (editing.has(id)) throw new Error("The queued command is changing");
  try {
    await stageEdit({ before, after: null }, () => {
      if (!messages.includes(before)) throw new Error("The command is no longer queued");
      if (shuttingDown() && !stopped()) throw new Error("Daemon is shutting down");
      return undefined;
    });
  } catch (error) {
    if (!messages.includes(before)) return false;
    if (!stopped()) throw error;
    // The failed save restored the command, but Stop is final. Retry the
    // removal without putting that command back in circulation on failure.
    settledIds.add(id);
    removeEntries([id], "abort");
    await queuedChangesStored();
  }
  return true;
}

/** A failed pullback gives the client no draft. Keep the original queued for retry. */
export function pullBackQueuedMessage(
  id: string,
  withdrawNotice: () => Promise<void> | undefined,
  beforeSave?: (entry: QueuedMessage) => Promise<void> | undefined,
): Promise<void> | false {
  const before = messages.find(entry => entry.id === id);
  if (!before || inTrash.has(before) || editing.has(id)) return false;
  return Promise.resolve(stageEdit({ before, after: null }, () => {
    if (!messages.includes(before)) throw new Error("This message is no longer queued.");
    return withdrawNotice();
  }, beforeSave));
}

/** Replace user-editable content while retaining identity, dependencies, and FIFO position. */
export function updateQueuedMessage(
  id: string,
  text: string,
  timing: QueueTiming,
  images?: ImageAttachment[],
  afterSave?: (entry: QueuedMessage) => Promise<void> | undefined,
): boolean {
  const before = messages.find(candidate => candidate.id === id);
  if (!before || inTrash.has(before) || editing.has(id)) return false;
  const after: QueuedMessage = { ...before, text, timing: before.source === "global-idle" ? "message-end" : timing };
  delete after.rejectedNotice;
  if (images?.length) after.images = images;
  else delete after.images;
  stageEdit({ before, after }, afterSave && after.subagentNotificationId ? () => afterSave(after) : undefined);
  return true;
}

function matchesReview(entry: QueuedMessage, expected: ReviewedQueueEntry): boolean {
  return entry.id === expected?.id && entry.timing === expected.timing && queueContentHash(entry) === expected.content;
}

/** Reorder within the entry's FIFO: per-conversation for daemon queues, global for `/queue`. */
export function moveQueuedMessage(
  id: string, direction: "up" | "down", expectedPair?: [ReviewedQueueEntry, ReviewedQueueEntry],
): boolean | Promise<boolean> {
  const entry = messages.find(candidate => candidate.id === id);
  if (!entry || inTrash.has(entry)) return false;
  const candidates = messages.filter(candidate => !inTrash.has(candidate) && (entry.source === "global-idle"
    ? candidate.source === "global-idle"
    : candidate.source === "daemon" && candidate.convId === entry.convId));
  const other = candidates[candidates.indexOf(entry) + (direction === "up" ? -1 : 1)];
  // A prior edit or move can change either entry or which neighbour it has.
  const pending = queuedMessageSettled(id) ?? (other && queuedMessageSettled(other.id));
  if (pending) return pending.then(() => moveQueuedMessage(id, direction, expectedPair));
  if (!other) return false;
  if (unverified.has(id) || unverified.has(other.id) ||
      admitting.has(id) || admitting.has(other.id) || taken.has(id) || taken.has(other.id)) {
    throw new Error("This message is being delivered.");
  }
  if (expectedPair !== undefined && (!Array.isArray(expectedPair) || expectedPair.length !== 2
      || !matchesReview(entry, expectedPair[0]) || !matchesReview(other, expectedPair[1]))) return false;
  const storing = stageEdit({ before: entry, after: other, swap: true });
  return storing ? storing.then(() => true) : true;
}

/** Drain ordinary stream-relative entries, optionally by timing. */
export function drainQueuedMessages(convId: string, timing?: QueueTiming): QueuedMessage[] {
  const drained = messages.filter(entry => entry.source === "daemon" && !entry.rejectedNotice && !inTrash.has(entry) && !editing.has(entry.id)
    && entry.convId === convId
    && (timing === undefined || entry.timing === timing));
  if (drained.length === 0) return [];
  const ids = new Set(drained.map(entry => entry.id));
  mutateAndCommit(() => { messages = messages.filter(entry => !ids.has(entry.id)); }, isEphemeralConversation(convId));
  return drained.map(cloneEntry);
}

/** A trashed recipient cannot accept an original notice over an edited copy. */
export function noticeInTrash(notificationId: string): Pick<QueuedMessage, "convId" | "id" | "createdAt"> | undefined {
  const entry = messages.find(entry => entry.subagentNotificationId === notificationId && inTrash.has(entry));
  if (entry) return { convId: entry.convId, id: entry.id, createdAt: entry.createdAt };
}

export function trashedNoticeIds(parents: ReadonlySet<string>): string[] {
  return messages.flatMap(entry => entry.subagentNotificationId && inTrash.has(entry) && parents.has(entry.convId)
    ? [entry.subagentNotificationId] : []);
}

/** The receipt check on undo decides whether this row is still needed. */
export function restoreNoticeFromTrash(convId: string, notificationId: string, delivered: boolean): void {
  const entry = messages.find(entry => entry.convId === convId && entry.subagentNotificationId === notificationId && inTrash.has(entry));
  if (!entry) return;
  if (delivered) {
    removeDeliveredMessages([entry.id]);
    return;
  }
  inTrash.delete(entry);
  const edit = editing.get(entry.id);
  if (edit?.after && !edit.swap) inTrash.delete(edit.after);
  changed();
}

/** Clear queued entries, except the edited versions of reports owed on undo. */
export function clearQueuedMessages(convId: string, review?: (entry: QueuedMessage) => "park" | "purge" | undefined): void {
  deliverySuspended.delete(convId);
  let parked = false, purged = false;
  const remaining = messages.filter(entry => {
    if (entry.convId !== convId) return true;
    if (!review || !entry.subagentNotificationId) return false;
    const edit = editing.get(entry.id);
    const after = edit && !edit.swap && edit.after;
    const action = review(entry) ?? (after && review(after));
    if (!action) return false;
    if (action === "purge") { purged = true; return false; }
    inTrash.add(entry);
    if (after) inTrash.add(after);
    parked = true;
    return true;
  });
  if (purged) {
    // A refused snapshot cannot strand an edited report for a future
    // conversation using the purged app's old ID.
    removeEntries(messages.filter(entry => entry.convId === convId).map(entry => entry.id), "purge");
    return;
  }
  if (remaining.length === messages.length) {
    if (parked) changed();
    return;
  }
  mutateAndCommit(() => { messages = remaining; }, isEphemeralConversation(convId));
}

/** Test/process cleanup helper. */
export function clearAllQueuedMessages(): void {
  deliverySuspended.clear();
  unverified.clear();
  if (messages.length === 0) return;
  mutateAndCommit(() => { messages = []; });
}

export function setMessageQueuePersistenceFailureForTest(error: Error | null): void {
  persistenceFailureForTest = error;
}
