/**
 * Claude accounts at runtime: which ones can run turns, which account each
 * conversation runs on, and the combined usage the bars show.
 *
 * routing.ts makes the decisions; this module feeds it the current state:
 * each account's cached sign-in status (auth-cache.ts), its usage and limits
 * (usage.ts), and each conversation's last account and when it last used it.
 */

import { conversationAllowsApiCredits, isEphemeralConversation, isHiddenConversation } from "../../app-registry";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";
import type { UsageData } from "../../messages";
import type { AccountConversationInfo, ClaudeAccountInfo, ClaudeAccountsInfo, ClaudeAccountState } from "@exocortex/shared/protocol";
import { flushDiskSync, writeFileSoon } from "../../disk-queue";
import { log } from "../../log";
import { isProviderProxied, providerProxyConnect, providerProxyOutage, providerProxyRoute, proxiedClaudeAccounts } from "../../provider-proxy/route";
import { isFableModel } from "./models";
import type { ProviderProxyApiCredits } from "@exocortex/shared/provider-proxy";
import { emitClaudeAccountsChanged } from "./account-events";
import { claudeLoginCommand, claudeTokenExpiresAt, displayPath, listClaudeAccounts, MAIN_ACCOUNT_ID, type ClaudeAccount } from "./accounts";
import { claudeTokenRejection } from "./account-token";
import { hasConfiguredCredentials } from "./auth";
import {
  cachedClaudeAuthStatus,
  claudeAccountBlock,
  freshClaudeAuthStatus,
  invalidateClaudeAuthStatus,
  lastClaudeAuthStatus,
  noteClaudeAccountAuthFailure,
  noteClaudeAccountSubscriptionBlock,
} from "./auth-cache";
import { isSubscriptionAuth } from "./cli";
import {
  DEFAULT_ROUTING_POLICY,
  fableAllowanceBackAt,
  fableAllowanceOpen,
  isAccountLimited,
  isFableLimited,
  isSubscriptionEnded,
  routeConversation,
  routeNewWork,
  subscriptionsUsableAt,
  type AccountRouteState,
  type RouteDecision,
  type RoutingPolicy,
} from "./routing";
import { applyDevRoutingOverrides } from "./routing-dev-overrides";
import { accountSettings, claudeRoutingSettings, type ClaudeRoutingSettings } from "./routing-settings";
import {
  API_CREDIT_ACCOUNT_KEY_PREFIX,
  apiCreditAccountCredits,
  apiCreditFallbackEnabled,
  apiCreditsUsage,
  apiCreditConfig,
  pickApiCreditKey,
  refreshApiCreditSecrets,
  requestApiCreditSync,
  usableApiCreditKey,
  type ApiCreditKey,
} from "./api-credits";
import { notifyApiKeyUsageChanged } from "../openai/api-key-usage";
import type { ClaudeAuthStatus } from "./types";
import {
  aggregateUsage,
  applyUsageHeaders,
  clearUsage as clearAccountUsage,
  getAccountLimitedUntil,
  getAccountUsage,
  getAccountUsageUpdatedAt,
  PROXIED_FABLE_HOLD_MS,
  refreshAccountUsage,
} from "./usage";
import { clearWebResets, refreshWebResets, webResetsConfig, webResetsDue, webSessionProblem, withWebResets } from "./web-resets";

const ASSIGNMENTS_FILE_NAME = "anthropic-conversation-accounts.json";
const CREDITS_FILE_NAME = "anthropic-conversation-credits.json";
const FABLE_FILE_NAME = "anthropic-conversation-fable.json";
/** Assignments unused this long are forgotten. */
const ASSIGNMENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
const SAVE_DELAY_MS = 2_000;
/** Idle usage checks per account at most this often; turns keep it current meanwhile. */
const USAGE_REFRESH_TTL_MS = 60_000;

interface Assignment {
  account: string;
  lastUsedAt: number;
}

/** The API-credit key a conversation's last turn ran on (null: a subscription), and when it last made a request. */
interface CreditState {
  key: string | null;
  at: number;
  /** On that key because /proxy was down (`whenProxyDown`). */
  proxyDown?: boolean;
}

let assignmentsFileOverride: string | null = null;
let assignments: Map<string, Assignment> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const activeTurns = new Map<string, number>();
/** A proxied conversation can have several requests streaming on the same account. */
const runningConversations = new Map<string, Map<string, number>>();
/** Turns running on API credits now (api-credits.ts), by key. */
const activeCreditTurns = new Map<string, number>();
/** Each conversation's CreditState, for the switch notices; saved, so a restart is no switch. */
let conversationCredits: Map<string, CreditState> | null = null;

/** Why a Fable conversation's turns run on the fallback model instead: no account has Fable allowance left, or the turn is on API credits. */
export type FableFallbackReason = "allowance" | "api-credits";

/** A Fable conversation whose last turn ran on the fallback model, and since when; saved, so a restart announces nothing. */
interface FableFallbackState {
  reason: FableFallbackReason;
  at: number;
}

let conversationFable: Map<string, FableFallbackState> | null = null;

export function setAssignmentsFileForTests(path: string | null): void {
  flushDiskSync();
  assignmentsFileOverride = path;
  saved.clear();
  assignments = null;
  activeTurns.clear();
  runningConversations.clear();
  activeCreditTurns.clear();
  conversationCredits = null;
  conversationFable = null;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
}

function assignmentsFile(): string {
  return assignmentsFileOverride ?? join(runtimeDir(), ASSIGNMENTS_FILE_NAME);
}

function creditsFile(): string {
  return assignmentsFileOverride ? `${assignmentsFileOverride.replace(/\.json$/, "")}-credits.json` : join(runtimeDir(), CREDITS_FILE_NAME);
}

function fableFile(): string {
  return assignmentsFileOverride ? `${assignmentsFileOverride.replace(/\.json$/, "")}-fable.json` : join(runtimeDir(), FABLE_FILE_NAME);
}

function loadFable(): Map<string, FableFallbackState> {
  if (conversationFable) return conversationFable;
  conversationFable = new Map();
  try {
    const path = fableFile();
    flushDiskSync(path);
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, FableFallbackState>;
      for (const [convId, entry] of Object.entries(parsed)) {
        if ((entry?.reason === "allowance" || entry?.reason === "api-credits") && typeof entry.at === "number") conversationFable.set(convId, entry);
      }
    }
  } catch {
    // start empty
  }
  return conversationFable;
}

function loadCredits(): Map<string, CreditState> {
  if (conversationCredits) return conversationCredits;
  conversationCredits = new Map();
  try {
    const path = creditsFile();
    flushDiskSync(path);
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, CreditState>;
      for (const [convId, entry] of Object.entries(parsed)) {
        if ((typeof entry?.key === "string" || entry?.key === null) && typeof entry.at === "number") conversationCredits.set(convId, entry);
      }
    }
  } catch {
    // start empty
  }
  return conversationCredits;
}

/** What each file holds. */
const saved = new Map<string, string>();

function writeJsonFile(path: string, data: unknown, what: string): void {
  const text = JSON.stringify(data);
  // The three are saved together, but usually only one of them changed.
  if (saved.get(path) === text) return;
  saved.set(path, text);
  writeFileSoon(path, () => text, {
    onError: error => {
      saved.delete(path);
      log("debug", `anthropic: saving ${what} failed: ${error instanceof Error ? error.message : error}`);
    },
  });
}

/** The records unused since `cutoff` dropped from `map`; the rest, minus ephemeral app conversations' (kept in memory only), to save. */
function retained<T>(map: Map<string, T>, usedAt: (entry: T) => number, cutoff: number): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [convId, entry] of map) {
    if (usedAt(entry) < cutoff) map.delete(convId);
    else if (!isEphemeralConversation(convId)) out[convId] = entry;
  }
  return out;
}

function loadAssignments(): Map<string, Assignment> {
  if (assignments) return assignments;
  assignments = new Map();
  try {
    const path = assignmentsFile();
    flushDiskSync(path);
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, Assignment>;
      for (const [convId, entry] of Object.entries(parsed)) {
        if (typeof entry?.account === "string" && typeof entry.lastUsedAt === "number") assignments.set(convId, entry);
      }
    }
  } catch {
    // start empty
  }
  return assignments;
}

export function flushAssignments(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const cutoff = Date.now() - ASSIGNMENT_RETENTION_MS;
  if (assignments) writeJsonFile(assignmentsFile(), retained(assignments, entry => entry.lastUsedAt, cutoff), "conversation accounts");
  if (conversationCredits) writeJsonFile(creditsFile(), retained(conversationCredits, entry => entry.at, cutoff), "conversation API-credit states");
  if (conversationFable) writeJsonFile(fableFile(), retained(conversationFable, entry => entry.at, cutoff), "conversation Fable fallbacks");
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(flushAssignments, SAVE_DELAY_MS);
  (saveTimer as { unref?: () => void }).unref?.();
}

/** A deleted app conversation's account record (app-api.ts). */
export function forgetConversationAccount(convId: string): void {
  runningConversations.delete(convId);
  const hadCredits = loadCredits().delete(convId);
  const hadFable = loadFable().delete(convId);
  if (loadAssignments().delete(convId) || hadCredits || hadFable) flushAssignments();
}

export function getConversationAccount(convId: string): Assignment | null {
  return loadAssignments().get(convId) ?? null;
}

/** Whether a conversation's turns last ran on API credits rather than a subscription. */
export function conversationOnApiCredits(convId: string): boolean {
  return (loadCredits().get(convId)?.key ?? null) !== null;
}

/**
 * The conversation just made a request on API-credit key `key` (keeps its
 * cache-warm clock there; pickApiCreditKey). Null: on a subscription, noted
 * only for a conversation with a record.
 */
export function touchConversationCredit(convId: string, key: string | null, now = Date.now()): void {
  const credits = loadCredits();
  const last = credits.get(convId);
  if (key === null && !last) return;
  credits.set(convId, { key, at: now, ...(key !== null && last?.proxyDown ? { proxyDown: true } : {}) });
  scheduleSave();
}

/** The conversation just made a request on `account` (keeps its cache-warm clock). */
export function touchConversationAccount(convId: string, account: string, now = Date.now()): void {
  loadAssignments().set(convId, { account, lastUsedAt: now });
  scheduleSave();
}

/** Extend a streaming request's cache lifetime only while its route is still
 * current. A later request may already have moved the conversation. */
export function refreshConversationRoute(convId: string, route: { account: string } | { apiCredit: string }): void {
  if ("apiCredit" in route) {
    if (loadCredits().get(convId)?.key === route.apiCredit) touchConversationCredit(convId, route.apiCredit);
  } else if (getConversationAccount(convId)?.account === route.account) {
    touchConversationAccount(convId, route.account);
  }
}

/** A turn starts on API credits; returns its end. It counts toward no subscription account. */
export function beginApiCreditTurn(key: ApiCreditKey): () => void {
  const first = !activeCreditTurns.has(key.id);
  activeCreditTurns.set(key.id, (activeCreditTurns.get(key.id) ?? 0) + 1);
  // The fallback starts spending this key: read its real balance.
  if (first) requestApiCreditSync(key);
  emitClaudeAccountsChanged();
  notifyApiKeyUsageChanged(API_CREDIT_ACCOUNT_KEY_PREFIX + key.id);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (activeCreditTurns.get(key.id) ?? 1) - 1;
    if (left > 0) activeCreditTurns.set(key.id, left);
    else activeCreditTurns.delete(key.id);
    emitClaudeAccountsChanged();
    notifyApiKeyUsageChanged(API_CREDIT_ACCOUNT_KEY_PREFIX + key.id);
  };
}

function changeActiveTurns(counts: Map<string, number>, account: string, delta: 1 | -1): void {
  const count = (counts.get(account) ?? 0) + delta;
  if (count > 0) counts.set(account, count);
  else counts.delete(account);
}

export function beginAccountTurn(account: string, convId?: string): () => void {
  changeActiveTurns(activeTurns, account, 1);
  const counts = convId ? runningConversations.get(convId) ?? new Map<string, number>() : null;
  if (convId && counts) {
    changeActiveTurns(counts, account, 1);
    runningConversations.set(convId, counts);
  }
  emitClaudeAccountsChanged();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    changeActiveTurns(activeTurns, account, -1);
    if (convId && counts) {
      changeActiveTurns(counts, account, -1);
      if (!counts.size && runningConversations.get(convId) === counts) runningConversations.delete(convId);
    }
    emitClaudeAccountsChanged();
  };
}

/** Whether the account can count toward capacity and take turns, as far as is known without spawning anything. */
function isAvailable(account: ClaudeAccount, now: number): boolean {
  if (claudeAccountBlock(account.id, now)) return false;
  const status = lastClaudeAuthStatus(account.id);
  if (status) return isSubscriptionAuth(status);
  // Before its first check, the main account counts as Exocortex last saw it.
  return account.id === MAIN_ACCOUNT_ID && hasConfiguredCredentials();
}

export function claudeAccountStates(now = Date.now(), settings: ClaudeRoutingSettings = claudeRoutingSettings()): AccountRouteState[] {
  return listClaudeAccounts().map(account => {
    const { subscriptionEndsAt, paused } = accountSettings(settings, account.id);
    return {
      id: account.id,
      // An ended subscription counts toward nothing, though its login may still work.
      available: isAvailable(account, now) && (subscriptionEndsAt === null || subscriptionEndsAt > now),
      limitedUntil: getAccountLimitedUntil(account.id, now),
      usage: withWebResets(getAccountUsage(account.id), account.id, now),
      activeTurns: activeTurns.get(account.id) ?? 0,
      subscriptionEndsAt,
      ...(paused ? { paused } : {}),
    };
  });
}

/** What routing decides over: the accounts and the policy with the owner's routing mode, dev overrides applied. */
export function claudeRoutingView(now = Date.now()): { states: AccountRouteState[]; policy: RoutingPolicy } {
  const settings = claudeRoutingSettings();
  return applyDevRoutingOverrides(claudeAccountStates(now, settings), now, { ...DEFAULT_ROUTING_POLICY, mode: settings.mode });
}

/** Check the sign-in of every account whose cached status is stale. */
export async function refreshClaudeAccountStatuses(options: { signal?: AbortSignal; force?: boolean } = {}): Promise<void> {
  if (options.signal?.aborted) return;
  const accounts = listClaudeAccounts();
  await Promise.all(accounts.map(async (account) => {
    if (!options.force && freshClaudeAuthStatus(account.id)) return;
    // Nothing to learn about a blocked account until its block ends.
    if (!options.force && claudeAccountBlock(account.id)) return;
    try {
      await cachedClaudeAuthStatus(account.id, { signal: options.signal, ...(options.force ? { maxAgeMs: 0 } : {}) });
    } catch (error) {
      if (options.signal?.aborted && (error === options.signal.reason || (error instanceof Error && error.name === "AbortError"))) return;
      log("warn", `anthropic: checking Claude account "${account.id}" failed: ${error instanceof Error ? error.message : error}`);
    }
  }));
}

/**
 * A turn on this account failed authentication. With other accounts to use,
 * keep it out of routing for a while; either way check its sign-in again.
 * Returns whether another signed-in account can take the turn now.
 */
export function noteAccountAuthFailure(account: string, reason: string): boolean {
  if (!multipleClaudeAccounts()) {
    invalidateClaudeAuthStatus(account);
    return false;
  }
  noteClaudeAccountAuthFailure(account, reason);
  return claudeAccountStates().some(state => state.id !== account && state.available);
}

/** Whether the account is kept out because its organization refuses its subscription (paused, lapsed, switched off). */
function subscriptionBlocked(account: string, now: number): boolean {
  return claudeAccountBlock(account, now)?.kind === "subscription";
}

/**
 * A turn on this account was refused because its organization refuses the
 * subscription (paused after a declined renewal, or switched off): keep it
 * out of routing for a while (SUBSCRIPTION_BLOCK_MS, auth-cache.ts), with one
 * account too, since API credits may take its turns. Returns whether the turn
 * can run again at once elsewhere: another account that is signed in and not
 * at a limit, or, where `convId` may use them, API credits.
 */
export function noteAccountSubscriptionBlock(account: string, reason: string, convId?: string, now = Date.now()): boolean {
  noteClaudeAccountSubscriptionBlock(account, reason, now);
  log("warn", `anthropic: Claude account ${account} is out of routing for now: its organization refuses its Claude subscription (${reason})`);
  const { states } = claudeRoutingView(now);
  if (states.some(state => state.id !== account && state.available && !isAccountLimited(state, now))) return true;
  return apiCreditFallbackEnabled() && conversationAllowsApiCredits(convId) && usableApiCreditKey(now) !== null;
}

/** The error a turn ends with when its account's subscription is refused and nothing else can take it. */
export function subscriptionBlockedMessage(account: string, detail: string, now = Date.now()): string {
  const block = claudeAccountBlock(account, now);
  const again = block ? ` Exocortex tries it again in about ${Math.max(1, Math.round((block.until - now) / 60_000))} minutes.` : "";
  const elsewhere = multipleClaudeAccounts() ? "no other Claude account is free and no API credits are available for it" : "no API credits are available for it";
  return `Claude account "${account}" cannot run turns: its Claude subscription access is paused or disabled (a declined renewal pauses it), and ${elsewhere}.${again} (${detail})`;
}

/** Why turns run on API credits now, for notices and the log. */
export function apiCreditFallbackReason(now = Date.now()): string {
  const paused = listClaudeAccounts().filter(account => subscriptionBlocked(account.id, now)).map(account => `"${account.id}"`);
  if (paused.length === 0) return "every Claude subscription account is at a usage limit";
  return `no Claude subscription account can take turns (subscription access paused on ${paused.join(", ")})`;
}

export function multipleClaudeAccounts(): boolean {
  return listClaudeAccounts().length > 1;
}

export interface LiveProcessState {
  account: string;
  open: boolean;
  backgroundWork: boolean;
  /** The API-credit key the process bills, if any. */
  apiCredit?: ApiCreditKey | null;
}

/** Where a turn runs: an account's configuration directory, billed to its subscription or to an API-credit key. */
export interface ClaudeTurnRoute extends RouteDecision {
  /** Set when every subscription account is at a usage limit and the turn runs on API credits instead. */
  apiCredit: ApiCreditKey | null;
  /** Why that key (pickApiCreditKey), for the log and route events. */
  apiCreditDetail?: string;
  /** The key the conversation's last credit turn ran on, when the turn moves off it. */
  apiCreditMovedFrom?: ApiCreditKey | null;
  /** On that key because the /proxy link through this alias is down (`whenProxyDown`). */
  proxyDownAlias?: string;
  /**
   * Set for a Fable turn that must run on the fallback model instead
   * (models.ts): no account has Fable allowance left (`resetAt`: when one
   * does again, if known), or the turn runs on API credits.
   */
  fableFallback?: { reason: FableFallbackReason; resetAt: number | null };
}

type CreditChoice = Pick<ClaudeTurnRoute, "apiCredit" | "apiCreditDetail" | "apiCreditMovedFrom" | "proxyDownAlias">;
const NO_CREDIT: CreditChoice = { apiCredit: null };

/**
 * Whether no subscription account can take a turn because of its plan: none
 * is usable, and at least one is signed in but at a usage limit, or has its
 * subscription refused by its organization (paused or switched off).
 * Otherwise it is a sign-in problem, which credits must not hide.
 */
function subscriptionsExhausted(states: AccountRouteState[], now: number): boolean {
  if (states.some(state => state.available && !isAccountLimited(state, now))) return false;
  return states.some(state => state.available || subscriptionBlocked(state.id, now));
}

/** The API-credit key a turn routed as `decision` runs on instead of the subscription, if it should, and why. */
function apiCreditFor(decision: RouteDecision, states: AccountRouteState[], now: number, live: LiveProcessState | null, convId: string | undefined, owner: string | undefined): CreditChoice {
  if (!apiCreditFallbackEnabled()) return NO_CREDIT;
  // Helpers inherit their owner's credit policy, but have no conversation
  // of their own for key stickiness or switch notices.
  if (!conversationAllowsApiCredits(convId ?? owner)) return NO_CREDIT;
  // Moving a process with background tasks would stop them: it keeps how it bills, as it keeps its account.
  if (live?.backgroundWork) return live.apiCredit ? { apiCredit: live.apiCredit, apiCreditDetail: "its process has background tasks" } : NO_CREDIT;
  const chosen = states.find(state => state.id === decision.account);
  if (chosen && chosen.available && !isAccountLimited(chosen, now)) return NO_CREDIT;
  if (!subscriptionsExhausted(states, now)) return NO_CREDIT;
  const last = convId ? loadCredits().get(convId) : undefined;
  const pick = pickApiCreditKey(last ? { key: last.key, lastUsedAt: last.at } : null, now);
  return pick ? { apiCredit: pick.key, apiCreditDetail: pick.detail, apiCreditMovedFrom: pick.movedFrom } : NO_CREDIT;
}

/**
 * While Claude's /proxy remote cannot serve it, how long until turns run on
 * this machine's API-credit keys (`whenProxyDown`): 0 now, null when they will
 * not (no outage, not configured, no usable key, or a conversation that may
 * not use credits). A short outage only delays a turn: it stays on the link.
 */
export function proxyDownCreditInMs(convId?: string, now = Date.now()): number | null {
  const afterMs = apiCreditConfig().proxyDownAfterMs;
  if (afterMs === null || !conversationAllowsApiCredits(convId)) return null;
  const outage = providerProxyOutage("anthropic");
  if (!outage) return null;
  void refreshApiCreditSecrets();
  if (!usableApiCreditKey(now)) return null;
  return outage.settled ? 0 : Math.max(0, outage.since + afterMs - now);
}

/** What /proxy says about those keys; null when they are not configured. */
export function proxyDownCreditInfo(now = Date.now()): ProviderProxyApiCredits | null {
  const afterMs = apiCreditConfig().proxyDownAfterMs;
  if (afterMs === null) return null;
  return { afterSeconds: Math.round(afterMs / 1000), active: proxyDownCreditInMs(undefined, now) === 0, label: usableApiCreditKey(now)?.label ?? null };
}

/** The local key a proxied turn runs on instead of the link, if it should. `owner`: the conversation it is for, a helper request's too. */
async function proxyDownCredit(convId: string | undefined, owner: string | undefined, live: LiveProcessState | null): Promise<CreditChoice> {
  if (apiCreditConfig().proxyDownAfterMs === null) return NO_CREDIT;
  await refreshApiCreditSecrets();
  const alias = providerProxyRoute("anthropic")?.alias;
  if (live?.backgroundWork) return live.apiCredit ? { apiCredit: live.apiCredit, apiCreditDetail: "its process has background tasks", proxyDownAlias: alias } : NO_CREDIT;
  const now = Date.now();
  if (proxyDownCreditInMs(owner, now) !== 0) return NO_CREDIT;
  // A link waiting out its backoff tries now, for the next turn; this one does not wait for it.
  void providerProxyConnect("anthropic").catch(() => {});
  const last = convId ? loadCredits().get(convId) : undefined;
  const pick = pickApiCreditKey(last ? { key: last.key, lastUsedAt: last.at } : null, now);
  return pick ? { apiCredit: pick.key, apiCreditDetail: pick.detail, apiCreditMovedFrom: pick.movedFrom, proxyDownAlias: alias } : NO_CREDIT;
}

/** Turns would go to API credits now: no subscription account can take them and a key can. */
export function apiCreditFallbackActive(now = Date.now()): boolean {
  if (isProviderProxied("anthropic") || !apiCreditFallbackEnabled()) return false;
  const { states } = claudeRoutingView(now);
  return subscriptionsExhausted(states, now) && usableApiCreditKey(now) !== null;
}

/** The transcript notice for a conversation whose turns move onto or off API credits; null when nothing changed. */
export function apiCreditSwitchNotice(convId: string | undefined, route: ClaudeTurnRoute): string | null {
  if (!convId) return null;
  const next = route.apiCredit?.id ?? null;
  const credits = loadCredits();
  const known = credits.has(convId);
  const last = credits.get(convId);
  const previous = last?.key ?? null;
  credits.set(convId, { key: next, at: Date.now(), ...(route.proxyDownAlias ? { proxyDown: true } : {}) });
  scheduleSave();
  if (next === previous || (!known && next === null)) return null;
  if (route.apiCredit && previous) {
    const from = apiCreditConfig().keys.find(key => key.id === previous)?.label ?? previous;
    return `Claude API credits: now on "${route.apiCredit.label}" instead of "${from}"${route.apiCreditDetail ? ` (${route.apiCreditDetail})` : ""}.`;
  }
  if (route.apiCredit) return `Running on Claude API credits ("${route.apiCredit.label}"): ${route.proxyDownAlias ? `/proxy ${route.proxyDownAlias} is down` : apiCreditFallbackReason()}.`;
  const alias = last?.proxyDown ? providerProxyRoute("anthropic")?.alias : null;
  if (alias) return `Back on /proxy ${alias}: it is up again.`;
  return `Back on the Claude subscription (account "${route.account}"): it has usage again.`;
}

/**
 * Pick the account for a conversation's turn. With one account, or under
 * /proxy (the remote's login), that is always `main`, without checking
 * anything. `sessionAccount` is the account that wrote the Claude Code
 * session the turn resumes, for conversations this daemon has no record of.
 * `owner` is the conversation a helper request (no `convId`) is for.
 *
 * A Fable `model` is routed by the accounts' Fable allowance too: an account
 * out of it passes the turn to one that has some, and when none has, the turn
 * stays where any other model's would run, on the fallback model
 * (`fableFallback`). Running out of Fable allowance never sends a turn to API
 * credits; a Fable turn that gets there for the usual reason runs the
 * fallback model too.
 */
export async function routeClaudeTurn(
  convId: string | undefined,
  live: LiveProcessState | null,
  signal?: AbortSignal,
  sessionAccount: string | null = null,
  owner: string | undefined = convId,
  model?: string,
): Promise<ClaudeTurnRoute> {
  const fable = isFableModel(model);
  if (isProviderProxied("anthropic")) {
    const route: ClaudeTurnRoute = { account: MAIN_ACCOUNT_ID, reason: "new", detail: "single account", ...await proxyDownCredit(convId, owner, live) };
    return fable ? withFableFallback(route, proxiedFableFallback(route, Date.now())) : route;
  }
  const fallback = apiCreditFallbackEnabled();
  if (fallback) await refreshApiCreditSecrets();
  if (!multipleClaudeAccounts()) {
    const decision: RouteDecision = { account: MAIN_ACCOUNT_ID, reason: "new", detail: "single account" };
    if (!fallback && !fable) return { ...decision, ...NO_CREDIT };
    // Whether `main` is signed in decides between credits and a sign-in error: checked as for several accounts.
    if (fallback) await refreshClaudeAccountStatuses({ signal });
    const now = Date.now();
    const states = claudeRoutingView(now).states;
    const route = { ...decision, ...(fallback ? apiCreditFor(decision, states, now, live, convId, owner) : NO_CREDIT) };
    // Unchecked yet, `main` counts as signed in here, as it does for the turn itself.
    const main = states.map(state => state.id === MAIN_ACCOUNT_ID ? { ...state, available: true } : state);
    return fable ? withFableFallback(route, fableFallbackFor(route, main, now)) : route;
  }
  await refreshClaudeAccountStatuses({ signal });
  const now = Date.now();
  const { states: accounts, policy } = claudeRoutingView(now);
  // With no Fable allowance anywhere the turn runs another model: routed as that model's would be.
  const byFable = fable && fableAllowanceOpen(accounts, now);
  let decision: RouteDecision;
  if (!convId) {
    const choice = routeNewWork(accounts, now, policy, byFable);
    decision = { account: choice?.account ?? MAIN_ACCOUNT_ID, reason: "new", detail: choice?.detail ?? "no account can take it" };
  } else {
    const assignment = getConversationAccount(convId);
    decision = routeConversation({
      account: live?.account ?? assignment?.account ?? sessionAccount,
      lastUsedAt: assignment && (!live || live.account === assignment.account) ? assignment.lastUsedAt : null,
      liveProcess: live?.open ?? false,
      backgroundWork: live?.backgroundWork ?? false,
    }, accounts, now, policy, byFable);
  }
  const route = { ...decision, ...apiCreditFor(decision, accounts, now, live, convId, owner) };
  return fable ? withFableFallback(route, fableFallbackFor(route, accounts, now)) : route;
}

function withFableFallback(route: ClaudeTurnRoute, fableFallback: ClaudeTurnRoute["fableFallback"] | null): ClaudeTurnRoute {
  return fableFallback ? { ...route, fableFallback } : route;
}

/** Whether a Fable turn routed as `route` runs the fallback model instead, and why. */
function fableFallbackFor(route: ClaudeTurnRoute, states: AccountRouteState[], now: number): ClaudeTurnRoute["fableFallback"] | null {
  // API credits pay per token: the fallback model's price, not Fable's.
  if (route.apiCredit) return { reason: "api-credits", resetAt: null };
  if (fableAllowanceOpen(states, now)) return null;
  // No account can take any turn (plan limits, sign-ins): not Fable's doing, and the turn waits or fails as any other.
  if (!states.some(state => state.available && !isAccountLimited(state, now) && isFableLimited(state, now))) return null;
  return { reason: "allowance", resetAt: fableAllowanceBackAt(states, now) };
}

/**
 * Under /proxy the remote routes each request across its accounts, by their
 * Fable allowance too (claude-routing.ts), but only this daemon can run the
 * turn on another model. It does while a Fable refusal reached this machine
 * (the remote had no other account for it; held on `main`'s usage here), or
 * the remote's shared pool shows no account with Fable allowance left.
 */
function proxiedFableFallback(route: ClaudeTurnRoute, now: number): ClaudeTurnRoute["fableFallback"] | null {
  if (route.apiCredit) return { reason: "api-credits", resetAt: null };
  const pool = proxiedClaudeAccounts()?.pool;
  const remote: AccountRouteState[] = (pool?.accounts ?? []).map(account => ({
    id: account.id, available: account.state === "ready" || account.state === "limited",
    limitedUntil: account.limitedUntil, usage: account.usage, activeTurns: account.activeTurns,
  }));
  // The remote's turns run on its API credits now: so would this one.
  if (pool?.combined?.apiCredits?.active) return { reason: "api-credits", resetAt: null };
  const local: AccountRouteState = { id: MAIN_ACCOUNT_ID, available: true, limitedUntil: null, usage: getAccountUsage(MAIN_ACCOUNT_ID), activeTurns: 0 };
  const held = local.usage?.fable?.limitedUntil != null && local.usage.fable.limitedUntil > now;
  // A remote from before the Fable allowance shares no reading of it: only a refusal here says.
  const shared = remote.some(account => account.usage?.fable !== undefined);
  if (!held && !shared) return null;
  if (!held) return fableFallbackFor(route, remote, now);
  return { reason: "allowance", resetAt: (shared ? fableAllowanceBackAt(remote, now) : null) ?? fableAllowanceBackAt([local], now) };
}

/** "6.2 days", "5 hours", "40 minutes". */
function formatSpan(ms: number): string {
  const hour = 60 * 60_000;
  const [value, unit] = ms >= 24 * hour ? [ms / (24 * hour), "day"] : ms >= hour ? [ms / hour, "hour"] : [Math.max(1, ms / 60_000), "minute"];
  const shown = Number(value.toFixed(unit === "minute" ? 0 : 1));
  return `${shown} ${unit}${shown === 1 ? "" : "s"}`;
}

/**
 * The transcript notice for a Fable conversation whose turns move onto or off
 * the fallback model; null when nothing changed. `model`: the conversation's
 * model; `fallbackLabel`: the fallback model's name.
 */
export function fableFallbackNotice(convId: string | undefined, route: ClaudeTurnRoute, model: string | undefined, fallbackLabel: string, now = Date.now()): string | null {
  if (!convId) return null;
  const states = loadFable();
  const last = states.get(convId)?.reason ?? null;
  const next = isFableModel(model) ? route.fableFallback?.reason ?? null : null;
  if (next === last) return null;
  if (next) states.set(convId, { reason: next, at: now });
  else states.delete(convId);
  scheduleSave();
  // A conversation switched to another model by its user is not back on Fable.
  if (!isFableModel(model)) return null;
  if (next === "allowance") {
    const resetAt = route.fableFallback?.resetAt ?? null;
    const where = multipleClaudeAccounts() || isProviderProxied("anthropic") ? " on every Claude account" : "";
    const resets = resetAt !== null && resetAt > now ? `, in ${formatSpan(resetAt - now)}` : "";
    return `Fable's allowance has run out${where}: this conversation runs on ${fallbackLabel} until it resets${resets}.`;
  }
  // Onto API credits from the allowance fallback: already on the fallback model, and the credits notice says the rest.
  if (next === "api-credits") return last === null ? `On Claude API credits this conversation runs on ${fallbackLabel}, not Fable.` : null;
  return last === "allowance" ? "Back on Fable: its allowance is available again." : "Back on Fable.";
}

/** Accounts whose usage the bars combine: signed in and not blocked. */
function capacityAccounts(now: number): AccountRouteState[] {
  return claudeAccountStates(now).filter(state => state.available);
}

/**
 * The usages the bars combine. After a start, an account waits for its first
 * sign-in check to be available; while another has no 5-hour limit it stays
 * counted, so the 5-Hour row doesn't read "not applicable" until the check ends.
 */
function barUsages(included: AccountRouteState[], now: number): Array<UsageData | null> {
  const usages = included.map(state => state.usage);
  if (!usages.some(usage => usage?.noFiveHourLimit)) return usages;
  const unchecked = listClaudeAccounts().filter(account =>
    !included.some(state => state.id === account.id) && !lastClaudeAuthStatus(account.id) && !claudeAccountBlock(account.id, now));
  return [...usages, ...unchecked.map(account => withWebResets(getAccountUsage(account.id), account.id, now))];
}

/** A proxied Claude's bars while turns run on this machine's keys: the remote's last usage, with those keys' credits. */
export function withProxyDownCredits(usage: UsageData | null, now = Date.now()): UsageData | null {
  if (apiCreditConfig().proxyDownAfterMs === null) return usage;
  if (activeCreditTurns.size === 0 && proxyDownCreditInMs(undefined, now) !== 0) return usage;
  const credits = apiCreditsUsage(true, now, new Set(activeCreditTurns.keys()));
  return credits ? { ...(usage ?? { fiveHour: null, sevenDay: null }), apiCredits: credits } : usage;
}

/** Combined usage of the usable accounts (one account: its own usage), and the API-credit fallback when it is on. */
export function getCombinedUsage(now = Date.now()): UsageData | null {
  const included = capacityAccounts(now);
  // Nothing known to be signed in yet: show the main account's last usage, as before.
  const usage = included.length > 0 ? aggregateUsage(barUsages(included, now), now)
    : multipleClaudeAccounts() ? null : withWebResets(getAccountUsage(MAIN_ACCOUNT_ID), MAIN_ACCOUNT_ID, now);
  if (!usage || isProviderProxied("anthropic")) return usage;
  const active = activeCreditTurns.size > 0 || apiCreditFallbackActive(now);
  const backAt = active ? subscriptionsUsableAt(claudeRoutingView(now).states, now) : null;
  const credits = apiCreditsUsage(active, now, new Set(activeCreditTurns.keys()), backAt !== null && backAt > now ? backAt : null);
  return credits ? { ...usage, apiCredits: credits } : usage;
}

// A provider clear can replace the organization behind an account id during lookup.
let webResetGeneration = 0;

/** Refresh stale statuses and idle usage of every account, then return the combined usage. */
export async function refreshCombinedUsage(options: { checkSingleAccount?: boolean } = {}): Promise<UsageData | null> {
  const generation = webResetGeneration;
  // The Accounts screen needs sign-in details even when routing does not.
  if (options.checkSingleAccount || multipleClaudeAccounts()) await refreshClaudeAccountStatuses();
  // Which credit keys exist decides whether the bar shows credits; after a restart nothing else checks before a turn.
  if (apiCreditFallbackEnabled()) await refreshApiCreditSecrets();
  const now = Date.now();
  const stale = capacityAccounts(now).filter(state => now - getAccountUsageUpdatedAt(state.id) >= USAGE_REFRESH_TTL_MS);
  await Promise.all(stale.map(async (state) => {
    try {
      await refreshAccountUsage(state.id);
    } catch (error) {
      log("debug", `anthropic: usage refresh for "${state.id}" failed: ${error instanceof Error ? error.message : error}`);
    }
  }));
  // Limit resets from claude.ai, where an account's own report has none (off unless configured).
  if (!isProviderProxied("anthropic") && webResetsConfig().enabled) {
    const accounts = await Promise.all(capacityAccounts(Date.now()).map(async (state) => {
      // A lone account's sign-in is not otherwise checked: its organization comes from that check.
      const status = lastClaudeAuthStatus(state.id) ?? (webResetsDue(state.id) ? await cachedClaudeAuthStatus(state.id).catch(() => null) : null);
      return { id: state.id, org: status?.orgId, ownResets: getAccountUsage(state.id)?.resetCredits != null };
    }));
    if (generation === webResetGeneration && await refreshWebResets(accounts)) emitClaudeAccountsChanged();
  }
  return getCombinedUsage();
}

// ── Provider usage surface (index.ts): the combined usage ──────────

export function getLastUsage(): UsageData | null {
  return getCombinedUsage();
}

export function refreshUsage(onUpdate: (usage: UsageData | null) => void): void {
  onUpdate(getCombinedUsage());
}

export function refreshRemoteUsage(): Promise<UsageData | null> {
  return refreshCombinedUsage();
}

export function handleUsageHeaders(headers: Headers, onUpdate: (usage: UsageData) => void): void {
  if (!applyUsageHeaders(headers, Date.now(), isProviderProxied("anthropic") ? PROXIED_FABLE_HOLD_MS : undefined)) return;
  const usage = getCombinedUsage();
  if (usage) onUpdate(usage);
}

export function clearUsage(): void {
  webResetGeneration++;
  clearAccountUsage();
  clearWebResets();
}

export interface ClaudeAccountReport {
  account: ClaudeAccount;
  status: ClaudeAuthStatus | null;
  available: boolean;
  limited: boolean;
  limitedUntil: number | null;
  block: { until: number; reason: string } | null;
  usage: UsageData | null;
  activeTurns: number;
  conversations: number;
  /** When its subscription ends (ms), if it is set to (providers.anthropic.accounts). */
  subscriptionEndsAt: number | null;
  /** Kept out of new work by the owner (`/account claude pause`). */
  paused: boolean;
}

/** Everything `/account claude` shows, after a fresh check of every account. */
export async function claudeAccountReports(): Promise<ClaudeAccountReport[]> {
  await refreshClaudeAccountStatuses({ force: true });
  const now = Date.now();
  const states = claudeAccountStates(now);
  await Promise.all(states.filter(state => state.available).map(state => refreshAccountUsage(state.id).catch(() => null)));
  const counts = new Map<string, number>();
  const warmSince = now - DEFAULT_ROUTING_POLICY.cacheTtlMs;
  for (const entry of loadAssignments().values()) {
    if (entry.lastUsedAt >= warmSince) counts.set(entry.account, (counts.get(entry.account) ?? 0) + 1);
  }
  return listClaudeAccounts().map((account) => {
    const state = claudeAccountStates(now).find(entry => entry.id === account.id)!;
    return {
      account,
      status: lastClaudeAuthStatus(account.id),
      available: state.available,
      limited: isAccountLimited(state, now),
      limitedUntil: state.limitedUntil,
      block: claudeAccountBlock(account.id, now),
      usage: state.usage,
      activeTurns: state.activeTurns,
      conversations: counts.get(account.id) ?? 0,
      subscriptionEndsAt: state.subscriptionEndsAt ?? null,
      paused: state.paused ?? false,
    };
  });
}

function accountState(report: Pick<ClaudeAccountReport, "status" | "block" | "limited"> & { ended: boolean }): { state: ClaudeAccountState; detail: string | null } {
  if (report.ended) return { state: "ended", detail: null };
  if (report.block) return { state: "blocked", detail: report.block.reason };
  if (!report.status) return { state: "unchecked", detail: null };
  if (!report.status.loggedIn) return { state: "signed_out", detail: null };
  if (!isSubscriptionAuth(report.status)) return { state: "not_subscription", detail: report.status.authMethod ?? null };
  if (report.limited) return { state: "limited", detail: null };
  return { state: "ready", detail: null };
}

/**
 * The Accounts screen's Claude data, from what is already known (nothing is
 * checked or fetched here; refreshCombinedUsage does that). Accounts show
 * their real usage; where new work goes follows routing, dev overrides included.
 */
export function claudeAccountsInfo(currentConvId: string | null = null, now = Date.now()): ClaudeAccountsInfo {
  const settings = claudeRoutingSettings();
  const states = claudeAccountStates(now, settings);
  const routed = applyDevRoutingOverrides(states, now, { ...DEFAULT_ROUTING_POLICY, mode: settings.mode });
  const warmSince = now - routed.policy.cacheTtlMs;
  const byAccount = new Map<string, AccountConversationInfo[]>();
  for (const [convId, entry] of loadAssignments()) {
    // Hidden app conversations are never shown (docs/app-api.md).
    if (isHiddenConversation(convId)) continue;
    const running = runningConversations.get(convId)?.has(entry.account) ?? false;
    const warm = entry.lastUsedAt >= warmSince;
    if (!running && !warm) continue;
    const list = byAccount.get(entry.account) ?? [];
    list.push({ convId, lastUsedAt: entry.lastUsedAt, running, warm });
    byAccount.set(entry.account, list);
  }
  const accounts = listClaudeAccounts().map((account): ClaudeAccountInfo => {
    const state = states.find(entry => entry.id === account.id)!;
    const status = lastClaudeAuthStatus(account.id);
    const block = claudeAccountBlock(account.id, now);
    const { state: accountStateName, detail } = accountState({ status, block, limited: isAccountLimited(state, now), ended: isSubscriptionEnded(state, now) });
    const signedIn = status !== null && isSubscriptionAuth(status);
    const updatedAt = getAccountUsageUpdatedAt(account.id);
    const webSession = webSessionProblem(account.id);
    const tokenProblem = account.token ? claudeTokenRejection(account.id, now)?.detail ?? status?.tokenProblem : undefined;
    return {
      id: account.id,
      email: status?.email ?? null,
      plan: status?.subscriptionType ?? null,
      configDir: displayPath(account.configDir),
      state: accountStateName,
      stateDetail: detail,
      limitedUntil: state.limitedUntil,
      blockedUntil: block?.until ?? null,
      usage: state.usage,
      usageUpdatedAt: updatedAt > 0 ? updatedAt : null,
      activeTurns: state.activeTurns,
      conversations: (byAccount.get(account.id) ?? []).sort((a, b) => Number(b.running) - Number(a.running) || b.lastUsedAt - a.lastUsedAt),
      loginCommand: !signedIn && !block && !state.available && !isSubscriptionEnded(state, now) ? claudeLoginCommand(account) : null,
      credits: apiCreditAccountCredits(account.id, new Set(activeCreditTurns.keys()), now),
      ...(webSession ? { webSession } : {}),
      ...(state.subscriptionEndsAt != null ? { subscriptionEndsAt: state.subscriptionEndsAt } : {}),
      ...(state.paused ? { paused: true } : {}),
      ...(account.token ? { token: { expiresAt: claudeTokenExpiresAt(account.token), ...(tokenProblem ? { problem: tokenProblem } : {}) } } : {}),
    };
  });
  const current = currentConvId ? getConversationAccount(currentConvId) : null;
  return {
    proxied: isProviderProxied("anthropic"),
    accounts,
    combined: getCombinedUsage(now),
    routing: { ...routed.policy },
    nextNewWork: accounts.length > 1 ? routeNewWork(routed.states, now, routed.policy) : null,
    ...(currentConvId ? {
      currentConversation: {
        convId: currentConvId,
        account: current?.account ?? null,
        lastUsedAt: current?.lastUsedAt ?? null,
        warm: current !== null && current.lastUsedAt >= warmSince,
      },
    } : {}),
  };
}
