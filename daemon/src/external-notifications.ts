import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import type {
  ExternalIntegrationSummary,
  ExternalNotificationDelivery,
} from "@exocortex/shared/messages";
import type {
  ExternalNotificationJsonValue,
  ExternalNotificationSoftWake,
  ExternalNotificationSource,
  ExternalNotificationSubscription,
} from "@exocortex/shared/protocol";
import { onConversationRemoved } from "./conversation-lifecycle";
import { diskSettled, flushDiskSync, removeFileSoon, writeFileSoon } from "./disk-queue";
import { log } from "./log";

// Keep the additive soft-wake fields on v1 so an older daemon can still load
// and preserve every legacy wake/inbox route during a downgrade.
const FILE_VERSION = 1;
const RECEIPTS_PER_SUBSCRIPTION = 200;
const MAX_ID_LENGTH = 300;
const MAX_LABEL_LENGTH = 300;
const MAX_NAME_LENGTH = 48;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_COMMAND_LENGTH = 100_000;
const MAX_HARD_WAKE_MESSAGE_LENGTH = 10_000;
const MAX_SOFT_WAKE_TIMEOUT_MS = 86_400_000;

type ChangedListener = (conversationIds: string[]) => void;
type RoutesChangedListener = () => void;

interface ExternalNotificationsFile {
  version: typeof FILE_VERSION;
  updatedAt: number;
  sources: ExternalNotificationSource[];
  subscriptions: ExternalNotificationSubscription[];
  receipts: Record<string, string[]>;
}

const sources = new Map<string, ExternalNotificationSource>();
const subscriptions = new Map<string, ExternalNotificationSubscription>();
const receipts = new Map<string, string[]>();
/** Sources that announced themselves during this daemon process. */
const activeSources = new Set<string>();
let loaded = false;
let changedListener: ChangedListener | null = null;
let routesChangedListener: RoutesChangedListener | null = null;
let persistenceFailureForTest: Error | null = null;

function sourceKey(toolName: string, sourceId: string): string {
  return `${toolName}\0${sourceId}`;
}

function cleanRequired(value: string, field: string, maxLength = MAX_ID_LENGTH): string {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean) throw new Error(`${field} is required`);
  if (clean.length > maxLength) throw new Error(`${field} is too long (max ${maxLength})`);
  if (/[\r\n\0]/.test(clean)) throw new Error(`${field} contains invalid control characters`);
  return clean;
}

function cleanOptional(value: string | undefined, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const clean = value.trim();
  if (!clean) return undefined;
  if (clean.length > maxLength) throw new Error(`${field} is too long (max ${maxLength})`);
  if (/\0/.test(clean)) throw new Error(`${field} contains invalid control characters`);
  return clean;
}

/** User-set display name; an empty or whitespace-only value means no name. */
function cleanName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("name must be a string");
  const clean = value.trim();
  if (!clean) return undefined;
  if (clean.length > MAX_NAME_LENGTH) throw new Error(`name is too long (max ${MAX_NAME_LENGTH})`);
  if (/[\r\n\0]/.test(clean)) throw new Error("name contains invalid control characters");
  return clean;
}

function normalizeDelivery(value: unknown): ExternalNotificationDelivery {
  if (value === undefined || value === "wake") return "wake";
  if (value === "inbox") return "inbox";
  if (value === "soft") return "soft";
  throw new Error("delivery must be wake, inbox, or soft");
}

function cleanMultilineRequired(value: unknown, field: string, maxLength: number): string {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean) throw new Error(`${field} is required`);
  if (clean.length > maxLength) throw new Error(`${field} is too long (max ${maxLength})`);
  if (/\0/.test(clean)) throw new Error(`${field} contains invalid control characters`);
  return clean;
}

function normalizeSoftWake(value: unknown, delivery: ExternalNotificationDelivery): ExternalNotificationSoftWake | undefined {
  if (delivery !== "soft") {
    if (value !== undefined) throw new Error("softWake is only valid when delivery is soft");
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("softWake is required when delivery is soft");
  }

  const raw = value as Partial<ExternalNotificationSoftWake>;
  const command = cleanMultilineRequired(raw.command, "softWake.command", MAX_COMMAND_LENGTH);
  const timeoutMs = Number(raw.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_SOFT_WAKE_TIMEOUT_MS) {
    throw new Error("softWake.timeoutMs must be greater than zero and no more than 86400000");
  }

  let hardWake: ExternalNotificationSoftWake["hardWake"];
  if (raw.hardWake !== undefined) {
    if (!raw.hardWake || typeof raw.hardWake !== "object" || Array.isArray(raw.hardWake)) {
      throw new Error("softWake.hardWake must be an object");
    }
    const when = raw.hardWake.when ?? "failure";
    if (when !== "failure" && when !== "always") throw new Error("softWake.hardWake.when must be failure or always");
    hardWake = {
      when,
      message: cleanMultilineRequired(
        raw.hardWake.message || "Handle the external notification selected by this subscription command.",
        "softWake.hardWake.message",
        MAX_HARD_WAKE_MESSAGE_LENGTH,
      ),
      includeOutput: raw.hardWake.includeOutput === true,
    };
  }

  return {
    command,
    timeoutMs: Math.round(timeoutMs),
    ...(hardWake ? { hardWake } : {}),
  };
}

function cloneSource(source: ExternalNotificationSource): ExternalNotificationSource {
  return { ...source };
}

function cloneSubscription(subscription: ExternalNotificationSubscription): ExternalNotificationSubscription {
  return {
    ...subscription,
    ...(subscription.softWake ? {
      softWake: {
        ...subscription.softWake,
        ...(subscription.softWake.hardWake ? { hardWake: { ...subscription.softWake.hardWake } } : {}),
      },
    } : {}),
  };
}

export function externalNotificationsPath(): string {
  return join(dataDir(), "external-notifications.json");
}

function normalizeSource(raw: unknown): ExternalNotificationSource | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ExternalNotificationSource>;
  try {
    const toolName = cleanRequired(value.toolName ?? "", "toolName");
    const id = cleanRequired(value.id ?? "", "source.id");
    const label = cleanRequired(value.label ?? "", "source.label", MAX_LABEL_LENGTH);
    const description = cleanOptional(value.description, "source.description", MAX_DESCRIPTION_LENGTH);
    const registeredAt = Number.isFinite(value.registeredAt) ? Number(value.registeredAt) : Date.now();
    return { toolName, id, label, ...(description ? { description } : {}), registeredAt, ...(value.persistent === true ? { persistent: true } : {}) };
  } catch {
    return null;
  }
}

function normalizeSubscription(raw: unknown): ExternalNotificationSubscription | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ExternalNotificationSubscription>;
  try {
    const id = cleanRequired(value.id ?? "", "subscription.id");
    const toolName = cleanRequired(value.toolName ?? "", "toolName");
    const sourceId = cleanRequired(value.sourceId ?? "", "sourceId");
    const sourceLabel = cleanRequired(value.sourceLabel ?? "", "sourceLabel", MAX_LABEL_LENGTH);
    const sourceDescription = cleanOptional(value.sourceDescription, "sourceDescription", MAX_DESCRIPTION_LENGTH);
    // A bad display name must not drop the route it labels.
    let name: string | undefined;
    try { name = cleanName(value.name); } catch { name = undefined; }
    const convId = cleanRequired(value.convId ?? "", "convId");
    const delivery = normalizeDelivery(value.delivery);
    const softWake = normalizeSoftWake(value.softWake, delivery);
    const enabled = value.enabled !== false;
    const createdAt = Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now();
    const updatedAt = Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : createdAt;
    return {
      id,
      toolName,
      sourceId,
      sourceLabel,
      ...(sourceDescription ? { sourceDescription } : {}),
      ...(name ? { name } : {}),
      convId,
      delivery,
      ...(softWake ? { softWake } : {}),
      enabled,
      createdAt,
      updatedAt,
    };
  } catch {
    return null;
  }
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  sources.clear();
  subscriptions.clear();
  receipts.clear();
  const path = externalNotificationsPath();
  flushDiskSync(path);
  if (!existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<Omit<ExternalNotificationsFile, "version">> & { version?: number };
    if (parsed.version !== FILE_VERSION) throw new Error(`unsupported version ${String(parsed.version)}`);
    for (const raw of parsed.sources ?? []) {
      const source = normalizeSource(raw);
      if (!source) continue;
      sources.set(sourceKey(source.toolName, source.id), source);
      // No process announces it after a restart: it stays live.
      if (source.persistent) activeSources.add(sourceKey(source.toolName, source.id));
    }
    for (const raw of parsed.subscriptions ?? []) {
      const subscription = normalizeSubscription(raw);
      if (subscription) subscriptions.set(subscription.id, subscription);
    }
    if (parsed.receipts && typeof parsed.receipts === "object") {
      for (const [subscriptionId, eventIds] of Object.entries(parsed.receipts)) {
        if (!subscriptions.has(subscriptionId) || !Array.isArray(eventIds)) continue;
        const clean = eventIds
          .filter((eventId): eventId is string => typeof eventId === "string" && eventId.length > 0 && eventId.length <= MAX_ID_LENGTH)
          .slice(-RECEIPTS_PER_SUBSCRIPTION);
        if (clean.length > 0) receipts.set(subscriptionId, [...new Set(clean)]);
      }
    }
  } catch (error) {
    log("error", `external notifications: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let writeError: unknown = null;

function fileContent(): string {
  if (persistenceFailureForTest) throw persistenceFailureForTest;
  const file: ExternalNotificationsFile = {
    version: FILE_VERSION,
    updatedAt: Date.now(),
    sources: [...sources.values()],
    subscriptions: [...subscriptions.values()],
    receipts: Object.fromEntries(receipts),
  };
  return JSON.stringify(file, null, 2) + "\n";
}

function saveSoon(): void {
  ensureLoaded();
  writeError = null;
  const onError = (error: unknown) => {
    writeError = error;
    log("error", `external notifications: could not save: ${error instanceof Error ? error.message : String(error)}`);
  };
  if (sources.size === 0 && subscriptions.size === 0) removeFileSoon(externalNotificationsPath(), onError);
  else writeFileSoon(externalNotificationsPath(), fileContent, { mode: 0o600, onError });
}

/** Resolves once every change so far is saved, rejects when it could not be. */
export function externalNotificationsSaved(): Promise<void> { return diskSettled(externalNotificationsPath()); }

/** For routes, which are changed rarely and by hand: a change that cannot be saved is not made. */
function save(): void {
  saveSoon();
  flushDiskSync(externalNotificationsPath());
  if (writeError) throw writeError;
}

function mutateRegistryDurably<T>(mutation: () => T): T {
  ensureLoaded();
  const sourceSnapshot = new Map(sources);
  const subscriptionSnapshot = new Map(subscriptions);
  const receiptSnapshot = new Map([...receipts].map(([id, eventIds]) => [id, [...eventIds]]));
  const activeSourceSnapshot = new Set(activeSources);
  try {
    const result = mutation();
    save();
    return result;
  } catch (error) {
    sources.clear();
    for (const [key, source] of sourceSnapshot) sources.set(key, source);
    subscriptions.clear();
    for (const [id, subscription] of subscriptionSnapshot) subscriptions.set(id, subscription);
    receipts.clear();
    for (const [id, eventIds] of receiptSnapshot) receipts.set(id, eventIds);
    activeSources.clear();
    for (const key of activeSourceSnapshot) activeSources.add(key);
    throw error;
  }
}

function notifyChanged(conversationIds: Iterable<string>): void {
  const unique = [...new Set(conversationIds)].filter(Boolean);
  if (unique.length > 0) changedListener?.(unique);
  routesChangedListener?.();
}

export function setExternalNotificationsChangedListener(listener: ChangedListener | null): void {
  changedListener = listener;
}

export function setExternalNotificationRoutesChangedListener(listener: RoutesChangedListener | null): void {
  routesChangedListener = listener;
}

export function registerExternalNotificationSource(input: {
  toolName: string;
  id: string;
  label: string;
  description?: string;
  persistent?: boolean;
}): ExternalNotificationSource {
  ensureLoaded();
  const toolName = cleanRequired(input.toolName, "toolName");
  const id = cleanRequired(input.id, "source.id");
  const label = cleanRequired(input.label, "source.label", MAX_LABEL_LENGTH);
  const description = cleanOptional(input.description, "source.description", MAX_DESCRIPTION_LENGTH);
  const key = sourceKey(toolName, id);
  const previous = sources.get(key);
  const source: ExternalNotificationSource = {
    toolName,
    id,
    label,
    ...(description ? { description } : {}),
    registeredAt: Date.now(),
    ...(input.persistent === true ? { persistent: true } : {}),
  };
  const affected: string[] = [];
  const changed = !previous || previous.label !== label || previous.description !== description || previous.persistent !== source.persistent;
  const apply = () => {
    sources.set(key, source);
    activeSources.add(key);
    for (const [subscriptionId, subscription] of subscriptions) {
      if (subscription.toolName !== toolName || subscription.sourceId !== id) continue;
      affected.push(subscription.convId);
      if (subscription.sourceLabel !== label || subscription.sourceDescription !== description) {
        subscriptions.set(subscriptionId, {
          ...subscription,
          sourceLabel: label,
          ...(description ? { sourceDescription: description } : { sourceDescription: undefined }),
          updatedAt: Date.now(),
        });
      }
    }
  };
  // Tools announce their sources again at every start: only the time is new then.
  if (!changed && ![...subscriptions.values()].some(subscription => subscription.toolName === toolName && subscription.sourceId === id
      && (subscription.sourceLabel !== label || subscription.sourceDescription !== description))) apply();
  else mutateRegistryDurably(apply);
  if (changed || affected.length > 0) notifyChanged(affected);
  return cloneSource(source);
}

export function listExternalNotificationSources(toolName?: string): ExternalNotificationSource[] {
  ensureLoaded();
  const normalizedTool = toolName?.trim();
  return [...sources.values()]
    .filter(source => !normalizedTool || source.toolName === normalizedTool)
    .sort((a, b) => a.toolName.localeCompare(b.toolName) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id))
    .map(cloneSource);
}

export function isExternalNotificationSourceActive(toolName: string, sourceId: string): boolean {
  ensureLoaded();
  return activeSources.has(sourceKey(toolName, sourceId));
}

export function setExternalNotificationToolOnline(toolName: string, online: boolean): void {
  ensureLoaded();
  const cleanTool = toolName.trim();
  if (!cleanTool) return;
  // A process spawn alone does not prove which dynamic account/source is
  // online. The listener must announce its exact source after startup. A stop
  // does prove that every source hosted by this supervised tool is offline.
  if (online) return;
  let changed = false;
  for (const key of activeSources) {
    if (!key.startsWith(`${cleanTool}\0`)) continue;
    activeSources.delete(key);
    changed = true;
  }
  if (changed) {
    notifyChanged([...subscriptions.values()].filter(subscription => subscription.toolName === cleanTool).map(subscription => subscription.convId));
  }
}

export function subscribeExternalNotification(input: {
  toolName: string;
  sourceId: string;
  sourceLabel?: string;
  sourceDescription?: string;
  name?: string;
  convId: string;
  delivery?: ExternalNotificationDelivery;
  softWake?: ExternalNotificationSoftWake;
}): ExternalNotificationSubscription {
  ensureLoaded();
  const toolName = cleanRequired(input.toolName, "toolName");
  const sourceId = cleanRequired(input.sourceId, "sourceId");
  const convId = cleanRequired(input.convId, "convId");
  const source = sources.get(sourceKey(toolName, sourceId));
  const sourceLabel = cleanOptional(input.sourceLabel, "sourceLabel", MAX_LABEL_LENGTH) ?? source?.label;
  if (!sourceLabel) throw new Error(`External notification source not registered: ${toolName}/${sourceId}; sourceLabel is required for migration`);
  const sourceDescription = cleanOptional(input.sourceDescription, "sourceDescription", MAX_DESCRIPTION_LENGTH) ?? source?.description;
  const name = cleanName(input.name);
  const delivery = normalizeDelivery(input.delivery);
  const softWake = normalizeSoftWake(input.softWake, delivery);
  const existing = [...subscriptions.values()].find(candidate =>
    candidate.toolName === toolName && candidate.sourceId === sourceId && candidate.convId === convId
  );
  const now = Date.now();
  const subscription: ExternalNotificationSubscription = existing ? {
    ...existing,
    sourceLabel,
    ...(sourceDescription ? { sourceDescription } : { sourceDescription: undefined }),
    // Tools re-subscribe without a name; keep the one the user chose.
    ...(name ? { name } : {}),
    delivery,
    ...(softWake ? { softWake } : { softWake: undefined }),
    enabled: true,
    updatedAt: now,
  } : {
    id: randomUUID(),
    toolName,
    sourceId,
    sourceLabel,
    ...(sourceDescription ? { sourceDescription } : {}),
    ...(name ? { name } : {}),
    convId,
    delivery,
    ...(softWake ? { softWake } : {}),
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
  mutateRegistryDurably(() => subscriptions.set(subscription.id, subscription));
  notifyChanged([convId]);
  return cloneSubscription(subscription);
}

export interface ExternalNotificationSubscriptionFilter {
  toolName?: string;
  sourceId?: string;
  convId?: string;
}

export function listExternalNotificationSubscriptions(filter: ExternalNotificationSubscriptionFilter = {}): ExternalNotificationSubscription[] {
  ensureLoaded();
  return [...subscriptions.values()]
    .filter(subscription => !filter.toolName || subscription.toolName === filter.toolName)
    .filter(subscription => !filter.sourceId || subscription.sourceId === filter.sourceId)
    .filter(subscription => !filter.convId || subscription.convId === filter.convId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(cloneSubscription);
}

export function unsubscribeExternalNotification(input: ExternalNotificationSubscriptionFilter & { subscriptionId?: string }): number {
  ensureLoaded();
  const subscriptionId = input.subscriptionId?.trim();
  if (!subscriptionId && !input.toolName && !input.sourceId && !input.convId) {
    throw new Error("subscriptionId or at least one subscription filter is required");
  }
  const removedConvIds: string[] = [];
  const matching = [...subscriptions].filter(([id, subscription]) => {
    if (subscriptionId && id !== subscriptionId) return false;
    if (input.toolName && subscription.toolName !== input.toolName) return false;
    if (input.sourceId && subscription.sourceId !== input.sourceId) return false;
    if (input.convId && subscription.convId !== input.convId) return false;
    return true;
  });
  for (const [, subscription] of matching) removedConvIds.push(subscription.convId);
  if (removedConvIds.length > 0) {
    mutateRegistryDurably(() => {
      for (const [id] of matching) {
        subscriptions.delete(id);
        receipts.delete(id);
      }
    });
    notifyChanged(removedConvIds);
  }
  return removedConvIds.length;
}

/** Remove crash-window/stale routes whose target conversation no longer exists. */
export function pruneExternalNotificationSubscriptions(validConversationIds: ReadonlySet<string>): number {
  ensureLoaded();
  const stale = [...subscriptions.values()].filter(subscription => !validConversationIds.has(subscription.convId));
  if (stale.length === 0) return 0;
  mutateRegistryDurably(() => {
    for (const subscription of stale) {
      subscriptions.delete(subscription.id);
      receipts.delete(subscription.id);
    }
  });
  return stale.length;
}

export function updateExternalNotificationSubscription(
  subscriptionId: string,
  patch: { delivery?: ExternalNotificationDelivery; softWake?: ExternalNotificationSoftWake; enabled?: boolean; name?: string },
): ExternalNotificationSubscription {
  ensureLoaded();
  const id = cleanRequired(subscriptionId, "subscriptionId");
  const existing = subscriptions.get(id);
  if (!existing) throw new Error(`External notification subscription not found: ${id}`);
  if (patch.delivery === undefined && patch.softWake === undefined && patch.enabled === undefined && patch.name === undefined) {
    throw new Error("delivery, softWake, enabled, or name is required");
  }
  const name = patch.name === undefined ? existing.name : cleanName(patch.name);
  const delivery = patch.delivery === undefined ? existing.delivery : normalizeDelivery(patch.delivery);
  const softWake = normalizeSoftWake(
    patch.softWake ?? (delivery === "soft" && existing.delivery === "soft" ? existing.softWake : undefined),
    delivery,
  );
  const updated: ExternalNotificationSubscription = {
    ...existing,
    delivery,
    ...(softWake ? { softWake } : { softWake: undefined }),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(name ? { name } : { name: undefined }),
    updatedAt: Date.now(),
  };
  mutateRegistryDurably(() => subscriptions.set(id, updated));
  notifyChanged([updated.convId]);
  return cloneSubscription(updated);
}

export function getConversationExternalIntegrations(convId: string): ExternalIntegrationSummary[] {
  return listExternalNotificationSubscriptions({ convId }).map(integrationSummary);
}

/** Every conversation's integrations at once; conversations without any are absent. */
export function externalIntegrationsByConversation(): Map<string, ExternalIntegrationSummary[]> {
  const byConversation = new Map<string, ExternalIntegrationSummary[]>();
  for (const subscription of listExternalNotificationSubscriptions()) {
    const summaries = byConversation.get(subscription.convId);
    if (summaries) summaries.push(integrationSummary(subscription));
    else byConversation.set(subscription.convId, [integrationSummary(subscription)]);
  }
  return byConversation;
}

function integrationSummary(subscription: ExternalNotificationSubscription): ExternalIntegrationSummary {
  const online = activeSources.has(sourceKey(subscription.toolName, subscription.sourceId));
  return {
    id: subscription.id,
    toolName: subscription.toolName,
    sourceId: subscription.sourceId,
    label: subscription.name ?? subscription.sourceLabel,
    ...(subscription.name ? { sourceLabel: subscription.sourceLabel } : {}),
    ...(subscription.sourceDescription ? { description: subscription.sourceDescription } : {}),
    delivery: subscription.delivery,
    status: !subscription.enabled ? "disabled" : online ? "active" : "offline",
    createdAt: subscription.createdAt,
  };
}

export function hasExternalNotificationReceipt(subscriptionId: string, eventId: string): boolean {
  ensureLoaded();
  const cleanEvent = cleanRequired(eventId, "eventId");
  return receipts.get(subscriptionId)?.includes(cleanEvent) ?? false;
}

/** The event has been delivered. Stored once externalNotificationsSaved resolves: answer its publisher after that. */
export function recordExternalNotificationReceipt(subscriptionId: string, eventId: string): void {
  ensureLoaded();
  if (!subscriptions.has(subscriptionId)) return;
  const cleanEvent = cleanRequired(eventId, "eventId");
  const current = receipts.get(subscriptionId) ?? [];
  if (current.includes(cleanEvent)) return;
  receipts.set(subscriptionId, [...current, cleanEvent].slice(-RECEIPTS_PER_SUBSCRIPTION));
  saveSoon();
}

export function buildExternalNotificationEnvelope(
  subscription: Pick<ExternalNotificationSubscription, "toolName" | "sourceId" | "sourceLabel">,
  event: { eventId: string; text: string; occurredAt?: number; data?: ExternalNotificationJsonValue },
): string {
  const data = event.data && typeof event.data === "object" && !Array.isArray(event.data)
    ? event.data as Record<string, ExternalNotificationJsonValue>
    : null;
  const knownToolNames: Record<string, string> = {
    discord: "Discord",
    whatsapp: "WhatsApp",
    twitter: "Twitter",
  };
  const toolName = knownToolNames[subscription.toolName]
    || (subscription.toolName
      ? subscription.toolName[0].toUpperCase() + subscription.toolName.slice(1)
      : "External");
  const accountAlias = typeof data?.accountAlias === "string" && data.accountAlias.trim()
    ? `/${data.accountAlias.trim()}`
    : "";
  const kind = typeof data?.kind === "string" ? data.kind : "";
  const kindLabel: Record<string, string> = {
    server_mention: "@mention",
    dm: "DM",
    group_dm: "group DM",
    call: "call",
    incoming_message: "message",
    owner_ai_command: "owner /ai",
  };
  const discriminator = kindLabel[kind] || (kind ? kind.replaceAll("_", " ") : subscription.sourceId);
  return [
    `[notification] ${toolName}${accountAlias}${discriminator ? ` · ${discriminator}` : ""}`,
    event.text.trim(),
  ].join("\n");
}

export function resetExternalNotificationsForTest(): void {
  sources.clear();
  subscriptions.clear();
  receipts.clear();
  activeSources.clear();
  loaded = true;
  changedListener = null;
  routesChangedListener = null;
  persistenceFailureForTest = null;
  removeFileSoon(externalNotificationsPath());
  flushDiskSync(externalNotificationsPath());
}

/** Drop in-memory state so the next access reloads the persisted file. */
export function reloadExternalNotificationsForTest(): void {
  activeSources.clear();
  loaded = false;
}

export function setExternalNotificationPersistenceFailureForTest(error: Error | null): void {
  persistenceFailureForTest = error;
}

onConversationRemoved((conversationId) => {
  try {
    unsubscribeExternalNotification({ convId: conversationId });
  } catch (error) {
    log("warn", `external notifications: failed to remove routes for deleted conversation ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
  }
});
