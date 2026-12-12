/**
 * The owner's Claude routing settings, changeable while the daemon runs
 * (docs/claude-accounts.md, "Changing routing"): the routing mode and, per
 * account, when its subscription ends and whether it is paused. They live in
 * config/config.json (`providers.anthropic.routing` and
 * `providers.anthropic.accounts`), read again at every routing decision, so a
 * change from `/account claude route|ends|pause|resume` (or an edit to the
 * file) applies to the next turn without a restart.
 */

import { readExocortexConfig, updateExocortexConfig, type AnthropicAccountConfig } from "@exocortex/shared/config";
import type { ClaudeRoutingMode } from "@exocortex/shared/protocol";
import { listClaudeAccounts } from "./accounts";

export interface ClaudeAccountSettings {
  /** When its subscription ends (ms); null when not set or not a date. */
  subscriptionEndsAt: number | null;
  paused: boolean;
}

export interface ClaudeRoutingSettings {
  mode: ClaudeRoutingMode;
  accounts: Record<string, ClaudeAccountSettings>;
}

const NO_ACCOUNT_SETTINGS: ClaudeAccountSettings = { subscriptionEndsAt: null, paused: false };

function parseTime(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}

export function claudeRoutingSettings(): ClaudeRoutingSettings {
  const anthropic = readExocortexConfig().providers?.anthropic;
  const routing = anthropic?.routing;
  const prefer = typeof routing?.prefer === "string" ? routing.prefer.trim() : "";
  const mode: ClaudeRoutingMode = routing?.mode === "order" ? { kind: "order" }
    : routing?.mode === "prefer" && prefer ? { kind: "prefer", account: prefer }
    : { kind: "pace" };
  const accounts: Record<string, ClaudeAccountSettings> = {};
  for (const [id, entry] of Object.entries(anthropic?.accounts ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    accounts[id] = { subscriptionEndsAt: parseTime(entry.subscriptionEndsAt), paused: entry.paused === true };
  }
  return { mode, accounts };
}

export function accountSettings(settings: ClaudeRoutingSettings, id: string): ClaudeAccountSettings {
  return settings.accounts[id] ?? NO_ACCOUNT_SETTINGS;
}

/**
 * The time an `ends` argument names: an ISO 8601 time, or a bare date
 * (YYYY-MM-DD) meaning the end of that day in local time. Null when it is
 * neither.
 */
export function parseSubscriptionEnd(text: string): number | null {
  const trimmed = text.trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (day) {
    const end = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 23, 59, 59, 0);
    return Number.isFinite(end.getTime()) && end.getDate() === Number(day[3]) ? end.getTime() : null;
  }
  // A time needs a date and an explicit offset or Z: no guessing whose clock it is.
  if (!/^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) return null;
  return parseTime(trimmed);
}

function updateAccount(id: string, change: (entry: AnthropicAccountConfig) => void): void {
  updateExocortexConfig((config) => {
    const providers = config.providers ??= {};
    const anthropic = providers.anthropic ??= {};
    const accounts = anthropic.accounts ??= {};
    const entry = accounts[id] ?? {};
    change(entry);
    if (Object.keys(entry).length > 0) accounts[id] = entry;
    else delete accounts[id];
    if (Object.keys(accounts).length === 0) delete anthropic.accounts;
  });
}

export function setClaudeRoutingMode(mode: ClaudeRoutingMode): void {
  updateExocortexConfig((config) => {
    const providers = config.providers ??= {};
    const anthropic = providers.anthropic ??= {};
    anthropic.routing = mode.kind === "prefer" ? { mode: "prefer", prefer: mode.account } : { mode: mode.kind };
  });
}

/** Set (an ISO time, kept as given) or clear (null) the account's subscription end. */
export function setClaudeSubscriptionEnd(id: string, endsAt: string | null): void {
  updateAccount(id, (entry) => {
    if (endsAt === null) delete entry.subscriptionEndsAt;
    else entry.subscriptionEndsAt = endsAt;
  });
}

export function setClaudeAccountPaused(id: string, paused: boolean): void {
  updateAccount(id, (entry) => {
    if (paused) entry.paused = true;
    else delete entry.paused;
  });
}

/** "Tue, Dec 15, 12:00 PM", in the daemon's time zone. */
export function formatEndTime(at: number): string {
  return new Date(at).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "pace", "order", "prefer max2": the mode as `/account claude route` takes it. */
export function routingModeName(mode: ClaudeRoutingMode): string {
  return mode.kind === "prefer" ? `prefer ${mode.account}` : mode.kind;
}

/** The mode in plain words, for `/account claude`. */
export function describeRoutingMode(mode: ClaudeRoutingMode): string {
  switch (mode.kind) {
    case "pace": return "new work goes to the account furthest behind its weekly pace";
    case "order": return "new work goes to the first account in order that can take it";
    case "prefer": return `new work goes to "${mode.account}" while it can take it, otherwise by weekly pace`;
  }
}

export interface ClaudeRoutingChange {
  action: "route" | "ends" | "pause" | "resume";
  /** The account: `prefer`'s, or the one `ends`/`pause`/`resume` change. */
  target?: string;
  mode?: ClaudeRoutingMode["kind"];
  endsAt?: string | null;
}

/** Apply `/account claude route|ends|pause|resume`: what changed, in plain words, or why it cannot. */
export function changeClaudeRouting(change: ClaudeRoutingChange, now = Date.now()): { done: string } | { error: string } {
  const target = change.target?.trim() ?? "";
  const known = listClaudeAccounts().map(account => account.id);
  const unknown = (id: string) => ({ error: `There is no Claude account "${id}" (accounts: ${known.join(", ")}).` });
  if (change.action === "route") {
    if (change.mode === "prefer") {
      if (!target) return { error: "Usage: /account claude route prefer <account>" };
      if (!known.includes(target)) return unknown(target);
      setClaudeRoutingMode({ kind: "prefer", account: target });
    } else if (change.mode === "pace" || change.mode === "order") {
      setClaudeRoutingMode({ kind: change.mode });
    } else {
      return { error: "Usage: /account claude route pace | order | prefer <account>" };
    }
    const mode = claudeRoutingSettings().mode;
    return { done: `Routing is now ${routingModeName(mode)}: ${describeRoutingMode(mode)}.` };
  }
  if (!target) return { error: `Usage: /account claude ${change.action} <account>${change.action === "ends" ? " <date|time|clear>" : ""}` };
  if (!known.includes(target)) return unknown(target);
  if (change.action === "pause" || change.action === "resume") {
    setClaudeAccountPaused(target, change.action === "pause");
    return { done: change.action === "pause"
      ? `Paused "${target}": it takes no new work; its conversations stay while their cache is warm.`
      : `Resumed "${target}": it takes new work again.` };
  }
  const raw = change.endsAt?.trim() ?? "";
  if (!raw || raw === "clear" || raw === "none") {
    setClaudeSubscriptionEnd(target, null);
    return { done: `Cleared "${target}"'s subscription end.` };
  }
  const at = parseSubscriptionEnd(raw);
  if (at === null) return { error: `Not a date: "${raw}". Give YYYY-MM-DD (the end of that day) or an ISO time with an offset, e.g. 2026-12-15T12:00:00-05:00.` };
  setClaudeSubscriptionEnd(target, /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(at).toISOString() : raw);
  const when = formatEndTime(at);
  return { done: at <= now
    ? `"${target}"'s subscription ended ${when}: it takes no new turns.`
    : `"${target}"'s subscription ends ${when}: its weekly usage is paced to run out by then, and it takes no new turns after.` };
}
