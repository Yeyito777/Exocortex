/**
 * Durable event-driven command soft-wakes for external notification routes.
 *
 * Publishers only supply untrusted event data. The static command and optional
 * hard-wake policy are owned by the subscription. Each accepted event is saved
 * before the publisher is acknowledged, then run at least once with a stable
 * occurrence ID and a JSON payload on stdin.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import type {
  ExternalNotificationJsonValue,
  ExternalNotificationSoftWake,
  ExternalNotificationSubscription,
} from "@exocortex/shared/protocol";
import * as convStore from "./conversations";
import {
  buildExternalNotificationEnvelope,
  listExternalNotificationSubscriptions,
  setExternalNotificationRoutesChangedListener,
} from "./external-notifications";
import { diskSettled, flushDiskSync, removeFileSoon, writeFileSoon } from "./disk-queue";
import { log } from "./log";
import { evaluateToolCallSafety, formatSafetyBlock } from "./safety";
import { executeBashBackgroundable } from "./tools/bash";
import { ensureConversationWorkspace } from "./workspace-service";
import { onConversationRemoving } from "./conversation-lifecycle";

const STATE_VERSION = 1;
const MAX_CONCURRENT_SOFT_WAKES = 4;
const MAX_PENDING_SOFT_WAKES = 256;
const MAX_PENDING_PER_SUBSCRIPTION = 64;
const MAX_PENDING_STATE_BYTES = 16 * 1024 * 1024;
const RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;
// A runner that keeps failing on one event (about ten minutes of backoff)
// becomes a failed filter result, so it cannot hold its subscription's FIFO.
const MAX_INFRASTRUCTURE_ATTEMPTS = 8;
const MAX_COMMAND_OUTPUT_IN_WAKE = 8_000;

export interface ExternalNotificationEvent {
  eventId: string;
  text: string;
  occurredAt?: number;
  data?: ExternalNotificationJsonValue;
}

export interface PendingExternalNotificationSoftWake {
  id: string;
  subscriptionId: string;
  convId: string;
  toolName: string;
  sourceId: string;
  sourceLabel: string;
  sourceDescription?: string;
  softWake: ExternalNotificationSoftWake;
  event: ExternalNotificationEvent;
  createdAt: number;
  sequence: number;
  retryAt?: number;
  /** Runner infrastructure failures so far. */
  attempts?: number;
  commandResult?: { failed: boolean; selected?: boolean; output: string };
}

interface SoftWakeStateFile {
  version: typeof STATE_VERSION;
  updatedAt: number;
  nextSequence: number;
  pending: PendingExternalNotificationSoftWake[];
}

const pending = new Map<string, PendingExternalNotificationSoftWake>();
const active = new Map<string, AbortController>();
const activeSubscriptions = new Set<string>();
let loaded = false;
let started = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let pumpQueued = false;
let unregisterConversationRemoving: (() => void) | null = null;
let persistenceFailureForTest: Error | null = null;
let nextSequence = 1;

export function externalNotificationSoftWakesPath(): string {
  return join(dataDir(), "external-notification-soft-wakes.json");
}

function cloneSoftWake(softWake: ExternalNotificationSoftWake): ExternalNotificationSoftWake {
  return {
    ...softWake,
    ...(softWake.hardWake ? { hardWake: { ...softWake.hardWake } } : {}),
  };
}

function cloneEvent(event: ExternalNotificationEvent): ExternalNotificationEvent {
  return {
    ...event,
    ...(event.data !== undefined ? { data: structuredClone(event.data) } : {}),
  };
}

function cloneOccurrence(occurrence: PendingExternalNotificationSoftWake): PendingExternalNotificationSoftWake {
  return {
    ...occurrence,
    softWake: cloneSoftWake(occurrence.softWake),
    event: cloneEvent(occurrence.event),
    ...(occurrence.commandResult ? { commandResult: { ...occurrence.commandResult } } : {}),
  };
}

function normalizeOccurrence(raw: unknown): PendingExternalNotificationSoftWake | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Partial<PendingExternalNotificationSoftWake>;
  if (!value.id || !value.subscriptionId || !value.convId || !value.toolName || !value.sourceId || !value.sourceLabel) return null;
  if (!value.softWake || typeof value.softWake.command !== "string" || !value.softWake.command.trim()) return null;
  if (!Number.isFinite(value.softWake.timeoutMs) || value.softWake.timeoutMs <= 0) return null;
  if (!value.event || typeof value.event.eventId !== "string" || typeof value.event.text !== "string") return null;
  return cloneOccurrence({
    id: value.id,
    subscriptionId: value.subscriptionId,
    convId: value.convId,
    toolName: value.toolName,
    sourceId: value.sourceId,
    sourceLabel: value.sourceLabel,
    ...(typeof value.sourceDescription === "string" ? { sourceDescription: value.sourceDescription } : {}),
    softWake: cloneSoftWake(value.softWake),
    event: cloneEvent(value.event),
    createdAt: Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now(),
    sequence: Number.isFinite(value.sequence) ? Number(value.sequence) : 0,
    ...(Number.isFinite(value.retryAt) ? { retryAt: Number(value.retryAt) } : {}),
    ...(Number.isFinite(value.attempts) ? { attempts: Number(value.attempts) } : {}),
    ...(value.commandResult && typeof value.commandResult.failed === "boolean" && typeof value.commandResult.output === "string"
      ? { commandResult: {
          failed: value.commandResult.failed,
          ...(value.commandResult.selected === true ? { selected: true } : {}),
          output: value.commandResult.output,
        } }
      : {}),
  });
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  pending.clear();
  nextSequence = 1;
  const path = externalNotificationSoftWakesPath();
  flushDiskSync(path);
  if (!existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SoftWakeStateFile>;
    if (parsed.version !== STATE_VERSION) throw new Error(`unsupported version ${String(parsed.version)}`);
    for (const raw of parsed.pending ?? []) {
      const occurrence = normalizeOccurrence(raw);
      if (occurrence) {
        if (occurrence.sequence <= 0) occurrence.sequence = nextSequence;
        pending.set(occurrence.id, occurrence);
        nextSequence = Math.max(nextSequence, occurrence.sequence + 1);
      }
    }
  } catch (error) {
    log("error", `external notification soft wakes: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fileContent(): string {
  if (persistenceFailureForTest) throw persistenceFailureForTest;
  const file: SoftWakeStateFile = {
    version: STATE_VERSION,
    updatedAt: Date.now(),
    nextSequence,
    pending: [...pending.values()],
  };
  return JSON.stringify(file, null, 2) + "\n";
}

/** Resolves once `occurrence`, or that it is over, is stored. When it cannot be, `pending` is as before. */
async function store(occurrence: PendingExternalNotificationSoftWake, over = false): Promise<void> {
  ensureLoaded();
  const path = externalNotificationSoftWakesPath(), before = pending.get(occurrence.id);
  if (over) pending.delete(occurrence.id); else pending.set(occurrence.id, occurrence);
  try {
    if (persistenceFailureForTest) throw persistenceFailureForTest;
    if (pending.size) writeFileSoon(path, fileContent, { mode: 0o600 });
    else removeFileSoon(path);
    await diskSettled(path);
  } catch (error) {
    if (before) pending.set(occurrence.id, before); else pending.delete(occurrence.id);
    throw error;
  }
}

function occurrenceId(subscriptionId: string, eventId: string): string {
  const eventHash = createHash("sha256").update(eventId).digest("hex").slice(0, 32);
  return `external-soft:${subscriptionId}:${eventHash}`;
}

/** Resolves once it is stored. */
export async function enqueueExternalNotificationSoftWake(
  subscription: ExternalNotificationSubscription,
  event: ExternalNotificationEvent,
): Promise<{ occurrenceId: string; duplicate: boolean }> {
  ensureLoaded();
  if (subscription.delivery !== "soft" || !subscription.softWake) {
    throw new Error(`External notification subscription ${subscription.id} is not a command soft-wake`);
  }
  const id = occurrenceId(subscription.id, event.eventId);
  if (pending.has(id) || active.has(id)) {
    schedulePump();
    // The first copy may be on its way to the disk still.
    await diskSettled(externalNotificationSoftWakesPath());
    return { occurrenceId: id, duplicate: true };
  }

  const occurrence: PendingExternalNotificationSoftWake = {
    id,
    subscriptionId: subscription.id,
    convId: subscription.convId,
    toolName: subscription.toolName,
    sourceId: subscription.sourceId,
    sourceLabel: subscription.sourceLabel,
    ...(subscription.sourceDescription ? { sourceDescription: subscription.sourceDescription } : {}),
    softWake: cloneSoftWake(subscription.softWake),
    event: cloneEvent(event),
    createdAt: Date.now(),
    sequence: nextSequence++,
  };
  if (pending.size >= MAX_PENDING_SOFT_WAKES) {
    throw new Error(`External notification soft-wake backlog is full (${MAX_PENDING_SOFT_WAKES} events)`);
  }
  const subscriptionPending = [...pending.values()].filter(candidate => candidate.subscriptionId === subscription.id).length;
  if (subscriptionPending >= MAX_PENDING_PER_SUBSCRIPTION) {
    throw new Error(`External notification soft-wake backlog is full for subscription ${subscription.id} (${MAX_PENDING_PER_SUBSCRIPTION} events)`);
  }
  const projectedBytes = Buffer.byteLength(JSON.stringify([...pending.values(), occurrence]), "utf8");
  if (projectedBytes > MAX_PENDING_STATE_BYTES) {
    throw new Error(`External notification soft-wake backlog exceeds ${MAX_PENDING_STATE_BYTES} bytes`);
  }

  await store(occurrence);
  schedulePump();
  return { occurrenceId: id, duplicate: false };
}

export function listPendingExternalNotificationSoftWakes(): PendingExternalNotificationSoftWake[] {
  ensureLoaded();
  return [...pending.values()]
    .sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id))
    .map(cloneOccurrence);
}

function routeCanRun(occurrence: PendingExternalNotificationSoftWake): boolean {
  const subscription = listExternalNotificationSubscriptions().find(candidate => candidate.id === occurrence.subscriptionId);
  return Boolean(subscription?.enabled && subscription.delivery === "soft" && subscription.softWake);
}

function reconcileRoutes(): void {
  ensureLoaded();
  const revoked = [...pending.values()].filter(occurrence => !routeCanRun(occurrence) || !convStore.getSummary(occurrence.convId));
  if (revoked.length === 0) return;
  // Revocation is an execution-safety boundary. Abort immediately even if the
  // durable cleanup cannot currently be committed; the retained record will be
  // reconciled again without re-running its command.
  for (const occurrence of revoked) active.get(occurrence.id)?.abort("External notification subscription was revoked");
  void Promise.all(revoked.map(occurrence => store(occurrence, true))).catch(error => {
    log("error", `external notification soft wakes: could not persist route revocation: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function commandInput(occurrence: PendingExternalNotificationSoftWake): string {
  return JSON.stringify({
    type: "external_notification",
    subscription: {
      id: occurrence.subscriptionId,
      conversationId: occurrence.convId,
      toolName: occurrence.toolName,
      sourceId: occurrence.sourceId,
      sourceLabel: occurrence.sourceLabel,
      ...(occurrence.sourceDescription ? { sourceDescription: occurrence.sourceDescription } : {}),
    },
    event: {
      id: occurrence.event.eventId,
      ...(occurrence.event.occurredAt !== undefined ? { occurredAt: occurrence.event.occurredAt } : {}),
      text: occurrence.event.text,
      ...(occurrence.event.data !== undefined ? { data: occurrence.event.data } : {}),
    },
  }) + "\n";
}

function capOutput(output: string): string {
  if (output.length <= MAX_COMMAND_OUTPUT_IN_WAKE) return output;
  return `${output.slice(0, MAX_COMMAND_OUTPUT_IN_WAKE)}\n… [truncated]`;
}

function hardWakeAlreadyDelivered(occurrence: PendingExternalNotificationSoftWake, queueId: string): boolean {
  return Boolean(
    convStore.getQueuedMessageById(queueId)
    || convStore.hasMessageMetadata(occurrence.convId, { queueEntryId: queueId }, { since: occurrence.createdAt }),
  );
}

async function enqueueHardWake(occurrence: PendingExternalNotificationSoftWake): Promise<void> {
  const hardWake = occurrence.softWake.hardWake;
  const result = occurrence.commandResult;
  if (!hardWake || !result || (hardWake.when === "failure" && !result.failed && !result.selected)) return;
  if (!convStore.getSummary(occurrence.convId)) {
    log("warn", `external notification soft wakes: cannot hard-wake missing conversation ${occurrence.convId} for ${occurrence.id}`);
    return;
  }

  const queueId = `${occurrence.id}:hard-wake`;
  if (hardWakeAlreadyDelivered(occurrence, queueId)) return;
  let text: string;
  if (result.selected || !result.failed) {
    const event = buildExternalNotificationEnvelope(occurrence, occurrence.event);
    text = [
      event,
      "",
      `Action: ${hardWake.message}`,
      ...(hardWake.includeOutput && result.output.trim()
        ? ["", "Filter output:", capOutput(result.output.trim())]
        : []),
    ].join("\n");
  } else {
    text = [
      `[notification] External notification filter failed`,
      `${occurrence.toolName}/${occurrence.sourceId} · event ${occurrence.event.eventId}`,
      `Action: ${hardWake.message}`,
      "",
      "Error:",
      capOutput(result.output || "(no output)"),
      "",
      "Original event:",
      occurrence.event.text.trim(),
    ].join("\n");
  }
  await convStore.pushQueuedMessage(
    occurrence.convId,
    text,
    "next-turn",
    undefined,
    null,
    undefined,
    queueId,
    Date.now(),
    { kind: "external_notification", sourceId: occurrence.subscriptionId },
  );
}

async function executeOccurrence(occurrence: PendingExternalNotificationSoftWake, controller: AbortController): Promise<void> {
  try {
    if (!routeCanRun(occurrence) || !convStore.getSummary(occurrence.convId)) {
      await store(occurrence, true);
      log("info", `external notification soft wake ${occurrence.id} dropped because its route no longer exists`);
      return;
    }

    let { output, failed, selected } = occurrence.commandResult ?? { output: "", failed: false, selected: false };
    if (!occurrence.commandResult) {
      const safety = evaluateToolCallSafety("bash", { command: occurrence.softWake.command });
      if (!safety.allowed) {
        output = formatSafetyBlock(safety);
        failed = true;
      } else {
        const result = await executeBashBackgroundable({
          command: occurrence.softWake.command,
          stdin: commandInput(occurrence),
          timeout_seconds: occurrence.softWake.timeoutMs / 1_000,
          max_output_chars: 12_000,
          discard_output_file: true,
          terminate_on_parent_exit: true,
          runner_timeout_ms: occurrence.softWake.timeoutMs,
          env: {
            EXOCORTEX_NOTIFICATION_OCCURRENCE_ID: occurrence.id,
            EXOCORTEX_NOTIFICATION_SUBSCRIPTION_ID: occurrence.subscriptionId,
            EXOCORTEX_NOTIFICATION_TOOL: occurrence.toolName,
            EXOCORTEX_NOTIFICATION_SOURCE_ID: occurrence.sourceId,
            EXOCORTEX_NOTIFICATION_EVENT_ID: occurrence.event.eventId,
          },
        }, controller.signal, undefined, {
          conversationId: occurrence.convId,
          cwd: ensureConversationWorkspace(occurrence.convId),
        });
        if (controller.signal.aborted || !started) return;
        if (result.failureKind === "infrastructure") {
          const attempts = (occurrence.attempts ?? 0) + 1;
          if (attempts < MAX_INFRASTRUCTURE_ATTEMPTS) {
            occurrence.attempts = attempts;
            throw new Error(`Bash infrastructure failure: ${result.output}`);
          }
          output = `Filter could not run after ${attempts} attempts: ${result.output}`;
          failed = true;
          selected = false;
        } else {
          selected = result.exitCode === 10;
          output = selected
            ? result.output.replace(/(?:^|\n)\(exit code 10\)\s*$/, "").trimEnd()
            : result.output;
          failed = result.isError && !selected;
        }
      }

      occurrence.commandResult = { failed, ...(selected ? { selected: true } : {}), output };
      delete occurrence.retryAt;
      delete occurrence.attempts;
      await store(occurrence);
    }

    if (controller.signal.aborted || !started) return;
    if (routeCanRun(occurrence)) await enqueueHardWake(occurrence);
    await store(occurrence, true);
    log(
      failed ? "warn" : "info",
      `external notification soft wake ${occurrence.id} ${selected ? "selected the event" : failed ? "failed" : "completed"}`,
    );
  } catch (error) {
    if (controller.signal.aborted || !started) return;
    const backoff = RETRY_DELAY_MS * 2 ** Math.max(0, (occurrence.attempts ?? 1) - 1);
    occurrence.retryAt = Date.now() + Math.min(backoff, MAX_RETRY_DELAY_MS);
    let persistenceError: unknown;
    try {
      await store(occurrence);
    } catch (retryError) {
      // Keep the occurrence live in memory and retry. The original durable
      // record remains authoritative if the daemon exits before storage heals.
      pending.set(occurrence.id, occurrence);
      persistenceError = retryError;
    }
    log(
      "error",
      `external notification soft wake ${occurrence.id} failed: ${error instanceof Error ? error.message : String(error)}`
      + (persistenceError ? `; could not persist retry: ${persistenceError instanceof Error ? persistenceError.message : String(persistenceError)}` : ""),
    );
  }
}

function clearRetryTimer(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
}

function schedulePump(): void {
  if (!started || pumpQueued) return;
  pumpQueued = true;
  queueMicrotask(() => {
    pumpQueued = false;
    pump();
  });
}

function pump(): void {
  if (!started) return;
  clearRetryTimer();
  const now = Date.now();
  let nextRetryAt: number | undefined;
  const blockedSubscriptions = new Set(activeSubscriptions);

  for (const occurrence of listPendingExternalNotificationSoftWakes()) {
    if (active.size >= MAX_CONCURRENT_SOFT_WAKES) break;
    if (active.has(occurrence.id) || blockedSubscriptions.has(occurrence.subscriptionId)) continue;
    // The first durable occurrence for a subscription owns its FIFO slot even
    // while waiting to retry, so later events cannot overtake it.
    blockedSubscriptions.add(occurrence.subscriptionId);
    if (occurrence.retryAt && occurrence.retryAt > now) {
      nextRetryAt = Math.min(nextRetryAt ?? occurrence.retryAt, occurrence.retryAt);
      continue;
    }

    const controller = new AbortController();
    active.set(occurrence.id, controller);
    activeSubscriptions.add(occurrence.subscriptionId);
    void executeOccurrence(occurrence, controller).finally(() => {
      active.delete(occurrence.id);
      activeSubscriptions.delete(occurrence.subscriptionId);
      schedulePump();
    });
  }

  if (nextRetryAt !== undefined && active.size < MAX_CONCURRENT_SOFT_WAKES) {
    retryTimer = setTimeout(schedulePump, Math.max(1, nextRetryAt - Date.now()));
    retryTimer.unref?.();
  }
}

export function startExternalNotificationSoftWakeService(): number {
  ensureLoaded();
  if (started) return pending.size;
  started = true;
  unregisterConversationRemoving ??= onConversationRemoving(quiesceExternalNotificationSoftWakesForConversation);
  setExternalNotificationRoutesChangedListener(reconcileRoutes);
  reconcileRoutes();
  schedulePump();
  return pending.size;
}

/** Abort active commands before their owning conversation workspace is moved. */
export function quiesceExternalNotificationSoftWakesForConversation(conversationId: string): number {
  let stopped = 0;
  for (const [occurrenceId, controller] of active) {
    if (pending.get(occurrenceId)?.convId !== conversationId) continue;
    controller.abort("Conversation is being deleted");
    stopped++;
  }
  return stopped;
}

export function stopExternalNotificationSoftWakeService(): void {
  started = false;
  setExternalNotificationRoutesChangedListener(null);
  clearRetryTimer();
  for (const controller of active.values()) controller.abort("External notification soft-wake service stopped");
  unregisterConversationRemoving?.();
  unregisterConversationRemoving = null;
}

export function resetExternalNotificationSoftWakesForTest(): void {
  stopExternalNotificationSoftWakeService();
  pending.clear();
  active.clear();
  activeSubscriptions.clear();
  loaded = true;
  pumpQueued = false;
  persistenceFailureForTest = null;
  nextSequence = 1;
  removeFileSoon(externalNotificationSoftWakesPath());
  flushDiskSync(externalNotificationSoftWakesPath());
}

export function reloadExternalNotificationSoftWakesForTest(): void {
  stopExternalNotificationSoftWakeService();
  pending.clear();
  active.clear();
  activeSubscriptions.clear();
  loaded = false;
  pumpQueued = false;
  nextSequence = 1;
}

export function retryExternalNotificationSoftWakesNowForTest(): void {
  for (const occurrence of pending.values()) delete occurrence.retryAt;
  schedulePump();
}

export function setExternalNotificationSoftWakePersistenceFailureForTest(error: Error | null): void {
  persistenceFailureForTest = error;
}
