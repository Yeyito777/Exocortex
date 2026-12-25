/**
 * Which Claude account runs a turn. Pure decisions over account and
 * conversation snapshots; account-pool.ts gathers the snapshots.
 *
 * A conversation's prompt cache lives with the account (organization) that
 * wrote it, so a conversation stays on its account while that cache is warm,
 * while its Claude Code process is alive, and always while it has background
 * tasks. It moves only when its account cannot serve it (logged out, blocked,
 * or at a limit), or when its cache is already cold and moving clearly helps.
 *
 * New work goes by weekly pace: each account's urgency is the weekly headroom
 * it has left divided by the time until that window resets, the burn rate it
 * needs to use its budget up by its reset. The account furthest behind its
 * pace takes the work, so the accounts converge to the same pace and run out
 * near their own resets, together rather than one after the other. Urgency is
 * damped as an account nears its 5-hour floor, so bursts hand off before a
 * 5-hour window blocks. Near-ties go to the account running fewer turns,
 * since usage readings lag a burst. Floors keep an account out of new work
 * before a window blocks it.
 *
 * A Fable turn (`fable`) is judged by the account's Fable allowance too
 * (`usage.fable`, a share of its weekly limit): an account out of it cannot
 * serve the turn though its other models go on, and its pace is that of the
 * tighter of the weekly limit and the allowance.
 *
 * An account whose subscription ends (`subscriptionEndsAt`, e.g. one set not
 * to renew) loses its headroom then rather than at its weekly reset: its pace
 * counts the time to whichever comes first, so new work goes to it first and
 * uses its headroom up by the end. Once it has ended it takes no new turns.
 *
 * The owner can change how new work is placed while the daemon runs
 * (`policy.mode`, routing-settings.ts): `pace` as above, `order` (the first
 * account in order that can take it) or `prefer` one account while it can.
 * A paused account takes no new work. Stickiness (rules for a conversation
 * already on an account) is the same in every mode.
 */

import type { UsageData, UsageWindow } from "../../messages";
import type { ClaudeRoutingMode } from "@exocortex/shared/protocol";

export interface AccountRouteState {
  id: string;
  /** Signed in with a Claude subscription and not blocked: it can count toward capacity. */
  available: boolean;
  /** Claude Code rejected requests on a usage window: no new turns until this time (ms). */
  limitedUntil: number | null;
  usage: UsageData | null;
  /** Turns running on this account now (ties only). */
  activeTurns: number;
  /** When its Claude subscription ends (ms), if it is set to: its weekly headroom is lost then. */
  subscriptionEndsAt?: number | null;
  /** The owner keeps it out of new work; its conversations stay while their cache is warm. */
  paused?: boolean;
}

export interface ConversationRouteState {
  /** Account the conversation last ran on, if any. */
  account: string | null;
  /** When its last request on that account was made (ms). */
  lastUsedAt: number | null;
  /** Its Claude Code process is still open. */
  liveProcess: boolean;
  /** Its Claude Code process has background tasks running (or a turn of its own pending). */
  backgroundWork: boolean;
}

export interface RoutingPolicy {
  /** How long an idle conversation's prompt cache stays warm. */
  cacheTtlMs: number;
  /** New work needs at least this much 5-hour headroom (percent points). */
  fiveHourFloor: number;
  /** New work needs at least this much weekly headroom (percent points). */
  weeklyFloor: number;
  /** 5-hour headroom from which weekly urgency counts in full; it fades linearly to 0 at the floor. */
  fiveHourComfort: number;
  /** Scores within this fraction of the best tie, broken by fewer running turns. */
  scoreTie: number;
  /** A cold conversation moves only to an account scoring at least this many times its own. */
  coldMoveRatio: number;
  /** New Fable work needs at least this much of the account's Fable allowance left (percent points of the allowance). */
  fableFloor: number;
  /** How new work picks an account. */
  mode: ClaudeRoutingMode;
}

/**
 * Claude Code 2.1.x writes the main conversation's cache with a one-hour TTL
 * on a Claude subscription within its limits ("Unset = automatic: 1 hour on a
 * Claude subscription", its `promptCacheTtl` setting; SDK turns count as the
 * main conversation). It may use five minutes for some requests, so one hour
 * is the conservative bound: a conversation is never treated as cold early.
 */
export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  cacheTtlMs: 60 * 60_000,
  fiveHourFloor: 10,
  weeklyFloor: 10,
  fiveHourComfort: 40,
  scoreTie: 0.1,
  coldMoveRatio: 1.25,
  fableFloor: 10,
  mode: { kind: "pace" },
};

const HOUR = 60 * 60_000;
/** A weekly window that has not started yet runs this long from first use. */
const WEEK = 7 * 24 * HOUR;

export type RouteReason =
  | "new"
  | "background-tasks"
  | "live-process"
  | "cache-warm"
  | "sticky"
  | "cold-move"
  | "account-unavailable"
  | "account-limited"
  | "no-alternative";

export interface RouteDecision {
  account: string;
  reason: RouteReason;
  /** Set when the conversation moves off the account it last ran on. */
  movedFrom?: string;
  /** Short human-readable explanation, for logs and the switch notice. */
  detail: string;
}

interface WindowView {
  /** Remaining percent points (100 − utilization), after a passed reset. */
  headroom: number;
  /** Time until the window resets, null when unknown or passed. A window at 0% still counts down. */
  resetsIn: number | null;
}

function windowView(window: UsageWindow | null | undefined, now: number): WindowView {
  if (!window) return { headroom: 100, resetsIn: null };
  if (window.resetsAt !== null && window.resetsAt <= now) return { headroom: 100, resetsIn: null };
  return { headroom: Math.max(0, 100 - window.utilization), resetsIn: window.resetsAt === null ? null : window.resetsAt - now };
}

interface AccountView {
  state: AccountRouteState;
  index: number;
  fiveHour: WindowView;
  weekly: WindowView;
  /** A Fable turn: the account's Fable allowance; null otherwise. */
  fable: WindowView | null;
  /** A Fable turn on an account whose plan limits allow it but whose Fable allowance is used up. */
  fableOut: boolean;
  /** The weekly headroom the pace counts: for a Fable turn no more than the allowance has left, in weekly points. */
  paceHeadroom: number;
  /** Time left to use the weekly headroom: until its reset (or a full week from first use), or its subscription's end if sooner. */
  weeklySpan: number;
  /** `weeklySpan` runs to the subscription's end, not the weekly reset. */
  spanToSubscriptionEnd: boolean;
  /** Its subscription has ended: no new turns. */
  ended: boolean;
  /** Weekly headroom per hour left: the pace that uses it up right at its reset. */
  urgency: number;
  /** Urgency damped near the 5-hour floor; the highest takes new work. */
  score: number;
  /** Can take a turn at all. */
  usable: boolean;
  /** Usable and above both floors: can take new work. */
  eligible: boolean;
}

/** Whether the account's subscription has ended (`subscriptionEndsAt` passed). */
export function isSubscriptionEnded(state: AccountRouteState, now: number): boolean {
  return state.subscriptionEndsAt != null && state.subscriptionEndsAt <= now;
}

export function isAccountLimited(state: AccountRouteState, now: number): boolean {
  if (state.limitedUntil !== null && state.limitedUntil > now) return true;
  const usage = state.usage;
  for (const window of [usage?.fiveHour, usage?.sevenDay]) {
    if (window && window.utilization >= 100 && (window.resetsAt === null || window.resetsAt > now)) return true;
  }
  return false;
}

/** A refusal without a reading creates a 100% window with no reset.
 * Once its short hold passes, let the next Fable turn probe the account
 * again. A reported reset still governs a full window. */
function fableWindow(state: AccountRouteState, now: number) {
  const fable = state.usage?.fable;
  if (fable?.resetsAt === null && fable.limitedUntil != null && fable.limitedUntil <= now && fable.utilization >= 100) return null;
  return fable;
}

/** Whether the account is out of Fable allowance: a Fable request was refused, or the allowance reads full. */
export function isFableLimited(state: AccountRouteState, now: number): boolean {
  const fable = fableWindow(state, now);
  if (!fable) return false;
  if (fable.limitedUntil != null && fable.limitedUntil > now) return true;
  return fable.utilization >= 100 && (fable.resetsAt === null || fable.resetsAt > now);
}

/** When an account out of Fable allowance has some again; `now` when it is not out, null when it does not say. */
export function fableUsableAt(state: AccountRouteState, now: number): number | null {
  const fable = state.usage?.fable;
  if (!fable || !isFableLimited(state, now)) return now;
  let at = fable.limitedUntil != null && fable.limitedUntil > now ? fable.limitedUntil : now;
  if (fable.utilization >= 100) {
    if (fable.resetsAt === null) return at > now ? at : null;
    if (fable.resetsAt > now) at = Math.max(at, fable.resetsAt);
  }
  return at;
}

/** Whether some signed-in account can take a Fable turn now: under its plan limits and with Fable allowance left. */
export function fableAllowanceOpen(states: readonly AccountRouteState[], now: number): boolean {
  return states.some(state => state.available && !isAccountLimited(state, now) && !isFableLimited(state, now));
}

/** The soonest a signed-in account has Fable allowance again; null when none says. */
export function fableAllowanceBackAt(states: readonly AccountRouteState[], now: number): number | null {
  const times = states
    .filter(state => state.available)
    .map(state => fableUsableAt(state, now))
    .filter((at): at is number => at !== null && at > now);
  return times.length > 0 ? Math.min(...times) : null;
}

/**
 * When a limited account can take turns again: the last of its rejection and
 * its full windows' resets. `now` when it is not limited; null when a full
 * window's reset is unknown.
 */
export function accountUsableAt(state: AccountRouteState, now: number): number | null {
  let at = now;
  if (state.limitedUntil !== null && state.limitedUntil > now) at = state.limitedUntil;
  const usage = state.usage;
  for (const window of [usage?.fiveHour, usage?.sevenDay]) {
    if (!window || window.utilization < 100) continue;
    if (window.resetsAt === null) return null;
    if (window.resetsAt > now) at = Math.max(at, window.resetsAt);
  }
  return at;
}

/** The soonest a signed-in account can take turns again (`now` if one can already); null when none says. */
export function subscriptionsUsableAt(states: readonly AccountRouteState[], now: number): number | null {
  const times = states
    .filter(state => state.available)
    .map(state => accountUsableAt(state, now))
    .filter((at): at is number => at !== null);
  return times.length > 0 ? Math.min(...times) : null;
}

/** 0 at the 5-hour floor, rising linearly to 1 at the comfort level. */
function fiveHourDamping(headroom: number, policy: RoutingPolicy): number {
  const span = policy.fiveHourComfort - policy.fiveHourFloor;
  if (span <= 0) return headroom >= policy.fiveHourFloor ? 1 : 0;
  return Math.min(1, Math.max(0, (headroom - policy.fiveHourFloor) / span));
}

function viewOf(state: AccountRouteState, index: number, now: number, policy: RoutingPolicy, forFable: boolean): AccountView {
  const fiveHour = windowView(state.usage?.fiveHour, now);
  const weekly = windowView(state.usage?.sevenDay, now);
  const fable = forFable ? windowView(fableWindow(state, now), now) : null;
  const ended = isSubscriptionEnded(state, now);
  const usable = state.available && !ended && !isAccountLimited(state, now) && !(forFable && isFableLimited(state, now));
  const eligible = usable && !state.paused && fiveHour.headroom >= policy.fiveHourFloor && weekly.headroom >= policy.weeklyFloor
    && (fable === null || fable.headroom >= policy.fableFloor);
  // The allowance is a share of the weekly limit: what it has left, in weekly points.
  const paceHeadroom = fable === null ? weekly.headroom
    : Math.min(weekly.headroom, fable.headroom * (state.usage?.fable?.allowanceOfWeekly ?? 100) / 100);
  // A window not started yet begins a full week at first use. A subscription
  // ending before the reset takes the headroom with it, so the pace runs to
  // its end. At least a minute, so an imminent end ranks high without
  // dividing by zero.
  const toReset = weekly.resetsIn ?? WEEK;
  const toEnd = state.subscriptionEndsAt != null && !ended ? state.subscriptionEndsAt - now : null;
  const spanToSubscriptionEnd = toEnd !== null && toEnd < toReset;
  const weeklySpan = Math.max(60_000, spanToSubscriptionEnd ? toEnd : toReset);
  const urgency = paceHeadroom / (weeklySpan / HOUR);
  const score = urgency * fiveHourDamping(fiveHour.headroom, policy);
  const fableOut = forFable && state.available && !isAccountLimited(state, now) && isFableLimited(state, now);
  return { state, index, fiveHour, weekly, fable, fableOut, paceHeadroom, weeklySpan, spanToSubscriptionEnd, ended, urgency, score, usable, eligible };
}

/**
 * Rank candidates for new work. By pace: the highest score first, except that
 * scores within `scoreTie` of the best count as a tie, broken by the fewest
 * running turns (usage readings lag, so a burst would otherwise all land on
 * one account), then the higher score, then the account order. In `order`
 * mode, account order; in `prefer` mode, its account first, the rest by pace.
 */
function rank(candidates: AccountView[], policy: RoutingPolicy): AccountView[] {
  if (policy.mode.kind === "order") return [...candidates].sort((a, b) => a.index - b.index);
  const paced = rankByPace(candidates, policy);
  const mode = policy.mode;
  if (mode.kind !== "prefer") return paced;
  const preferred = paced.find(view => view.state.id === mode.account);
  return preferred ? [preferred, ...paced.filter(view => view !== preferred)] : paced;
}

function rankByPace(candidates: AccountView[], policy: RoutingPolicy): AccountView[] {
  const byScore = [...candidates].sort((a, b) => b.score - a.score || a.index - b.index);
  const top = byScore[0]?.score ?? 0;
  const tied = byScore.filter(view => view.score >= top * (1 - policy.scoreTie))
    .sort((a, b) => a.state.activeTurns - b.state.activeTurns || b.score - a.score || a.index - b.index);
  return [...tied, ...byScore.filter(view => !tied.includes(view))];
}

function best(views: AccountView[], policy: RoutingPolicy): AccountView | null {
  const eligible = views.filter(view => view.eligible);
  if (eligible.length > 0) return rank(eligible, policy)[0];
  // Every usable account is below a floor or paused: still run, on the one
  // with the most headroom left (weekly first, unpaused before paused),
  // rather than refuse.
  const usable = views.filter(view => view.usable);
  if (usable.length === 0) return null;
  return [...usable].sort((a, b) =>
    Number(a.state.paused ?? false) - Number(b.state.paused ?? false)
    || Math.min(b.paceHeadroom, b.fiveHour.headroom) - Math.min(a.paceHeadroom, a.fiveHour.headroom)
    || b.paceHeadroom - a.paceHeadroom || a.index - b.index)[0];
}

function whyUnfit(view: AccountView, policy: RoutingPolicy): string {
  const id = `"${view.state.id}"`;
  if (view.ended) return `${id}'s subscription has ended`;
  if (!view.state.available) return `${id} is signed out or blocked`;
  if (!view.usable) return view.fable !== null && view.fableOut ? `${id} is out of Fable allowance` : `${id} is at a usage limit`;
  if (view.state.paused) return `${id} is paused`;
  if (view.weekly.headroom < policy.weeklyFloor) return `${id} is below the weekly floor`;
  if (view.fable !== null && view.fable.headroom < policy.fableFloor) return `${id} is below the Fable floor`;
  return `${id} is below the 5-hour floor`;
}

/** "6.2 days", "5 hours", "40 minutes". */
function formatSpan(ms: number): string {
  const [value, unit] = ms >= 24 * HOUR ? [ms / (24 * HOUR), "day"] : ms >= HOUR ? [ms / HOUR, "hour"] : [ms / 60_000, "minute"];
  const shown = Number(value.toFixed(unit === "minute" ? 0 : 1));
  return `${shown} ${unit}${shown === 1 ? "" : "s"}`;
}

/**
 * Why `ahead` scores above `behind`: further behind its weekly pace, or else
 * `behind` is deep into its 5-hour window. `subject` names `ahead`
 * ("it is furthest", "\"max2\" is further"), `fiveHourOf` is `behind`'s
 * possessive ("its", "\"main\"'s").
 */
function paceReason(ahead: AccountView, behind: AccountView, subject: string, fiveHourOf: string): string {
  if (ahead.urgency > behind.urgency) {
    const pace = (view: AccountView) => `${Math.round(view.paceHeadroom)}%`;
    const span = (view: AccountView) => `${formatSpan(view.weeklySpan)}${view.spanToSubscriptionEnd ? " until its subscription ends" : ""}`;
    return `${subject} behind its weekly pace (${pace(ahead)} left over ${span(ahead)} vs ${pace(behind)} over ${span(behind)})`;
  }
  return `${fiveHourOf} 5-hour usage is at ${Math.round(100 - behind.fiveHour.headroom)}%`;
}

/** Why `chosen` won over the other accounts, for logs and notices. */
function explainChoice(chosen: AccountView, views: AccountView[], policy: RoutingPolicy): string {
  const others = views.filter(view => view !== chosen);
  if (!chosen.eligible) return `every account is below a usage floor${views.some(view => view.state.paused) ? " or paused" : ""}; "${chosen.state.id}" has the most headroom`;
  const unfit = others.filter(view => !view.eligible).map(view => whyUnfit(view, policy));
  const runnerUp = rank(others.filter(view => view.eligible), policy)[0];
  const mode = policy.mode;
  let why: string | null = null;
  if (mode.kind === "order") why = "first in account order (routing by order)";
  else if (mode.kind === "prefer" && mode.account === chosen.state.id) why = "routing prefers it";
  else if (runnerUp) {
    const tie = runnerUp.score >= Math.max(chosen.score, runnerUp.score) * (1 - policy.scoreTie);
    if (tie && chosen.state.activeTurns < runnerUp.state.activeTurns) why = "it runs fewer turns (pace tie)";
    else if (chosen.score > runnerUp.score) why = paceReason(chosen, runnerUp, "it is furthest", `"${runnerUp.state.id}"'s`);
    else why = "first in account order (pace tie)";
  }
  // Preferred but unable to take it: by pace instead, and why.
  if (mode.kind === "prefer" && mode.account !== chosen.state.id) {
    const preferred = others.find(view => view.state.id === mode.account);
    why = preferred ? `${why ?? "the only other account"} (preferred ${whyUnfit(preferred, policy)})` : `${why ?? "the only account"} (preferred "${mode.account}" is not an account)`;
    return [why, ...unfit.filter(text => !preferred || !text.startsWith(`"${preferred.state.id}"`))].join("; ");
  }
  return [why, ...unfit].filter(Boolean).join("; ") || "the only account";
}

function describeWindowLimit(view: AccountView, policy: RoutingPolicy): string {
  if (view.weekly.headroom < policy.weeklyFloor) return `its weekly usage is at ${Math.round(100 - view.weekly.headroom)}%`;
  if (view.fable !== null && view.fable.headroom < policy.fableFloor) return `its Fable allowance is at ${Math.round(100 - view.fable.headroom)}%`;
  if (view.fiveHour.headroom < policy.fiveHourFloor) return `its 5-hour usage is at ${Math.round(100 - view.fiveHour.headroom)}%`;
  return "it is near a limit";
}

/** Pick the account for new work: a new conversation, a subagent, or a helper request. */
export function chooseAccountForNewWork(
  accounts: AccountRouteState[],
  now: number,
  policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
  fable = false,
): AccountRouteState | null {
  const views = accounts.map((state, index) => viewOf(state, index, now, policy, fable));
  return best(views, policy)?.state ?? null;
}

/** Like chooseAccountForNewWork, with why that account was picked. */
export function routeNewWork(
  accounts: AccountRouteState[],
  now: number,
  policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
  fable = false,
): { account: string; detail: string } | null {
  const views = accounts.map((state, index) => viewOf(state, index, now, policy, fable));
  const chosen = best(views, policy);
  return chosen ? { account: chosen.state.id, detail: explainChoice(chosen, views, policy) } : null;
}

/** Pick the account for a conversation's next turn; `fable`: the turn runs a Fable model. */
export function routeConversation(
  conversation: ConversationRouteState,
  accounts: AccountRouteState[],
  now: number,
  policy: RoutingPolicy = DEFAULT_ROUTING_POLICY,
  fable = false,
): RouteDecision {
  const views = accounts.map((state, index) => viewOf(state, index, now, policy, fable));
  const fallback = views[0]?.state.id ?? "main";
  const current = conversation.account ? views.find(view => view.state.id === conversation.account) : undefined;
  const target = best(views, policy);

  if (!current) {
    // New to Claude, or its account was removed.
    const account = target?.state.id ?? fallback;
    const movedFrom = conversation.account && conversation.account !== account ? conversation.account : undefined;
    return {
      account,
      reason: "new",
      ...(movedFrom ? { movedFrom } : {}),
      detail: movedFrom
        ? `account "${movedFrom}" is no longer configured`
        : target ? explainChoice(target, views, policy) : "no account can take it",
    };
  }

  const id = current.state.id;
  // Moving would stop its running background tasks. Out of Fable allowance its
  // process cannot run the turn at all, so the tasks do not hold it there.
  if (conversation.backgroundWork && !current.fableOut) return { account: id, reason: "background-tasks", detail: "background tasks are running" };

  const stay = (reason: RouteReason, detail: string): RouteDecision => ({ account: id, reason, detail });
  const move = (to: AccountView, reason: RouteReason, detail: string): RouteDecision => ({
    account: to.state.id, reason, movedFrom: id, detail,
  });

  if (!current.usable) {
    const reason: RouteReason = current.state.available && !current.ended ? "account-limited" : "account-unavailable";
    const detail = current.ended ? `"${id}"'s subscription has ended`
      : !current.state.available ? `"${id}" is signed out or blocked`
      : current.fableOut ? `"${id}" is out of Fable allowance` : `"${id}" is at a usage limit`;
    if (!target || target.state.id === id) return stay("no-alternative", `${detail} and no other account can take it`);
    return move(target, reason, detail);
  }

  if (conversation.liveProcess) return stay("live-process", "its Claude Code process is still running");
  const warm = conversation.lastUsedAt !== null && now - conversation.lastUsedAt < policy.cacheTtlMs;
  if (warm) return stay("cache-warm", "its prompt cache is warm");

  // Cold cache: the next turn rewrites the cache wherever it runs, so moving
  // costs nothing extra. Move only when it clearly helps: its account is near
  // a limit, or another account scores clearly higher (the margin keeps
  // conversations from ping-ponging between accounts at about the same pace).
  if (!target || target.state.id === id) return stay("sticky", "its account is still the best choice");
  if (!current.eligible) {
    if (!target.eligible) return stay("sticky", "no other account has more room");
    const why = current.state.paused ? "its account is paused" : describeWindowLimit(current, policy);
    return move(target, "cold-move", `${why} and its cache was cold`);
  }
  // Order and prefer modes name the account new work goes to: a cold
  // conversation follows it, as it costs nothing extra.
  const mode = policy.mode;
  if (mode.kind === "order") return move(target, "cold-move", "routing goes by account order, and the cache was cold");
  if (mode.kind === "prefer" && target.state.id === mode.account) return move(target, "cold-move", `routing prefers "${mode.account}", and the cache was cold`);
  if (target.score > current.score && target.score >= policy.coldMoveRatio * current.score) {
    const why = paceReason(target, current, `"${target.state.id}" is further`, "its");
    return move(target, "cold-move", `${why}, and the cache was cold`);
  }
  return stay("sticky", "its account is still a good choice");
}

/** The transcript notice for a turn that moved to another account. */
export function accountSwitchNotice(decision: RouteDecision): string {
  return `Claude account switched from "${decision.movedFrom}" to "${decision.account}": ${decision.detail}.`;
}
