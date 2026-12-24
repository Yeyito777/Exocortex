/**
 * App conversations (docs/app-api.md): what makes a conversation an app's.
 *
 * Each app conversation has a record: its app, lifetime, system prompt,
 * built-in and app tools, and working directory. Records of saved and
 * temporary conversations persist in a small file beside the conversation
 * store (`app-conversations.json` in the instance's data directory), so
 * ordinary conversations keep exactly their storage; ephemeral ones live only
 * here, in memory. The conversation store asks this module which
 * conversations are hidden (temporary and ephemeral) and which are never
 * written (ephemeral). Kept free of heavy imports so the store can use it.
 */

import { existsSync, linkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import type { AppLifetime, AppRouteSpec, AppSandboxSpec, AppSystemBase, AppToolDef } from "@exocortex/shared/app-api";
import type { TurnResultEvent } from "@exocortex/shared/protocol";
import { flushDiskSync, writeFileSoon, writeFileStored } from "./disk-queue";
import { log } from "./log";

export interface AppConversationRecord {
  convId: string;
  app: string;
  lifetime: AppLifetime;
  createdAt: number;
  /** Last command naming it or turn end; temporary ones expire `idleTtlMs` after it. */
  lastActivityAt: number;
  /** temporary only. */
  idleTtlMs?: number;
  system: { text: string; base: AppSystemBase };
  /** App-supplied working directory: never created, moved or deleted by the daemon. */
  cwd?: string;
  /** Daemon-created temporary working directory of an ephemeral conversation without `cwd`. */
  ephemeralWorkspace?: string;
  /** Neutral built-in tool names as requested ("all" = what an ordinary conversation gets). */
  builtin: string[] | "all";
  appTools: AppToolDef[];
  /** The most recent turn_result (without reqId), for an owner attaching after its turn ended. */
  lastTurnResult?: TurnResultEvent;
  /** How its Claude turns may be billed; absent: as an ordinary conversation. */
  route?: AppRouteSpec;
  /** Its tool sandbox (app-sandbox.ts); absent: tools run unconfined. */
  sandbox?: AppSandboxSpec;
  /** An app_run's ephemeral conversation (without `keep`): ends when its turn does. */
  endAfterTurn?: boolean;
}

/**
 * An app gives most of its conversations the same system prompt and tools:
 * `shared` holds each of those once and a record its place in it. (Version 1
 * had them in every record.)
 */
interface RegistryFile {
  version: 2;
  shared: unknown[];
  conversations: Record<string, Omit<AppConversationRecord, "system" | "appTools"> & { system: number; appTools: number }>;
}

const records = new Map<string, AppConversationRecord>();
/** The systems and app tools of the records on disk by their JSON, so that equal ones are one object. */
const common = new Map<string, object>();
let fileOverride: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const SAVE_DEBOUNCE_MS = 1_000;

export function appRegistryPath(): string {
  return fileOverride ?? join(dataDir(), "app-conversations.json");
}

/** Tests point the registry at a scratch file. */
export function setAppRegistryPathForTests(path: string | null): void {
  fileOverride = path;
}

/** Forget every record (tests). */
export function resetAppRegistryForTests(): void {
  flushDiskSync(appRegistryPath());
  records.clear();
  common.clear();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

function isRecord(value: unknown): value is AppConversationRecord {
  const record = value as AppConversationRecord | null;
  return typeof record?.convId === "string" && typeof record.app === "string"
    && (record.lifetime === "saved" || record.lifetime === "temporary")
    && typeof record.createdAt === "number" && typeof record.lastActivityAt === "number"
    && typeof record.system?.text === "string" && typeof record.system.base === "string"
    && (record.builtin === "all" || Array.isArray(record.builtin)) && Array.isArray(record.appTools);
}

let ephemeralHandoff = true;

/** Whether ephemeral conversations go to the next daemon on a graceful restart (app-api.ts). */
export function ephemeralConversationsSurviveRestart(): boolean {
  return ephemeralHandoff;
}

export function setEphemeralConversationsSurviveRestart(enabled: boolean): void {
  ephemeralHandoff = enabled;
}

/** Read the saved and temporary records; ephemeral ones from an earlier daemon are gone with it. */
export function loadAppRegistry(): number {
  const path = appRegistryPath();
  flushDiskSync(path);
  for (const [id, record] of records) if (record.lifetime !== "ephemeral") records.delete(id);
  if (!existsSync(path)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: number; shared?: unknown[]; conversations?: Record<string, Record<string, unknown>> };
    // A daemon from before version 2 cannot read that: it can go back to this file. Written
    // anew at once: every start reads it, and the old one can be 100 times the size.
    if (parsed.version === 1) {
      try { linkSync(path, `${path}.v1`); } catch { /* kept already */ }
      scheduleWrite();
    }
    for (const [id, stored] of Object.entries(parsed.conversations ?? {})) {
      const record = parsed.shared ? { ...stored, system: parsed.shared[stored.system as number], appTools: parsed.shared[stored.appTools as number] } : stored;
      if (isRecord(record) && record.convId === id) records.set(id, shareCommon(record));
      else log("warn", `app-registry: ignoring an invalid record for ${id}`);
    }
  } catch (error) {
    log("error", `app-registry: could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return records.size;
}

function oneOf<T extends object>(value: T): T {
  const key = JSON.stringify(value);
  const known = common.get(key) as T | undefined;
  if (!known) common.set(key, value);
  return known ?? value;
}

function shareCommon(record: AppConversationRecord): AppConversationRecord {
  record.system = oneOf(record.system);
  record.appTools = oneOf(record.appTools);
  return record;
}

function fileContent(): string {
  const places = new Map<object, number>();
  const place = (value: object) => {
    let at = places.get(value);
    if (at === undefined) places.set(value, at = places.size);
    return at;
  };
  const conversations: RegistryFile["conversations"] = {};
  for (const record of records.values()) {
    if (record.lifetime !== "ephemeral") conversations[record.convId] = { ...record, system: place(record.system), appTools: place(record.appTools) };
  }
  // No record has these any more.
  for (const [key, value] of common) if (!places.has(value)) common.delete(key);
  return JSON.stringify({ version: 2, shared: [...places.keys()], conversations } satisfies RegistryFile);
}

function saveSoon(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  writeFileSoon(appRegistryPath(), fileContent, {
    mode: 0o600,
    onError: error => log("error", `app-registry: could not save: ${error instanceof Error ? error.message : String(error)}`),
  });
}

function scheduleWrite(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(saveSoon, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

/** Write any pending activity times (shutdown, which waits for the disk before it exits). */
export function flushAppRegistry(): void {
  if (saveTimer) saveSoon();
}

/** A change of `record` in effect now; resolves once it is on the disk. */
function save(record: AppConversationRecord): Promise<void> {
  if (record.lifetime === "ephemeral") return Promise.resolve();
  shareCommon(record);
  return writeFileStored(appRegistryPath(), fileContent, { mode: 0o600 });
}

/**
 * Record a new app conversation. Create the conversation itself only once this
 * resolves, so a hidden one is never briefly an ordinary one, even after a
 * crash. Rejects, forgetting the record, when it cannot be saved.
 */
export async function registerAppConversation(record: AppConversationRecord): Promise<void> {
  records.set(record.convId, record);
  try {
    await save(record);
  } catch (error) {
    if (records.get(record.convId) === record) records.delete(record.convId);
    throw error;
  }
}

export function removeAppConversationRecord(convId: string): boolean {
  const record = records.get(convId);
  if (!record) return false;
  records.delete(convId);
  if (record.lifetime !== "ephemeral") saveSoon();
  return true;
}

export function getAppRecord(convId: string): AppConversationRecord | undefined {
  return records.get(convId);
}

export function listAppRecords(): AppConversationRecord[] {
  return [...records.values()];
}

export function isAppConversation(convId: string): boolean {
  return records.has(convId);
}

/** Temporary and ephemeral conversations: never in the sidebar or any TUI broadcast. */
export function isHiddenConversation(convId: string): boolean {
  const lifetime = records.get(convId)?.lifetime;
  return lifetime === "temporary" || lifetime === "ephemeral";
}

/** Memory only: never written to the conversation store or any journal. */
export function isEphemeralConversation(convId: string): boolean {
  return records.get(convId)?.lifetime === "ephemeral";
}

/**
 * Whether a conversation has the tools that reach the user's machines
 * (client_bash, remote_bash): every ordinary one, and an app one only when it
 * asked for "all" built-in tools. The others are not told about the machines.
 */
export function conversationReachesUserMachines(convId: string): boolean {
  const record = records.get(convId);
  return !record || record.builtin === "all";
}

/** The working directory an app conversation's tools run in, when it is not the usual workspace. */
export function appWorkingDirectory(convId: string): string | undefined {
  const record = records.get(convId);
  return record?.cwd ?? record?.ephemeralWorkspace;
}

/** Something happened on it: a command naming it or a turn ending. */
export function touchAppConversation(convId: string, now = Date.now()): void {
  const record = records.get(convId);
  if (!record || now <= record.lastActivityAt) return;
  record.lastActivityAt = now;
  if (record.lifetime !== "ephemeral") scheduleWrite();
}

/** In effect at once; resolves when it is stored. */
export async function setAppTools(convId: string, appTools: AppToolDef[]): Promise<void> {
  const record = records.get(convId);
  if (!record) return;
  record.appTools = appTools;
  await save(record);
}

/** In effect at once; resolves when it is stored. */
export async function setAppRoute(convId: string, route: AppRouteSpec | undefined): Promise<void> {
  const record = records.get(convId);
  if (!record) return;
  if (route) record.route = route;
  else delete record.route;
  await save(record);
}

/** Whether a conversation's Claude turns may run on API credits (only an app's can say no). */
export function conversationAllowsApiCredits(convId: string | undefined): boolean {
  return !convId || records.get(convId)?.route?.credits !== "never";
}

/** Whether a conversation's turn waits out usage limits (only an app's can choose to fail instead). */
export function conversationWaitsForUsageLimits(convId: string | undefined): boolean {
  return !convId || records.get(convId)?.route?.whenLimited !== "error";
}

export function setLastTurnResult(convId: string, result: TurnResultEvent): void {
  const record = records.get(convId);
  if (!record) return;
  record.lastTurnResult = result;
  if (record.lifetime !== "ephemeral") scheduleWrite();
}

/** When a temporary conversation expires unless something happens on it first. */
export function appConversationExpiresAt(record: AppConversationRecord): number | undefined {
  return record.lifetime === "temporary" && record.idleTtlMs !== undefined
    ? record.lastActivityAt + record.idleTtlMs
    : undefined;
}
