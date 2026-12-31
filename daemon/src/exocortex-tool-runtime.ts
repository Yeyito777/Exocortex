/** Native delegation only. Administration uses the daemon's JSON-lines IPC. */
import { latestClaudeModel, latestSizeModel } from "./delegation-models";
import { hasConfiguredCredentials } from "./auth";
import { chronoSaved, hasPendingDeferredChronoSleep } from "./chrono-service";
import { diskSettled } from "./disk-queue";
import { liveTurnsPath } from "./restart-markers";
import { refreshRestartRecoverableJobs } from "./streaming";
import { cancelSuspendedTurn } from "./suspended-turns";
import {
  acknowledgeSubagentNotification, cancelRunningSubagentNotifications, listPendingSubagentNotifications, markSubagentNotificationsAsked,
  canFinishSubagentAdmission, markSubagentNotificationsReported, mayHaveBeenDelivered, pendingSubagentNotificationsStored, prepareNoticeTransfer, prepareSubagentReport,
  recoverSubagentQuestion, resolveUncertainNotifications, runningSubagentNotification, runningSubagentNotificationId,
} from "./subagent-notifications";
import { agentMessageHeader } from "@exocortex/shared/messages";
import { isRealUserMessage } from "./messages";
import { discardAbortedInputs, hasEditedSubagentNotice, transferQueuedNotices } from "./message-queue";
import { describeSubagentPendingWork } from "./subagent-pending-work";
import { sharesProjectFolder } from "./folder-agents";
import * as convStore from "./conversations";
import {
  activeSubagentDescendants, getActiveSubagentCount, getConversationActivityCounts, getSubagentParentConversationId,
  isSubagentActive, moveSubagentTask, setSubagentActive,
} from "./conversation-activity";
import { broadcastConversationHistoryUpdated, broadcastConversationUpdated, broadcastFolderUpserts } from "./conversation-events";
import { log } from "./log";
import { requestDaemonRestart, type RestartRequestOptions } from "./requested-restart";
import {
  MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL, MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT, SUBAGENTS_FOLDER_NAME,
  type Conversation, type EffortLevel, type ProviderId, type SubagentPolicy, type SubagentQuestion,
} from "./messages";
import type { UserMessageAutomation } from "@exocortex/shared/protocol";
import type { AssistantTurnOutcome } from "./orchestrator";
import {
  getSupportedEfforts, getProvider, normalizeEffort, supportsEffort, supportsFastMode,
} from "./providers/registry";
import type { DaemonServer } from "./server";
import { maxSubagentDepth, subagentDepth, subagentTaskLabel } from "./subagent-policy";
import { validateCommandArgs } from "./tools/command-schema";
import { exo } from "./tools/exo";
import type { ExocortexToolRuntime, ToolResult } from "./tools/types";

const runtimeByServer = new WeakMap<DaemonServer, ExocortexToolRuntime>();
export function getExocortexToolRuntime(server: DaemonServer): ExocortexToolRuntime | undefined {
  return runtimeByServer.get(server);
}

export interface ExocortexToolRuntimeDependencies {
  server: DaemonServer;
  runTurn(convId: string, text: string, maxDepth: number | null, startedAt: number,
    automation: UserMessageAutomation, resumedQuestion?: SubagentQuestion, onUserMessageCommitted?: () => void): Promise<AssistantTurnOutcome>;
  beginParentNotification?(parent: { convId: string; maxChars?: number }, childConvId: string,
    task: string, childStartedAt: number, subagentMaxDepth: number | null, trackAsSubagent: boolean, trigger?: string,
    asked?: boolean): unknown;
  /** Point a reparented child's unsent notices at its new parent (subagent-notifications retarget). */
  retargetNotifications?(childConvId: string, fromParentId: string, toParentId: string, subagentMaxDepth: number | null): number;
  /** Retract a prepared replay or stop an adopted session while its handoff is still identifiable. */
  recordStreamStop?(convId: string): void;
  cancelDeferredTaskReplays?(cancelled: ReadonlyMap<string, string>): void;
  completeParentNotification?(childConvId: string, outcome: AssistantTurnOutcome): void;
  notifyParent?(parentConvId: string, childConvId: string, task: string, outcome: AssistantTurnOutcome): void;
  cannotStart?(provider: ProviderId): string | null;
  hasCredentials?(provider: ProviderId): boolean;
  /** Overrides for the restart guards/scheduler (tests). */
  restart?: RestartRequestOptions;
}

function result(value: unknown, isError = false): ToolResult {
  return { output: JSON.stringify(value, null, 2), isError };
}

/** `args.folder` as folder names from the root: "/" is the top level; omitted, the muted subagents folder. */
function parseSubagentFolder(folder: string | undefined): string[] {
  if (folder === undefined) return [SUBAGENTS_FOLDER_NAME];
  const trimmed = folder.trim();
  if (trimmed === "/") return [];
  const names = trimmed.replace(/^\/+|\/+$/g, "").split("/").map(name => name.trim());
  if (!trimmed || names.some(name => !name || name === "." || name === "..")) {
    throw new Error(`Invalid folder ${JSON.stringify(folder)}: use "/" for the top level or a path such as "subagents".`);
  }
  return names;
}

/** Each folder of the path, matched case-insensitively and created when missing, root first. */
function ensureFolderPath(names: string[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const parentId = ids.at(-1);
    const folder = parentId === undefined
      ? convStore.ensureTopLevelFolder(name, { mutedOnCreate: name === SUBAGENTS_FOLDER_NAME })
      : convStore.ensureChildFolder(parentId, name);
    if (!folder) throw new Error(`Failed to create the ${names.slice(0, ids.length + 1).join("/")} folder`);
    ids.push(folder.id);
  }
  return ids;
}

interface SubagentModel { provider: ProviderId; model: string; effort: EffortLevel; fastMode: boolean }

/**
 * The default follows the parent's family: astra for an OpenAI parent, Opus
 * for every other one, both at high effort. OpenAI offers only sol fast and
 * astra; Claude accepts a catalog family or exact id.
 */
export function resolveSubagentModel(parentProvider: ProviderId, requested?: string, effort?: EffortLevel): SubagentModel {
  const choice = (requested ?? (parentProvider === "openai" ? "astra" : "opus")).trim().toLowerCase();
  const catalog = (provider: ProviderId) => getProvider(provider)?.models.map(model => model.id) ?? [];
  let selection: Omit<SubagentModel, "effort">;
  if (choice === "sol fast" || choice === "astra") {
    const size = choice === "astra" ? "astra" : "sol";
    const model = latestSizeModel(size, catalog("openai"));
    if (!model) throw new Error(`Model ${size} is unavailable.`);
    const fastMode = size === "sol";
    if (fastMode && !supportsFastMode("openai", model)) throw new Error("Sol fast is unavailable.");
    selection = { provider: "openai", model, fastMode };
  } else if (/^(?:neon|hydrogen|argon)$|^gemini-/.test(choice)) {
    const gemini = catalog("gemini");
    const model = gemini.find(id => id === choice || id === `gemini-4-${choice}`);
    if (!model) throw new Error(`Gemini model "${requested}" is unavailable (${gemini.join(", ") || "Gemini is not signed in"}).`);
    selection = { provider: "gemini", model, fastMode: false };
  } else {
    const claude = catalog("anthropic");
    const model = claude.find(id => id === choice) ?? latestClaudeModel(choice, claude);
    if (!model) {
      throw new Error(`Unknown subagent model "${requested}". Use sol fast, astra, opus, fable, sonnet, a Claude catalog id, neon or hydrogen (${claude.join(", ") || "none available"}).`);
    }
    selection = { provider: "anthropic", model, fastMode: false };
  }
  if (effort !== undefined && !supportsEffort(selection.provider, selection.model, effort)) {
    const supported = getSupportedEfforts(selection.provider, selection.model).map(info => info.effort);
    throw new Error(`${selection.model} does not support effort ${effort}. Supported: ${supported.join(", ") || "none"}.`);
  }
  const fallback = selection.provider === "anthropic" || (selection.provider === "openai" && !selection.fastMode) ? "high" : undefined;
  return { ...selection, effort: normalizeEffort(selection.provider, selection.model, effort ?? fallback) };
}

type PeerRelation = "sibling" | "folder";

/** How a subagent's message target is its peer: a sibling, or an agent in its project folder. Null when neither. */
function peerRelation(caller: Pick<Conversation, "id" | "subagentPolicy">, targetId: string,
  target: { subagentPolicy: Pick<SubagentPolicy, "parentConversationId"> | null }): PeerRelation | null {
  const callerParent = caller.subagentPolicy?.parentConversationId ?? null;
  if (callerParent && target.subagentPolicy?.parentConversationId === callerParent) return "sibling";
  const subagentsFolderId = convStore.findTopLevelFolderByName(SUBAGENTS_FOLDER_NAME)?.id ?? null;
  return sharesProjectFolder(convStore.getIndexedSummary(caller.id)?.folderId, convStore.getIndexedSummary(targetId)?.folderId,
    subagentsFolderId) ? "folder" : null;
}

function conversationLabel(id: string): string {
  const title = convStore.getIndexedSummary(id)?.title?.replace(/\s+/g, " ").trim();
  return title ? `exo:${id} (${title.slice(0, 80)})` : `exo:${id}`;
}

/**
 * What woke the caller's current turn, as its parent reads it in the header of
 * a report: the reporting record's trigger, else its task (or the parent's
 * message); a turn the owner started is "the user talking to it".
 */
function reportWokenBy(caller: Pick<Conversation, "id" | "messages">, parentId: string): string | undefined {
  const record = runningSubagentNotification(caller.id, parentId);
  if (record) return record.trigger ?? (record.asked ? "your message" : "its task");
  const prompt = caller.messages.findLast(isRealUserMessage);
  return prompt && !prompt.metadata?.automation ? "the user talking to it" : undefined;
}

/** A message to an idle conversation the caller doesn't parent: who asks, and how it answers. */
function askHeader(senderId: string): string {
  return `[message from ${conversationLabel(senderId)}; it waits for your answer: reply with exo message {conversation: "${senderId}"}. Your final text is a private work log it does not see.]`;
}

/** The first line of a peer's message: who sent it, so the receiver can answer. */
function peerMessageHeader(senderId: string, relation: PeerRelation): string {
  return `[message from ${conversationLabel(senderId)}, ${relation === "sibling" ? "your sibling subagent" : "an agent in this project folder"}; answer with exo message if it needs a reply]`;
}

/**
 * `message` had a `delivery` ("now" | "after_turn") until Dec 23 2026. A
 * conversation that copies an older call from its context still sends it.
 */
function withoutDelivery(input: Record<string, unknown>): Record<string, unknown> {
  const message = input.message;
  if (message === null || typeof message !== "object" || !("delivery" in message)) return input;
  const { delivery: _dropped, ...rest } = message;
  return { ...input, message: rest };
}

export function createExocortexToolRuntime(deps: ExocortexToolRuntimeDependencies): ExocortexToolRuntime {
  const { server } = deps;
  const track = (parentId: string, childId: string, active: boolean, details?: { title: string; startedAt: number }) => {
    if (setSubagentActive(parentId, childId, active, details)) broadcastConversationUpdated(server, parentId);
  };
  // A second abort can arrive before the first cancellation is stored, or
  // after its write failed. In both cases the sleeper is already gone in memory.
  let unsavedSleepStop: symbol | undefined;
  const unsavedTaskStops = new Map<string, string>(); // notification ID -> conversation ID
  /**
   * Stop a conversation's turn (live or suspended) and pause an active goal.
   * Automated input already queued for it (a parent's message, a
   * finished subagent's or task's result, a wake) is dropped too: the turn's
   * end would otherwise start it again at once, unreported. The user's own
   * queued messages stay. Its running notice is cancelled: the caller stopped
   * it and gets this result, so no "stopped" notice follows.
   */
  const abortConversation = (convId: string): "aborted" | "paused" | "idle" => {
    // No turn callback will clear a task that recovery could not read.
    const idle = !convStore.isStreaming(convId) && !hasPendingDeferredChronoSleep(convId);
    let endedPending = false;
    for (const record of cancelRunningSubagentNotifications(convId)) {
      if (record.state === "running" && idle) {
        unsavedTaskStops.set(record.id, convId);
        endedPending = true;
      }
      if ((record.state === "held" || idle) && record.trackAsSubagent) track(record.parentConvId, convId, false);
    }
    // Delivery can be suspended during an unwind. Those entries still exist on disk.
    discardAbortedInputs(convId);
    // Results of its own subagents that were ready but not yet delivered.
    for (const record of listPendingSubagentNotifications({ state: "ready" })) {
      if (record.parentConvId === convId) acknowledgeSubagentNotification(record.id);
    }
    const controller = convStore.getActiveJob(convId);
    const admitting = convStore.isStreamHandoffActive(convId);
    // Drop reports first. A parent's own Stop must not produce a stopped notice.
    deps.recordStreamStop?.(convId);
    if (!controller) convStore.clearStreamHandoff(convId);
    const pausing = convStore.getIndexedSummary(convId)?.goal?.status === "active";
    if (pausing) {
      convStore.updateGoalStatus(convId, "paused", { reason: "Interrupted. Resume explicitly to continue." });
      convStore.clearGoalContinuationAfterStream(convId);
      convStore.clearStreamHandoff(convId);
      server.sendToSubscribers(convId, { type: "goal_updated", convId, goal: convStore.getIndexedSummary(convId)?.goal ?? null });
      broadcastConversationUpdated(server, convId);
    }
    // A turn suspended in a long chrono sleep/wait has no job to abort.
    const endedSuspended = cancelSuspendedTurn(server, convId);
    if (endedSuspended) unsavedSleepStop = Symbol();
    controller?.abort();
    return controller || admitting || endedSuspended || endedPending ? "aborted" : pausing ? "paused" : "idle";
  };
  /**
   * Move subagents (and everything under them) under another parent. All
   * targets are checked before any moves. Their parent link, depth, Tasks
   * entries and unsent notices follow the new parent; the new parent, each
   * moved child that is mid-turn, and an old parent that did not ask are told.
   */
  const planReparent = (callerId: string, ids: string[], newParentId: string, completingTransfer = false) => {
    const caller = convStore.getPolicyMetadata(callerId);
    if (!caller) throw new Error(`Conversation ${callerId} not found`);
    const toId = newParentId.trim();
    const targets = [...new Set(ids.map(id => id.trim()))];
    if (targets.length === 0 || targets.some(id => !id)) throw new Error("reparent.conversations must list exact conversation IDs.");
    if (!toId) throw new Error("reparent.parent must be an exact conversation ID.");
    const newParent = convStore.getPolicyMetadata(toId);
    if (!newParent) throw new Error(`Conversation ${toId} not found`);
    const parentOf = (id: string) => convStore.getPolicyMetadata(id)?.subagentPolicy?.parentConversationId ?? null;
    // Explicit targets all become siblings, even if one used to be under another.
    const moving = new Set(targets);
    const childrenOf = new Map<string, string[]>();
    for (const summary of convStore.listAllSummaries()) {
      const parentLink = summary.parentConversationId;
      if (!parentLink || moving.has(summary.id)) continue;
      const list = childrenOf.get(parentLink) ?? [];
      list.push(summary.id);
      childrenOf.set(parentLink, list);
    }
    /** Every conversation below `id`, by level (level 0: its children). */
    const levelsBelow = (id: string): string[][] => {
      const levels: string[][] = [];
      const seen = new Set([id]);
      for (let level = childrenOf.get(id) ?? []; level.length > 0;) {
        const fresh = level.filter(child => !seen.has(child));
        if (fresh.length === 0) break;
        for (const child of fresh) seen.add(child);
        levels.push(fresh);
        level = fresh.flatMap(child => childrenOf.get(child) ?? []);
      }
      return levels;
    };
    const callerAncestors = new Set<string>();
    for (let id = parentOf(callerId); id && !callerAncestors.has(id); id = parentOf(id)) callerAncestors.add(id);
    const depthLimit = maxSubagentDepth();
    const newDepth = subagentDepth(newParent) + 1;
    const notices = listPendingSubagentNotifications();
    const transferFrom = new Map<string, string>();
    const receipts: string[] = [];
    let movedBefore = false;
    const plans: { id: string; from: string; below: string[][] }[] = [];
    for (const id of targets) {
      const target = convStore.getPolicyMetadata(id);
      if (!target) throw new Error(`Conversation ${id} not found`);
      if (id === callerId) throw new Error("Cannot reparent the conversation currently executing this tool.");
      if (callerAncestors.has(id)) throw new Error(`Cannot reparent ${id}: it is above you.`);
      const from = target.subagentPolicy?.parentConversationId;
      if (!from) throw new Error(`${id} is not a subagent; only subagents can be reparented.`);
      if (caller.subagentPolicy && from !== callerId) throw new Error("Subagents can only reparent their own direct children.");
      if (from === toId) throw new Error(`${id} is already a child of ${toId}.`);
      if (target.subagentPolicy?.reparented) movedBefore = true;
      // A failed acknowledgement can still have a receipt on either side
      // of a prior move. Check before changing the set of parents we read.
      for (const record of notices) {
        if (record.childConvId !== id) continue;
        if (record.transferTo && !(completingTransfer && record.transferTo === toId)) {
          throw new Error("A queued notice is already moving. Retry the move.");
        }
        if ((record.parentConvId === from || record.followsParent) && mayHaveBeenDelivered(record.id)) receipts.push(record.id);
        // An in-flight notice stays with its recipient. Otherwise a
        // queued edit must neither be discarded nor forwarded.
        if (record.parentConvId !== from || record.state !== "ready") continue;
        if (convStore.isSubagentNotificationInFlight(from, record.id)) continue;
        if (record.textFromQueue || hasEditedSubagentNotice(from, record.id, record.text)) {
          if (record.textFromQueue) throw new Error(`Cannot reparent ${id}. The original queued notice cannot be verified. Deliver or withdraw it in ${from} first.`);
          throw new Error(`Cannot reparent ${id}. Deliver or withdraw its edited queued notice in ${from} first.`);
        }
        if (deps.retargetNotifications) transferFrom.set(record.id, from);
      }
      const below = levelsBelow(id);
      if (toId === id || below.some(level => level.includes(toId))) {
        throw new Error(`Cannot move ${id} under ${toId}: ${toId === id ? "that is the same conversation" : `${toId} is one of its own subagents`}.`);
      }
      const deepest = newDepth + below.length;
      if (deepest > depthLimit) {
        throw new Error(`Moving ${id} under ${toId} would put ${below.length > 0 ? "its deepest subagent" : "it"} at depth ${deepest}, past the limit of ${depthLimit}.`);
      }
      plans.push({ id, from, below });
    }
    const running = plans.filter(plan => isSubagentActive(plan.from, plan.id)).length;
    if (running > 0 && getConversationActivityCounts(toId).subagentCount + running > MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT) {
      throw new Error(`Moving them would put ${toId} past the ${MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT}-subagent parent limit.`);
    }

    const required = [toId, ...plans.flatMap(({ id, below }) => [id, ...below.flat()])];
    const transfers = new Set<string>();
    if (transferFrom.size) for (const entry of convStore.listInternalQueuedMessages()) {
      if (entry.subagentNotificationId && transferFrom.get(entry.subagentNotificationId) === entry.convId) transfers.add(entry.id);
    }
    return { toId, plans, newDepth, depthLimit, required, receipts, movedBefore, transfers };
  };

  const reparent = async (callerId: string, ids: string[], newParentId: string, signal?: AbortSignal) => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let plan = planReparent(callerId, ids, newParentId);
    // Instructions and policy writes need the live conversations. Load them
    // before the first mutation and revalidate after yielding to other turns.
    const releases = plan.required.map(id => convStore.pinConversationCache(id));
    try {
      const pinned = new Set(plan.required);
      const revalidate = (completingTransfer = false) => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const next = planReparent(callerId, ids, newParentId, completingTransfer);
        if (next.plans.some((item, i) => item.from !== plan.plans[i]!.from) || next.receipts.length
          || next.required.some(id => !pinned.has(id) || convStore.needsAsyncLoad(id))) {
          throw new Error("Subagent tree changed while loading. Retry the move.");
        }
        return next;
      };
      const cold = plan.required.filter(convStore.needsAsyncLoad);
      if (cold.length || plan.receipts.length || plan.movedBefore) {
        await Promise.all([...cold.map(id => convStore.getAsync(id)), resolveUncertainNotifications(plan.receipts)]);
        // After A → B → C a file still naming A could no longer find B's
        // receipt. Save B's assignment or acknowledgement before leaving B.
        if (plan.movedBefore) {
          try { await pendingSubagentNotificationsStored(); }
          catch { throw new Error("Cannot reparent until notices from the previous move are saved. Retry after storage recovers."); }
        }
        plan = revalidate();
      }
      if (plan.transfers.size) return await transferQueuedNotices(plan.transfers, entries => prepareNoticeTransfer(entries, plan.toId), () => {
        const next = revalidate(true);
        if (next.transfers.size !== plan.transfers.size || [...next.transfers].some(id => !plan.transfers.has(id))) {
          throw new Error("Queued notices changed while saving. Retry the move.");
        }
        return () => applyReparent(callerId, next);
      });
      return applyReparent(callerId, plan);
    } finally {
      for (const release of releases) release();
    }
  };

  // Reserve each recipient's place before any announcement can yield.
  // A second move can change ownership immediately, but cannot tell a
  // parent a child left before its earlier arrival was queued.
  const announcing = new Map<string, Promise<void>>();
  const applyReparent = async (callerId: string, { toId, plans, newDepth, depthLimit }: ReturnType<typeof planReparent>) => {
    const instructions = convStore.getEffectiveSystemInstructions(toId) ?? "";
    const policies = new Map<string, Promise<void>>();
    let transferred = 0;
    const setPlace = (id: string, depth: number, moved?: { parentId: string }) => {
      const conv = convStore.get(id);
      const policy = conv?.subagentPolicy;
      if (!conv || !policy) return;
      conv.subagentMaxDepth = Math.max(0, depthLimit - depth);
      const { detached: _detached, ...kept } = policy;
      policies.set(id, convStore.saveMovedSubagentPolicy(id, moved
        // Adopted to report: a detached child reports to its new parent.
        ? { ...kept, parentConversationId: moved.parentId, depth, parentSystemInstructions: instructions, reparented: true }
        : { ...policy, depth }));
    };
    const touched = new Set<string>([toId]);
    for (const { id, from, below } of plans) {
      setPlace(id, newDepth, { parentId: toId });
      below.forEach((level, index) => { for (const child of level) setPlace(child, newDepth + 1 + index); });
      if (moveSubagentTask(id, from, toId)) touched.add(from);
      transferred += deps.retargetNotifications?.(id, from, toId, Math.max(0, depthLimit - newDepth)) ?? 0;
      touched.add(id);
    }
    const stored = Promise.allSettled([...policies.values(), ...(transferred ? [pendingSubagentNotificationsStored()] : [])]);
    for (const id of touched) broadcastConversationUpdated(server, id);

    const stateOf = (id: string) => {
      if (convStore.isStreaming(id)) return "working now";
      const pending = describeSubagentPendingWork(id);
      return pending.length > 0 ? `idle, waiting on ${pending.join(", ")}` : "idle";
    };
    const moved = plans.map(({ id, from }) => ({ id, from, state: stateOf(id) }));
    const list = (items: typeof moved, withState: boolean) =>
      items.map(item => `- ${conversationLabel(item.id)}${withState ? `: ${item.state}` : ""}`).join("\n");
    const by = conversationLabel(callerId);
    // The tree has moved. A refused announcement must not make the caller
    // repeat the move or prevent the remaining recipients from hearing it.
    const missed: string[] = [];
    // Keep this move's queue writes sequential. Each snapshot includes
    // earlier arrivals, so a refused insert could otherwise reject its peers.
    let announcements = Promise.resolve();
    const notify = (id: string, text: string) => {
      const prior = announcing.get(id);
      const queued: Promise<void> = announcements.then(async () => {
        if (prior) await prior;
        try {
          const recipient = convStore.getPolicyMetadata(id);
          if (!recipient) { missed.push(id); return; }
          await convStore.pushQueuedMessage(id, text, "next-turn", undefined, recipient.subagentMaxDepth ?? null,
            undefined, undefined, undefined, { kind: "exo_send", sourceId: callerId });
        } catch { missed.push(id); }
        finally { if (announcing.get(id) === queued) announcing.delete(id); }
      });
      announcing.set(id, queued);
      announcements = queued;
    };
    for (const item of moved) {
      // One mid-turn hears now; an idle one is told at its next turn (turn notice and Delegation section).
      if (convStore.isStreaming(item.id)) {
        notify(item.id, `[exo] ${by} moved you under another parent: your parent is now ${conversationLabel(toId)}, no longer exo:${item.from}. Report to it with exo message {conversation: \"parent\", text}.`);
      }
    }
    if (toId !== callerId) {
      notify(toId, `[exo] ${by} moved these subagents under you. Their reports now come to you; follow up with exo message, and exo status shows where each stands.\n${list(moved, true)}`);
    }
    const byOldParent = new Map<string, typeof moved>();
    for (const item of moved) {
      if (item.from === callerId || item.from === toId || !convStore.getPolicyMetadata(item.from)) continue;
      byOldParent.set(item.from, [...(byOldParent.get(item.from) ?? []), item]);
    }
    for (const [oldParentId, items] of byOldParent) {
      notify(oldParentId, `[exo] ${by} moved your subagents under ${conversationLabel(toId)}; they no longer report to you.\n${list(items, false)}`);
    }
    await announcements;
    const writes = await stored;
    const unsaved = [...policies.keys()].filter((_, i) => writes[i].status === "rejected");
    const warnings: string[] = [];
    if (unsaved.length) warnings.push(`The move took effect in memory, but changes to ${unsaved.join(", ")} could be lost on restart.`);
    if (writes[policies.size]?.status === "rejected") warnings.push("The new destination for pending reports could be lost on restart.");
    if (missed.length) warnings.push(`Could not notify ${missed.join(", ")} of the move.`);
    return {
      status: unsaved.length ? "moved_in_memory" : "moved",
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
      parent: toId,
      conversations: moved.map(item => ({ conversation_id: item.id, from: item.from, depth: newDepth, state: item.state })),
      note: toId === callerId
        ? "Their replies and reports now come to you."
        : missed.includes(toId) ? "Their replies and reports now go to the new parent."
        : "Their replies and reports now go to the new parent, which has been told.",
    };
  };

  const runtime: ExocortexToolRuntime = {
    async execute(input, parentId, signal, callerMaxDepth) {
      try {
        input = withoutDelivery(input);
        validateCommandArgs(exo.inputSchema, input, "exo");
        const spawning = input.subagent !== undefined;
        const actions = [input.subagent, input.message, input.status, input.abort, input.restart, input.reparent]
          .filter(value => value !== undefined).length;
        if (actions !== 1) throw new Error("Specify exactly one of subagent, message, status, abort, reparent, or restart.");
        if (!spawning && input.args !== undefined) throw new Error("args is only available with subagent.");
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const parent = parentId ? await convStore.getAsync(parentId) : undefined;
        // Stop can win while loading the caller, before any command has run.
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

        if (input.restart !== undefined) {
          if (!parentId || !parent) throw new Error("restart requires an active conversation.");
          if (callerMaxDepth === 0 || parent.subagentPolicy) throw new Error("Subagents cannot restart the daemon; ask the parent conversation.");
          const request = requestDaemonRestart(parentId, input.restart as string, deps.restart);
          return result({
            status: "scheduled",
            token: request.token,
            reason: request.reason,
            runs: "after this turn ends",
            note: "Finish this turn normally and do not request another restart. Other active conversations will be interrupted and replayed; this one will not. You will receive a notice once the new daemon has started.",
          });
        }

        if (input.status !== undefined) {
          const convId = (input.status as string).trim();
          if (!convId) throw new Error("status requires an exact conversation ID.");
          const summary = convStore.getSummary(convId);
          if (!summary) throw new Error(`Conversation ${convId} not found`);
          const streamingSince = convStore.getStreamingStartedAt(convId);
          const iso = (ms: number | undefined) => ms === undefined ? undefined : new Date(ms).toISOString();
          return result({
            conversation_id: convId,
            title: summary.title,
            status: summary.providerWaiting ? "waiting_for_connection" : summary.streaming ? "streaming" : "idle",
            ...(summary.streaming && streamingSince !== undefined ? { streaming_since: iso(streamingSince) } : {}),
            ...(convStore.getActiveBackgroundableToolName(convId) ? { active_tool: convStore.getActiveBackgroundableToolName(convId) } : {}),
            last_activity: iso(summary.updatedAt),
            message_count: summary.messageCount,
            model: summary.model,
            ...(summary.goal ? { goal: summary.goal.status } : {}),
            queued_messages: convStore.countQueuedMessages(convId),
            running_tasks: summary.tasks?.length ?? 0,
            ...(!summary.streaming && describeSubagentPendingWork(convId).length > 0 ? { waiting_on: describeSubagentPendingWork(convId) } : {}),
          });
        }

        if (input.reparent !== undefined) {
          if (!parentId || !parent) throw new Error("reparent requires an active conversation.");
          const request = input.reparent as { conversations: string[]; parent: string };
          return result(await reparent(parentId, request.conversations, request.parent, signal));
        }

        if (input.message !== undefined) {
          const message = input.message as { conversation: string; text: string };
          const named = message.conversation.trim();
          const text = message.text.trim();
          if (!named) throw new Error("message requires an exact conversation ID.");
          if (!text) throw new Error("message requires non-empty text.");
          if (!parentId || !parent) throw new Error("message requires an active conversation.");
          // "parent": the caller's own parent.
          if (named === "parent" && !parent.subagentPolicy?.parentConversationId) {
            throw new Error("You have no parent conversation: this is a top-level conversation. To reach the user, use send_user_message.");
          }
          const convId: string = named === "parent" ? parent.subagentPolicy!.parentConversationId! : named;
          if (convId === parentId) throw new Error("Cannot message the conversation currently executing this tool.");
          const target = convStore.getPolicyMetadata(convId);
          if (!target) throw new Error(`Conversation ${convId} not found`);
          const ownParentId = parent.subagentPolicy?.parentConversationId ?? null;
          const toOwnParent = parent.subagentPolicy != null && ownParentId === convId;
          const toOwnChild = target.subagentPolicy?.parentConversationId === parentId;
          // A subagent's peers: its siblings, and anyone in its project folder.
          const peer = parent.subagentPolicy && !toOwnParent && !toOwnChild
            ? peerRelation(parent, convId, target) : null;
          if (parent.subagentPolicy && !toOwnParent && !toOwnChild && !peer) {
            throw new Error(`Subagents can message only their parent${ownParentId ? ` (exo:${ownParentId})` : ""}, their own children, their siblings, and agents in their project folder.`);
          }
          // Always the next tool boundary: a message held to the turn's end
          // can sit for hours and go stale (owner, Dec 23 2026). A suspended
          // response has no active job, so the message wakes it.
          const targetStatus = convStore.isStreaming(convId) ? "streaming" : "idle";
          const automation: UserMessageAutomation = { kind: "exo_send", sourceId: parentId };
          // Answering a conversation that asked this one something (its turn reports to it).
          const replying = !toOwnParent && !toOwnChild && !peer && runningSubagentNotification(parentId, convId) !== null;
          if (toOwnParent || peer || replying) {
            // A report up or a note to a peer, labelled with its sender. It asks
            // for no reply: nothing reports the receiver's turn back to the
            // sender, so the two cannot ping-pong. An idle receiver starts a turn
            // from the queue; a busy one takes it at its next tool boundary.
            const header = peer ? peerMessageHeader(parentId, peer)
              : agentMessageHeader({
                from: parentId,
                title: convStore.getIndexedSummary(parentId)?.title,
                relation: toOwnParent ? "parent" : "reply",
                ...(toOwnParent ? { wokenBy: reportWokenBy(parent, convId) } : {}),
              });
            using report = prepareSubagentReport(parentId, convId);
            if (report.ready) {
              await report.ready;
              if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
              if (!report.current() || !convStore.hasConversation(parentId) || !convStore.hasConversation(convId)
                || (toOwnParent && convStore.getPolicyMetadata(parentId)?.subagentPolicy?.parentConversationId !== convId)) {
                throw new Error("The task or its recipient changed before sending. Check the current assignment.");
              }
            }
            const entry = await convStore.pushQueuedMessage(convId, `${header}\n\n${text}`, "next-turn", undefined, target.subagentMaxDepth ?? null,
              undefined, report.queueId, undefined, automation);
            // The child can finish before this write. Paying a held notice
            // removes the sweep's last chance to end its entry in Tasks.
            const dropped = report.sent();
            if (dropped.length && canFinishSubagentAdmission(parentId, undefined) && !hasPendingDeferredChronoSleep(parentId)) {
              for (const record of dropped) if (record.trackAsSubagent) track(record.parentConvId, parentId, false);
            }
            const whom = peer ? "it" : toOwnParent ? "your parent" : "it";
            return result({
              conversation_id: convId, status: "queued", queue_id: entry.id, target_status: targetStatus,
              delivers: targetStatus === "idle" ? `starts a turn in ${whom} now`
                : `at ${toOwnParent ? "your parent's" : "its"} next tool boundary`,
              note: "No reply is requested, and none comes back automatically.",
            });
          }
          markSubagentNotificationsReported(parentId, convId);
          if (targetStatus !== "idle") {
            // A busy conversation can be answering the owner. The model sees
            // the text, not automation.sourceId, and no idle ask starts here.
            const header = agentMessageHeader({
              from: parentId, title: convStore.getIndexedSummary(parentId)?.title, relation: "note",
            });
            const entry = await convStore.pushQueuedMessage(convId, `${header}\n\n${text}`, "next-turn", undefined, undefined, undefined,
              undefined, undefined, automation);
            return result({
              conversation_id: convId, status: "queued", queue_id: entry.id, target_status: targetStatus,
              delivers: "at the active turn's next tool boundary",
            });
          }
          // An idle conversation starts its turn now, as a subagent does, and
          // it answers the caller by message; the caller hears if that turn ends without one.
          if (!(deps.hasCredentials ?? hasConfiguredCredentials)(target.provider)) throw new Error(`Not authenticated for provider ${target.provider}`);
          const blocked = deps.cannotStart?.(target.provider);
          if (blocked) throw new Error(blocked);
          const ownChild = target.subagentPolicy?.parentConversationId === parentId;
          const startedAt = Date.now();
          const maxDepth = target.subagentMaxDepth ?? null;
          // A child suspended in a deferred chrono sleep still owes this caller
          // its task's result. This turn ends the sleep and continues that task,
          // so its outcome settles the existing notification.
          const sleeping = hasPendingDeferredChronoSleep(convId) ? runningSubagentNotification(convId, parentId) : null;
          // A follow-up notice names what woke the child, as a queued message's does.
          // Its reply answers this caller, so it reports even if the child is still working.
          // A conversation it doesn't parent learns who asks and how to answer; a child knows its parent.
          const prompt = ownChild ? text : `${askHeader(parentId)}\n\n${text}`;
          const resumedQuestion = sleeping?.contract === 2
            ? { id: sleeping.id, number: (sleeping.questionNumber ?? 0) + 1 } : undefined;
          if (!sleeping) deps.beginParentNotification?.({ convId: parentId }, convId, prompt, startedAt, maxDepth, ownChild,
            ownChild ? "your message" : undefined, true);
          const notificationId = runningSubagentNotificationId(convId);
          const title = convStore.subagentTaskTitle(convId) || "Subagent task";
          if (ownChild && !sleeping) track(parentId, convId, true, { title, startedAt });
          // A fresh task has its own replayable prompt. A sleeping task's
          // durable record still names the old one, so wait for the new
          // prompt's own receipt before acknowledging or opening its debt.
          const receipt = sleeping ? Promise.withResolvers<AssistantTurnOutcome | null>() : undefined;
          let committed = false;
          const confirm = () => {
            if (!receipt || committed) return;
            committed = true;
            receipt.resolve(null);
            if (resumedQuestion) recoverSubagentQuestion(resumedQuestion.id, resumedQuestion.number);
            if (runningSubagentNotification(convId, parentId)?.id !== notificationId) return;
            if (!resumedQuestion) markSubagentNotificationsAsked(convId, parentId);
            if (ownChild) track(parentId, convId, true, { title, startedAt });
          };
          let finished = false;
          const finish = (outcome: AssistantTurnOutcome) => {
            if (receipt && !committed) {
              if (outcome.ok) confirm();
              else {
                receipt.resolve(outcome);
                // Refusing the new question cannot fail the earlier sleep.
                if (hasPendingDeferredChronoSleep(convId) || runningSubagentNotificationId(convId) !== notificationId) return;
              }
            }
            // Settled by the turn itself; a queued successor may still be running or awaiting replay.
            if (outcome.suspended || outcome.notificationsSettled || finished || !canFinishSubagentAdmission(convId, notificationId)) return;
            finished = true;
            if (ownChild) track(parentId, convId, false);
            if (deps.completeParentNotification) deps.completeParentNotification(convId, outcome);
            else deps.notifyParent?.(parentId, convId, prompt, outcome);
          };
          // Admission is synchronous, so no other turn can start in between.
          let turn: Promise<AssistantTurnOutcome>;
          try { turn = deps.runTurn(convId, prompt, maxDepth, startedAt, automation, resumedQuestion, receipt && confirm); }
          catch (error) { turn = Promise.reject(error); }
          void turn.then(finish).catch(error => {
            log("error", `exo message to ${convId} failed: ${error instanceof Error ? error.message : String(error)}`);
            finish({ ok: false, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now(),
              error: error instanceof Error ? error.message : String(error) });
          });
          const refusal = receipt && await receipt.promise;
          if (refusal) {
            const failed = refusal.retryableAdmission;
            const message = failed ? "The message could not start a turn." : "Delivery is uncertain. Check the conversation before sending again.";
            return result({ conversation_id: convId, status: failed ? "refused" : "unconfirmed",
              error: refusal.error ? `${message} ${refusal.error}` : message }, true);
          }
          return result({
            conversation_id: convId, status: "delivered", target_status: "idle",
            delivers: ownChild
              ? "started a new turn now; it answers with a message to you, and you hear if it ends without one"
              : "started a new turn now; it is asked to answer with exo message, and you hear if it ends without one",
          });
        }

        if (!spawning) {
          const convId = (input.abort as string).trim();
          if (!convId) throw new Error("abort requires an exact conversation ID.");
          if (convId === parentId) throw new Error("Cannot abort the conversation currently executing this tool.");
          const target = convStore.getPolicyMetadata(convId);
          if (!target) throw new Error(`Conversation ${convId} not found`);
          if (parent?.subagentPolicy && target.subagentPolicy?.parentConversationId !== parentId) {
            throw new Error("Subagents can only abort their own direct children.");
          }
          // The target's running subagents (and theirs) go with it, deepest
          // first, so none outlives it to report into an aborted conversation.
          const descendants = activeSubagentDescendants(convId, id => convStore.getPolicyMetadata(id)?.subagentPolicy?.parentConversationId);
          for (const descendant of [...descendants].reverse()) abortConversation(descendant);
          const status = abortConversation(convId);
          const sleepStop = unsavedSleepStop;
          // Signal the whole tree before waiting. A successful abort must not
          // leave any of its queued work, reports or sleepers to start it again.
          try {
            deps.cancelDeferredTaskReplays?.(unsavedTaskStops);
            unsavedTaskStops.clear();
            await Promise.all([
              convStore.queuedChangesStored(), pendingSubagentNotificationsStored(),
              diskSettled(liveTurnsPath(), refreshRestartRecoverableJobs),
              sleepStop && chronoSaved({ retryFailed: true }),
            ]);
            if (sleepStop === unsavedSleepStop) unsavedSleepStop = undefined;
          } catch (error) {
            throw new Error(`Stop requested, but could not save it for restart: ${error instanceof Error ? error.message : String(error)}`);
          }
          return result({
            conversation_id: convId, status,
            ...(descendants.length > 0 ? { aborted_subagents: descendants } : {}),
          });
        }

        if (!parentId || !parent) throw new Error("subagent requires an active parent conversation.");
        // A subagent's limit is its stored depth; a numeric turn budget only restricts top-level turns.
        if (!parent.subagentPolicy && callerMaxDepth === 0) throw new Error("This turn cannot delegate.");
        const parentDepth = subagentDepth(parent);
        const depthLimit = maxSubagentDepth();
        if (parentDepth >= depthLimit) {
          throw new Error(`Subagent depth limit reached: you are a subagent at depth ${parentDepth} of ${depthLimit} and cannot start subagents. Do the work yourself.`);
        }
        const childDepth = parentDepth + 1;
        const childBudget = depthLimit - childDepth;
        const prompt = (input.subagent as string).trim();
        if (!prompt) throw new Error("subagent requires a non-empty prompt.");
        const args = (input.args ?? {}) as { detach?: boolean; model?: string; effort?: EffortLevel; folder?: string; title?: string };
        const folderPath = parseSubagentFolder(args.folder);
        const chosenTitle = args.title === undefined ? undefined : args.title.replace(/\s+/g, " ").trim().slice(0, 80);
        if (chosenTitle === "") throw new Error("title must not be empty.");
        const { provider, model, effort, fastMode } = resolveSubagentModel(parent.provider, args.model, args.effort);
        if (!(deps.hasCredentials ?? hasConfiguredCredentials)(provider)) throw new Error(`Not authenticated for provider ${provider}`);
        const blocked = deps.cannotStart?.(provider);
        if (blocked) throw new Error(blocked);
        if (getConversationActivityCounts(parentId).subagentCount >= MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT) {
          throw new Error(`Already at the ${MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT}-subagent parent limit.`);
        }
        if (getActiveSubagentCount() >= MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL) {
          throw new Error(`Already at the ${MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL}-subagent daemon limit.`);
        }
        const folderIds = ensureFolderPath(folderPath);
        const convId = convStore.generateId();
        const title = chosenTitle ?? prompt.replace(/\s+/g, " ").split(" ").slice(0, 6).join(" ").slice(0, 60);
        // The six-word title names the conversation; the parent's Tasks entry shows more of the prompt.
        const taskLabel = subagentTaskLabel(prompt);
        // Read the parent before the child exists: touching the parent prunes
        // the cache, and a full cache would evict the new child mid-setup.
        const parentSystemInstructions = convStore.getEffectiveSystemInstructions(parentId) ?? "";
        const child = convStore.create(convId, provider, model, title, effort, fastMode, folderIds.at(-1) ?? null);
        const unpinChild = convStore.pinConversationCache(convId);
        try {
          child.subagentMaxDepth = childBudget;
          convStore.setSubagentPolicy(convId, {
            parentConversationId: parentId,
            // Storage compatibility only; capabilities are no longer parent-selected.
            allowEdits: true,
            parentSystemInstructions,
            depth: childDepth,
            ...(args.detach === true ? { detached: true } : {}),
            taskLabel,
          });
          broadcastConversationUpdated(server, convId);
        } finally {
          unpinChild();
        }
        // The row itself arrived with conversation_updated; the folders may be new.
        if (folderIds.length > 0) broadcastFolderUpserts(server, new Set(folderIds));
        const startedAt = Date.now();
        const notify = args.detach !== true;
        if (notify) deps.beginParentNotification?.({ convId: parentId }, convId, prompt, startedAt, childBudget, true);
        const notificationId = runningSubagentNotificationId(convId);
        track(parentId, convId, true, { title: taskLabel, startedAt });
        let finished = false;
        const finish = (outcome: AssistantTurnOutcome) => {
          // Settled by the turn itself; a queued successor may still be running or awaiting replay.
          if (outcome.suspended || outcome.notificationsSettled || finished || !canFinishSubagentAdmission(convId, notificationId)) return;
          finished = true;
          // A move during admission also moves the Tasks entry. Detached
          // spawns have no notification finalizer to clear it for us.
          track(getSubagentParentConversationId(convId) ?? parentId, convId, false);
          if (notify) {
            if (deps.completeParentNotification) deps.completeParentNotification(convId, outcome);
            else deps.notifyParent?.(parentId, convId, prompt, outcome);
          }
        };
        // Promise wrapper also handles a synchronously throwing startup hook.
        void Promise.resolve().then(() => deps.runTurn(convId, prompt, childBudget, startedAt, {
          kind: "exo_send", sourceId: parentId,
        })).then(finish).catch(error => {
          log("error", `exo subagent ${convId} failed: ${error instanceof Error ? error.message : String(error)}`);
          finish({ ok: false, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now(),
            error: error instanceof Error ? error.message : String(error) });
        });
        return result({
          conversation_id: convId, status: "running", provider, model, effort,
          ...(fastMode ? { fast_mode: true } : {}), notify_parent: notify,
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        return result({ error: error instanceof Error ? error.message : String(error) }, true);
      }
    },
  };
  runtimeByServer.set(server, runtime);
  return runtime;
}
