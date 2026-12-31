/**
 * Accounts screen: every Claude, OpenAI and Gemini account as one row of a small
 * table on a card drawn over the chat, opened with /accounts or `g a` in
 * normal mode. Providers with a subscription come first (a Claude plan, a
 * ChatGPT plan, a Google AI plan), then those used only through API keys or
 * credits; otherwise Claude, OpenAI, Gemini. Every section shares the table's
 * columns, its headings' labels included. A row is a state dot, the account,
 * and its 5-hour and weekly usage with the time to each reset; a short word replaces the bars when the
 * account cannot be used. A Fable column follows while some Claude account
 * reports a Fable allowance (the share of its weekly limit Fable models draw
 * on), and a Resets column while one has free limit resets left (how many,
 * and the time until the nearest expires). A Credits column follows for accounts with prepaid
 * API credits (a Claude plan's, through the API-credit fallback; OpenAI's
 * `providers.openai.credit`): the balance, then the time until each grant
 * expires, the balance in bold blue with a ◀ while turns spend it, red under
 * a tenth of what was granted (a red $0 once none is left), with a leading ≈ while it is only an estimate
 * (never synced from the console, or synced hours ago), and a muted
 * "sign-in needed" when the console session it is read through is signed
 * out. The account this conversation runs on (OpenAI:
 * the current login) is highlighted and the one new work goes to is tagged. A
 * dim note under the table says how to sign an account in, only when there
 * is something to say. Data comes from
 * the daemon's `accounts` command, which keeps pushing snapshots while the
 * screen is open. The TUI asks for a snapshot as soon as it
 * connects (and reconnects), and again after anything the rows show may have
 * changed, so the screen opens at once with it, the first time too and over
 * /ssh, and refreshes in place when the daemon answers; a loading line shows
 * only if it opens before that first answer. The highlight for this conversation's
 * account comes from what earlier snapshots said about it, so it shows at
 * once too, also over /ssh. Esc or q closes; j/k scroll a card cut short by a
 * small terminal. While Claude goes through /proxy, the Claude rows are the
 * remote's accounts (its pool routes this machine's turns too) and the note
 * says so, or that the link is down. Gemini's section follows the active
 * Antigravity CLI sign-in and its plan: a row with the
 * limits Neon, Hydrogen and Flash share (the usage bars'), and an Argon row
 * for Argon's own; a limit the CLI does not list is crossed out.
 */

import type { AccountCredits, AccountsEvent, AccountsSnapshot, Event, ClaudeAccountInfo, ClaudeAccountsInfo, ClaudeWebSessionProblem, GeminiAccountInfo, GeminiQuotaWindows, ProviderProxyInfo } from "./protocol";
import type { ApiKeyCredit, UsageData, UsageResetCredits, UsageWindow } from "./messages";
import type { KeyEvent } from "./input";
import type { RenderState } from "./state";
import type { ScreenRect } from "./historyimages";
import { centeredCard } from "./cardgeometry";
import { moveTo } from "./frame";
import { maybeCensorEmail } from "./privacy";
import { isUntrustedProxy } from "./provider-proxies";
import { pushSystemMessage } from "./state";
import { barFill, formatCreditCountdown, windowAfterReset } from "./statusblocks/usage";
import { theme } from "./theme";
import { termWidth, truncateToWidth } from "./textwidth";

export interface AccountsScreenState {
  /** Null while the first answer is on its way: the card shows a loading line. */
  snapshot: AccountsSnapshot | null;
  /** First content row shown when the card does not fit the terminal. */
  scroll: number;
}

/** An `accounts` request that opens the screen once its answer says it is enabled. */
export interface AccountsOpenRequest {
  reqId: string;
}

export const ACCOUNTS_UNAVAILABLE_HINT = [
  "No accounts are available to display.",
  "Add a Claude account with /account claude add <name> and sign it in with the command it prints,",
  "or sign in to OpenAI with /login openai.",
].join("\n");

export const ACCOUNTS_PROXIED_HINT = [
  "Claude goes through /proxy, and the remote's Claude accounts are not available:",
  "its link is not up yet, or its Exocortex is older and only lends its main account (update it there).",
].join("\n");

export interface AccountsRequester {
  accounts(options: { watch?: boolean; convId?: string | null }): string;
}

/**
 * Usage block, /accounts and `g a`: open the screen right away, showing the last snapshot
 * this TUI saw (or a loading line), and ask for a fresh one to watch. The
 * answer fills it in, or closes it and explains when there's nothing to show.
 */
export function requestAccountsScreen(state: RenderState, daemon: AccountsRequester): void {
  if (state.accountsScreen) return;
  const cached = state.accountsSnapshotCache?.enabled ? forCurrentConversation(state, state.accountsSnapshotCache) : null;
  state.accountsScreen = { snapshot: cached, scroll: 0 };
  watchAccounts(state, daemon);
}

function watchAccounts(state: RenderState, daemon: AccountsRequester): void {
  state.accountsOpenRequest = { reqId: daemon.accounts({ watch: true, convId: state.convId }) };
}

/** The old connection cannot answer either request. Keep an open card and its scroll position. */
export function accountsReconnected(state: RenderState, daemon: AccountsRequester): void {
  state.accountsPrefetchReqId = null;
  if (state.accountsScreen) watchAccounts(state, daemon);
  else prefetchAccounts(state, daemon);
}

/** Events after which the rows may differ: sign-ins, usage, account commands' answers, /proxy links. */
const ACCOUNTS_CHANGE_EVENTS: ReadonlySet<Event["type"]> = new Set(["tools_available", "usage_update", "auth_status", "provider_proxies"]);

export function accountsMayHaveChanged(event: Event): boolean {
  return ACCOUNTS_CHANGE_EVENTS.has(event.type);
}

/**
 * Ask for a snapshot ahead of opening, so the screen never waits a round trip.
 * Not while it is open (its watch pushes changes), and not while an earlier ask
 * is unanswered: the daemon builds the snapshot when it reaches the ask, so it
 * already reflects every event that arrives before the answer. `force` starts
 * over on a new connection, where an earlier ask may have been lost.
 */
export function prefetchAccounts(state: RenderState, daemon: AccountsRequester, options: { force?: boolean } = {}): void {
  if (state.accountsScreen || state.accountsOpenRequest) return;
  if (state.accountsPrefetchReqId && !options.force) return;
  state.accountsPrefetchReqId = daemon.accounts({ convId: state.convId });
}

/**
 * A daemon without the `accounts` command rejects the ask: say nothing. The
 * ask stays pending, so no more go out until the next connection.
 */
export function isAccountsPrefetchError(state: Pick<RenderState, "accountsPrefetchReqId">, event: Event): boolean {
  return event.type === "error" && event.reqId !== undefined && event.reqId === state.accountsPrefetchReqId;
}

export function closeAccountsScreen(state: RenderState, daemon: AccountsRequester | null): void {
  if (!state.accountsScreen && !state.accountsOpenRequest) return;
  state.accountsScreen = null;
  state.accountsOpenRequest = null;
  daemon?.accounts({ watch: false });
}

/** Remember which Claude account each conversation in the snapshot runs on. */
function rememberConversationAccounts(state: RenderState, snapshot: AccountsSnapshot): void {
  const known = state.claudeConversationAccounts;
  for (const account of snapshot.claude.accounts) {
    for (const conv of account.conversations) if (!conv.remote) known.set(conv.convId, account.id);
  }
  const current = snapshot.claude.currentConversation;
  if (current) known.set(current.convId, current.account);
}

/**
 * The snapshot as this conversation sees it: a snapshot asked for another
 * conversation (or none, like the answer to closing the screen) gets this
 * one's account from what earlier snapshots said, and no highlight when
 * none said.
 */
function forCurrentConversation(state: RenderState, snapshot: AccountsSnapshot): AccountsSnapshot {
  const convId = state.convId;
  const current = snapshot.claude.currentConversation;
  if (current?.convId === convId) return snapshot;
  const { currentConversation: _other, ...claude } = snapshot.claude;
  if (!convId || !state.claudeConversationAccounts.has(convId)) return { ...snapshot, claude };
  const account = state.claudeConversationAccounts.get(convId) ?? null;
  const entry = claude.accounts.find(info => info.id === account)?.conversations.find(conv => conv.convId === convId);
  return {
    ...snapshot,
    claude: { ...claude, currentConversation: { convId, account, lastUsedAt: entry?.lastUsedAt ?? null, warm: entry?.warm ?? false } },
  };
}

/** Apply an `accounts` event: fill in (or close and explain) for the pending request, refresh an open screen. */
export function handleAccountsEvent(state: RenderState, event: AccountsEvent): void {
  state.accountsSnapshotCache = event.snapshot;
  if (event.reqId && event.reqId === state.accountsPrefetchReqId) state.accountsPrefetchReqId = null;
  rememberConversationAccounts(state, event.snapshot);
  const request = state.accountsOpenRequest;
  if (request && event.reqId === request.reqId) {
    state.accountsOpenRequest = null;
    if (!event.snapshot.enabled) {
      state.accountsScreen = null;
      pushSystemMessage(state, event.snapshot.claude.proxied ? ACCOUNTS_PROXIED_HINT : ACCOUNTS_UNAVAILABLE_HINT, theme.muted);
      return;
    }
    state.accountsScreen ??= { snapshot: event.snapshot, scroll: 0 };
  }
  // A late answer to closing the screen names no conversation: keep this one's highlight.
  if (state.accountsScreen) state.accountsScreen.snapshot = forCurrentConversation(state, event.snapshot);
}

// ── Keys ─────────────────────────────────────────────────────────────

export type AccountsScreenKeyResult = { type: "close" } | { type: "handled" };

/** The screen owns the keyboard: Esc or q closes, j/k (or ↓/↑) scroll when the card is cut short. */
export function handleAccountsScreenKey(key: Readonly<KeyEvent>, screen: AccountsScreenState): AccountsScreenKeyResult {
  if (key.type === "escape") return { type: "close" };
  const char = key.type === "char" ? key.char : undefined;
  if (char === "q") return { type: "close" };
  const step = char === "j" || key.type === "down" ? 1 : char === "k" || key.type === "up" ? -1 : 0;
  // The renderer clamps the scroll to the content.
  if (step) screen.scroll = Math.max(0, screen.scroll + step);
  return { type: "handled" };
}

// ── Formatting ───────────────────────────────────────────────────────

function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h${mins < 10 ? "0" : ""}${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export { formatCreditCountdown };

// ── Table ────────────────────────────────────────────────────────────

type Segment = [color: string, text: string];

/** One usage column of a row: a bar, its percent and the time to its reset. */
interface UsageCell {
  pct: number;
  reset: string;
  /** The account has no such limit: a crossed-out bar, "n/a" for the percent. */
  notApplicable?: boolean;
}

/** The Credits column of a row: the balance, the countdowns to each grant's expiry, and whether turns spend it now. */
export interface CreditCell {
  amount: Segment;
  expiries: string;
  active: boolean;
  /** The console session the balance is read through is signed out. */
  signInNeeded?: boolean;
}

/** Share of the granted credits under which the balance shows red. */
const LOW_CREDIT_SHARE = 0.1;

/**
 * The Credits cell for these credits; null without any configured. With none
 * left unexpired (spent, or every grant past its expiry) it is a red `$0`, so
 * an account out of credits doesn't read as one without them.
 */
export function creditCell(credits: AccountCredits | null | undefined, now: number): CreditCell | null {
  if (!credits) return null;
  const expiries = credits.expiresAt.filter(at => at > now).sort((a, b) => a - b);
  // Nothing that expires later, and no grant that never does.
  if (expiries.length === 0 && !(credits.grantedUsd > 0 && credits.expiresAt.length === 0)) {
    return {
      amount: [theme.error, `${credits.approximate ? "≈" : ""}$0`],
      expiries: "",
      active: credits.active,
      ...(credits.signInNeeded ? { signInNeeded: true } : {}),
    };
  }
  const color = credits.active ? theme.bold + theme.accent
    : credits.balanceUsd < credits.grantedUsd * LOW_CREDIT_SHARE ? theme.error
    : theme.success;
  return {
    amount: [color, `${credits.approximate ? "≈" : ""}$${Math.max(0, Math.round(credits.balanceUsd))}`],
    expiries: expiries.map(at => formatCreditCountdown(at - now)).join(" · "),
    active: credits.active,
    ...(credits.signInNeeded ? { signInNeeded: true } : {}),
  };
}

/** OpenAI's API-key credit grant (`providers.openai.credit`) as account credits: it expires at the end of its last day; an estimate. */
export function openAICredits(credit: ApiKeyCredit | null | undefined): AccountCredits | null {
  if (!credit?.expires) return null;
  const [year, month, day] = credit.expires.split("-").map(Number);
  return {
    balanceUsd: Math.max(0, credit.amountUsd - credit.usedUsd),
    grantedUsd: credit.amountUsd,
    expiresAt: [new Date(year, month - 1, day + 1).getTime()],
    active: false,
    approximate: true,
  };
}

/** The Resets column of a row: free limit resets left, and the time until the nearest expires ("" when it does not say). */
export interface ResetCell {
  count: string;
  expiry: string;
  /** In place of a count: why the resets cannot be read ("web session expired"). */
  note?: string;
}

/** The Resets cell for these reset grants; null when none is left. */
export function resetCell(credits: UsageResetCredits | null | undefined, now: number): ResetCell | null {
  if (!credits || credits.availableCount <= 0) return null;
  if (credits.nextExpiresAt !== null && credits.nextExpiresAt <= now) return null;
  return { count: String(credits.availableCount), expiry: credits.nextExpiresAt === null ? "" : formatCreditCountdown(credits.nextExpiresAt - now) };
}

const WEB_SESSION_NOTES: Record<ClaudeWebSessionProblem, string> = {
  missing: "no web session",
  expired: "web session expired",
  other_account: "web session is another account's",
};

/** The Resets cell of an account whose claude.ai session needs the owner (providers.anthropic.webResets). */
export function webSessionCell(problem: ClaudeWebSessionProblem | null | undefined): ResetCell | null {
  return problem ? { count: "", expiry: "", note: WEB_SESSION_NOTES[problem] } : null;
}

/** How long before a long-lived token's end the row says so. */
const TOKEN_NOTE_MS = 30 * 86_400_000;

/** What an account's row says of its long-lived token: nothing until it was refused or is about to end. */
export function tokenNote(token: ClaudeAccountInfo["token"], now: number): string | null {
  if (!token) return null;
  if (token.problem) return "token refused";
  const left = token.expiresAt - now;
  if (left > TOKEN_NOTE_MS) return null;
  return left <= 0 ? "token past its year" : `token ends ${formatDuration(left)}`;
}

interface TableRow {
  dot: string;
  name: Segment;
  /** Muted words right after the name (Gemini's plan). */
  plan?: Segment;
  /** Short words after the name: "new work", "limited" ("limited 2h" when there are no usage columns). */
  tag?: Segment;
  /** 5-hour and weekly cells, then the Fable allowance's when the account reports one; an unknown window is left blank. */
  windows?: Array<UsageCell | null>;
  /** A state that takes the usage columns' place: "blocked", "signed out". */
  note?: Segment[];
  resets?: ResetCell | null;
  credits?: CreditCell | null;
}

type ScreenLine =
  /** `columns`: the usage columns' labels; `resets`, `credits`: those labels (some row of the section has the cell). */
  | { kind: "heading"; label: string; untrusted?: boolean; columns: boolean; resets?: boolean; credits?: boolean }
  | { kind: "row"; row: TableRow }
  | { kind: "text"; segments: Segment[] }
  | { kind: "blank" };

function usageCell(window: UsageWindow | null | undefined, now: number): UsageCell | null {
  if (!window) return null;
  const pct = Math.round(window.utilization);
  return { pct, reset: window.resetsAt !== null && window.resetsAt > now ? formatDuration(window.resetsAt - now) : "" };
}

function usageCells(usage: UsageData | null | undefined, now: number, provider: "anthropic" | "openai"): Array<UsageCell | null> | undefined {
  const cell = (window?: UsageWindow | null, hold?: number | null) =>
    usageCell(window && provider === "anthropic" ? windowAfterReset(window, now, hold) : window, now);
  const fiveHour = usage?.noFiveHourLimit ? { pct: 0, reset: "", notApplicable: true } : cell(usage?.fiveHour);
  // Reported to have no Fable allowance: crossed out like a missing 5-hour limit, where the column shows at all.
  const fable = usage?.fable === null ? { pct: 0, reset: "", notApplicable: true } : cell(usage?.fable, usage?.fable?.limitedUntil);
  const cells = [fiveHour, cell(usage?.sevenDay), ...(fable ? [fable] : [])];
  return cells[0] || cells[1] || (fable && !fable.notApplicable) ? cells : undefined;
}

function claudeRow(account: ClaudeAccountInfo, claude: ClaudeAccountsInfo, now: number): TableRow {
  const holdsCurrent = claude.currentConversation?.account === account.id;
  const tags: string[] = [];
  let tagColor = theme.muted;
  let dot = theme.success;
  let note: Segment[] | undefined;
  const windows = usageCells(account.usage, now, "anthropic");
  switch (account.state) {
    case "ready": break;
    case "limited":
      dot = tagColor = theme.warning;
      // The usage columns already show when the limit resets; the time is only worth repeating without them.
      tags.push(!windows && account.limitedUntil && account.limitedUntil > now ? `limited ${formatDuration(account.limitedUntil - now)}` : "limited");
      break;
    case "blocked": {
      dot = theme.error;
      const retry = account.blockedUntil && account.blockedUntil > now ? ` · retry in ${formatDuration(account.blockedUntil - now)}` : "";
      note = [[theme.error, "blocked"], [theme.muted, `${account.stateDetail ? `: ${account.stateDetail}` : ""}${retry}`]];
      break;
    }
    case "signed_out":
      dot = theme.error;
      note = [[theme.error, "signed out"]];
      break;
    case "not_subscription":
      dot = theme.warning;
      note = [[theme.warning, "not a subscription"], [theme.muted, account.stateDetail ? ` (${account.stateDetail})` : ""]];
      break;
    case "unchecked":
      dot = theme.muted;
      // A lone account can report usage before its first sign-in check.
      if (!windows) note = [[theme.muted, "checking…"]];
      break;
    case "ended":
      dot = theme.muted;
      note = [[theme.muted, "subscription ended"]];
      break;
  }
  if (account.paused) tags.push("paused");
  const ends = account.subscriptionEndsAt;
  if (account.state !== "ended" && ends != null && ends > now) tags.push(`ends ${formatDuration(ends - now)}`);
  // A Fable request was refused while the allowance still reads under 100%: the bar alone would not say.
  const fable = account.usage?.fable;
  if (fable?.limitedUntil != null && fable.limitedUntil > now && fable.utilization < 100) tags.push("Fable out");
  // Its long-lived token: only once it needs the owner (refused, or within a month of its year's end).
  const tokenTag = tokenNote(account.token, now);
  if (tokenTag) tags.push(tokenTag);
  if (claude.nextNewWork?.account === account.id) tags.push("new work");
  return {
    dot,
    name: [holdsCurrent ? theme.bold + theme.accent : theme.text, account.id],
    tag: tags.length > 0 ? [tagColor, tags.join(" · ")] : undefined,
    windows: note ? undefined : windows,
    note,
    resets: note ? null : resetCell(account.usage?.resetCredits, now) ?? webSessionCell(account.webSession),
    credits: note ? null : creditCell(account.credits, now),
  };
}

/** Longest /proxy problem reason in the note. */
const MAX_PROXY_REASON = 48;

/** While the accounts are the /proxy remote's: a link or login problem, else whose accounts these are. */
function proxyNote(remote: NonNullable<ClaudeAccountsInfo["remote"]>): Segment[] {
  const problem = remote.state === "connecting" ? "connecting…"
    : remote.state === "disconnected" ? "down"
    : remote.message ? "cannot serve Claude"
    : null;
  if (problem) {
    // Clipped so the card keeps its table's width; /proxy has the whole reason.
    const reason = remote.message && remote.message.length > MAX_PROXY_REASON ? `${remote.message.slice(0, MAX_PROXY_REASON - 1)}…` : remote.message;
    const credits = remote.apiCredits?.active ? `; on API credits${remote.apiCredits.label ? ` ${remote.apiCredits.label}` : ""}` : "";
    return [[remote.state === "connecting" ? theme.muted : theme.error, `/proxy ${remote.alias} ${problem}`], [theme.muted, `${reason ? `: ${reason}` : ""}${credits}`]];
  }
  return [[theme.muted, `accounts on ${remote.alias} (/proxy)`]];
}

/** Where the Antigravity CLI signs in (docs/gemini.md). */
const GEMINI_LOGIN_COMMAND = "exocortexd login gemini";

/** Spent and not reset yet. */
function windowSpent(window: UsageWindow | null, now: number): boolean {
  return !!window && window.utilization >= 100 && (window.resetsAt === null || window.resetsAt > now);
}

/** A limit group's 5-hour and weekly cells; one the CLI does not list is crossed out. */
function geminiCells(group: GeminiQuotaWindows | null, now: number): UsageCell[] {
  const cell = (window: UsageWindow | null): UsageCell => usageCell(window && windowAfterReset(window, now), now) ?? { pct: 0, reset: "", notApplicable: true };
  return [cell(group?.fiveHour ?? null), cell(group?.weekly ?? null)];
}

function geminiLimitRow(name: Segment, group: GeminiQuotaWindows | null, now: number, plan?: Segment): TableRow {
  const limited = windowSpent(group?.fiveHour ?? null, now) || windowSpent(group?.weekly ?? null, now);
  return {
    dot: limited ? theme.warning : theme.success,
    name,
    ...(plan ? { plan } : {}),
    ...(limited ? { tag: [theme.warning, "limited"] as Segment } : {}),
    windows: geminiCells(group, now),
  };
}

/** Gemini's rows: the account with the shared limits, then Argon's own. */
function geminiRows(info: GeminiAccountInfo, hideSensitive: boolean, now: number): TableRow[] {
  const email = maybeCensorEmail(info.email, hideSensitive);
  const name: Segment = [info.signedIn ? theme.bold + theme.accent : theme.text, email ?? "Google account"];
  const plan: Segment | undefined = info.plan ? [theme.muted, info.plan] : undefined;
  if (!info.signedIn) return [{ dot: theme.error, name, ...(plan ? { plan } : {}), note: [[theme.error, "signed out"]] }];
  if (info.usageReadAt === null && !info.shared && !info.argon) return [{ dot: theme.muted, name, ...(plan ? { plan } : {}), note: [[theme.muted, "checking…"]] }];
  return [
    geminiLimitRow(name, info.shared, now, plan),
    ...(info.argon ? [geminiLimitRow([theme.text, "Argon"], info.argon, now)] : []),
  ];
}

/** A ChatGPT plan's name, not an API key's login or the free tier. */
function openAISubscribed(plan: string | null): boolean {
  return !!plan && plan !== "api_key" && !/free/i.test(plan);
}

/** A Google AI plan the CLI is signed in with, not the free tier. */
function geminiSubscribed(info: GeminiAccountInfo): boolean {
  return info.signedIn && !!info.plan && !/free/i.test(info.plan);
}

/** One provider's lines; `subscribed` sections come first. */
interface Section {
  subscribed: boolean;
  heading: Extract<ScreenLine, { kind: "heading" }>;
  /** The heading can carry the usage columns' labels (it heads a table). */
  table: boolean;
  body: ScreenLine[];
}

/** Everything the screen shows, top to bottom (no chrome). */
export function accountsScreenLines(state: RenderState, screen: AccountsScreenState, now = Date.now()): ScreenLine[] {
  if (!screen.snapshot) return [{ kind: "text", segments: [[theme.muted, "Loading accounts…"]] }];
  const { claude, openai } = screen.snapshot;
  const untrustedHost = (provider: ProviderProxyInfo["provider"]) =>
    state.providerProxies?.find(proxy => proxy.provider === provider && isUntrustedProxy(proxy))?.alias;
  const sections: Section[] = [];
  const notes: Segment[][] = [];

  // Claude accounts are subscriptions (an account that turns out not to be one says so in its row).
  if (claude.proxied) {
    const host = untrustedHost("anthropic");
    sections.push({
      subscribed: true, table: false,
      heading: { kind: "heading", label: host ? `Claude via ${host}` : "Claude", untrusted: !!host, columns: false },
      body: [{ kind: "text", segments: [[theme.muted, "  the remote daemon's login (/proxy)"]] }],
    });
  } else if (claude.accounts.length > 0) {
    const heading = { kind: "heading" as const, label: "Claude", columns: false, resets: false, credits: false };
    const body: ScreenLine[] = [];
    for (const account of claude.accounts) {
      const row = claudeRow(account, claude, now);
      if (row.resets) heading.resets = true;
      if (row.credits) heading.credits = true;
      body.push({ kind: "row", row });
      if (account.loginCommand) notes.push([[theme.muted, `sign in ${account.id}${claude.remote ? ` on ${claude.remote.alias}` : ""}: `], [theme.command, account.loginCommand]]);
    }
    if (claude.remote) notes.unshift(proxyNote(claude.remote));
    sections.push({ subscribed: claude.accounts.some(account => account.state !== "not_subscription"), table: true, heading, body });
  }

  const openaiHost = openai.proxied && untrustedHost("openai");
  if (openai.accounts.length > 0 || openaiHost) {
    const heading = {
      kind: "heading" as const, label: openaiHost ? `OpenAI via ${openaiHost}` : "OpenAI",
      untrusted: !!openaiHost, columns: false, credits: false,
    };
    const body: ScreenLine[] = [];
    if (openai.proxied) body.push({ kind: "text", segments: [[theme.muted, "  the remote daemon's login (/proxy)"]] });
    // A proxied bar belongs to the remote login. The account list is local.
    const usage = openai.proxied ? null : state.usageByProvider.openai ?? null;
    for (const account of openai.accounts) {
      const name = maybeCensorEmail(account.email, state.hideSensitiveInfo) ?? account.displayName ?? `account ${account.index}`;
      const credits = account.current ? creditCell(openAICredits(usage?.apiKey?.credit), now) : null;
      if (credits) heading.credits = true;
      body.push({
        kind: "row",
        row: {
          dot: account.current ? theme.success : theme.muted,
          name: [account.current ? theme.bold + theme.accent : theme.text, name],
          windows: account.current ? usageCells(usage, now, "openai") : undefined,
          credits,
        },
      });
    }
    sections.push({ subscribed: openai.accounts.some(account => openAISubscribed(account.plan)), table: openai.accounts.length > 0, heading, body });
  }

  const gemini = screen.snapshot.gemini;
  if (gemini) {
    sections.push({
      subscribed: geminiSubscribed(gemini), table: true,
      heading: {
        kind: "heading", label: gemini.proxyAlias ? `Gemini via ${gemini.proxyAlias}` : "Gemini", columns: false,
        untrusted: !!gemini.proxyAlias && gemini.proxyAlias === untrustedHost("gemini"),
      },
      body: geminiRows(gemini, state.hideSensitiveInfo, now).map(row => ({ kind: "row", row })),
    });
    if (!gemini.signedIn) {
      notes.push(gemini.proxyAlias
        ? [[theme.muted, `sign in Gemini on ${gemini.proxyAlias}: `], [theme.command, "agy acp --login"]]
        : [[theme.muted, "sign in Gemini: "], [theme.command, GEMINI_LOGIN_COMMAND]]);
    }
  }

  // Subscriptions first, then credit- and API-only providers; otherwise Claude, OpenAI, Gemini (a stable sort).
  sections.sort((a, b) => Number(b.subscribed) - Number(a.subscribed));
  const lines: ScreenLine[] = [];
  // The first table's heading carries the usage columns' labels.
  const labelled = sections.find(section => section.table);
  if (labelled) labelled.heading.columns = true;
  for (const section of sections) {
    if (lines.length > 0) lines.push({ kind: "blank" });
    lines.push(section.heading, ...section.body);
  }

  if (notes.length > 0) {
    lines.push({ kind: "blank" });
    for (const note of notes) lines.push({ kind: "text", segments: note });
  }
  return lines;
}

// ── Layout ───────────────────────────────────────────────────────────

/** Space between the table's columns. */
const COLUMN_GAP = 3;
const DOT_WIDTH = 2;
const PCT_WIDTH = 4;
const MIN_BAR_WIDTH = 6;
/** Bars stop growing here: shorter than the status bar's, so the card stays small. */
const MAX_BAR_WIDTH = 14;
/** The usage columns; the Fable one shows only while some row has a Fable cell. */
const COLUMN_LABELS = ["5-Hour", "Weekly", "Fable"] as const;
/** Usage columns every table has. */
const BASE_USAGE_COLUMNS = 2;
/** A thin bar: stacked rows of full blocks would merge into one slab. */
const BAR_GLYPH = "━";

interface Columns {
  /** The name column (names and their tags), after the dot. */
  name: number;
  bar: number;
  /** Widest time to reset. */
  reset: number;
  /** How many usage columns the table has: 5-Hour and Weekly, and Fable while some row has that cell. */
  usage: number;
  /** Widest Resets cell; 0 when no row has reset grants (no column). */
  resets: number;
  /** Widest Credits cell; 0 when no row has credits (no column). */
  credits: number;
}

function cellWidth(columns: Columns): number {
  return columns.bar + 1 + PCT_WIDTH + (columns.reset > 0 ? 2 + columns.reset : 0);
}

function tableWidth(columns: Columns): number {
  return DOT_WIDTH + columns.name + columns.usage * (COLUMN_GAP + cellWidth(columns))
    + (columns.resets > 0 ? COLUMN_GAP + columns.resets : 0)
    + (columns.credits > 0 ? COLUMN_GAP + columns.credits : 0);
}

const RESETS_LABEL = "Resets";
const CREDITS_LABEL = "Credits";

function resetWidth(cell: ResetCell): number {
  if (cell.note) return termWidth(cell.note);
  return termWidth(cell.count) + (cell.expiry ? 1 + termWidth(cell.expiry) : 0);
}

function resetSegments(cell: ResetCell): Segment[] {
  if (cell.note) return [[theme.muted, cell.note]];
  return [[theme.accent, cell.count], ...(cell.expiry ? [[theme.muted, ` ${cell.expiry}`]] as Segment[] : [])];
}
const ACTIVE_MARK = " ◀";
const SIGN_IN_NOTE = " sign-in needed";

function creditWidth(cell: CreditCell): number {
  return termWidth(cell.amount[1]) + (cell.expiries ? 1 + termWidth(cell.expiries) : 0) + (cell.active ? termWidth(ACTIVE_MARK) : 0)
    + (cell.signInNeeded ? termWidth(SIGN_IN_NOTE) : 0);
}

/** The name column's text in a row: the name, its plan and its tags. */
function nameWidth(row: TableRow): number {
  return termWidth(row.name[1]) + (row.plan ? 2 + termWidth(row.plan[1]) : 0) + (row.tag ? (row.plan ? 3 : 2) + termWidth(row.tag[1]) : 0);
}

/** Reserve space for the warning before clipping a long SSH alias. */
function headingSegments(line: Section["heading"], width: number): Segment[] {
  const tag = line.untrusted ? " (untrusted)" : "";
  const available = Math.max(0, width - tag.length);
  const label = truncateToWidth(line.label, available);
  const parts: Segment[] = [[theme.bold + theme.text, label]];
  if (tag) parts.push([theme.warning, tag]);
  return parts;
}

/** Column widths for these lines, with bars as wide as `maxWidth` allows (up to MAX_BAR_WIDTH). */
function layoutColumns(lines: ScreenLine[], maxWidth: number): Columns {
  let name = 0;
  let reset = 0;
  let usage = BASE_USAGE_COLUMNS;
  let resets = 0;
  let credits = 0;
  for (const line of lines) {
    if (line.kind === "heading") name = Math.max(name, segmentsWidth(headingSegments(line, maxWidth)) - DOT_WIDTH);
    if (line.kind !== "row") continue;
    const { row } = line;
    name = Math.max(name, nameWidth(row));
    for (const cell of row.windows ?? []) if (cell) reset = Math.max(reset, cell.reset.length);
    // The Fable column shows only for an allowance some account has.
    if (row.windows?.slice(BASE_USAGE_COLUMNS).some(cell => cell && !cell.notApplicable)) usage = COLUMN_LABELS.length;
    if (row.resets) resets = Math.max(resets, termWidth(RESETS_LABEL), resetWidth(row.resets));
    if (row.credits) credits = Math.max(credits, termWidth(CREDITS_LABEL), creditWidth(row.credits));
  }
  const fixed = tableWidth({ name, bar: 0, reset, usage, resets, credits });
  const bar = Math.max(MIN_BAR_WIDTH, Math.min(MAX_BAR_WIDTH, Math.floor((maxWidth - fixed) / usage)));
  return { name, bar, reset, usage, resets, credits };
}

function cellSegments(cell: UsageCell | null, columns: Columns): Segment[] {
  if (!cell) return [[theme.text, " ".repeat(cellWidth(columns))]];
  const filled = barFill(cell.pct, 100, columns.bar);
  const segments: Segment[] = cell.notApplicable ? [
    [theme.text + theme.dim, "X".repeat(columns.bar)],
    [theme.boldOff + theme.muted, ` ${"n/a".padStart(PCT_WIDTH)}`],
  ] : [
    [theme.accent, BAR_GLYPH.repeat(filled)],
    [theme.borderUnfocused, BAR_GLYPH.repeat(columns.bar - filled)],
    [theme.accent, ` ${`${cell.pct}%`.padStart(PCT_WIDTH)}`],
  ];
  if (columns.reset > 0) segments.push([theme.muted, `  ${cell.reset.padEnd(columns.reset)}`]);
  return segments;
}

function creditSegments(cell: CreditCell): Segment[] {
  return [
    cell.amount, [theme.boldOff, ""],
    ...(cell.expiries ? [[theme.muted, ` ${cell.expiries}`]] as Segment[] : []),
    ...(cell.active ? [[theme.accent, ACTIVE_MARK]] as Segment[] : []),
    ...(cell.signInNeeded ? [[theme.muted, SIGN_IN_NOTE]] as Segment[] : []),
  ];
}

function lineSegments(line: ScreenLine, columns: Columns, maxWidth: number): Segment[] {
  const gap: Segment = [theme.text, " ".repeat(COLUMN_GAP)];
  const blankCells: Segment = [theme.text, " ".repeat(columns.usage * cellWidth(columns) + (columns.usage - 1) * COLUMN_GAP)];
  /** The cells after the usage columns: Resets, then Credits, each padded unless it is the last. */
  const trailing = (resets: Segment[] | null, resetsWidth: number, credits: Segment[] | null): Segment[] => {
    const cells: Segment[] = [];
    if (columns.resets > 0 && (resets || credits)) {
      const pad = credits ? columns.resets - resetsWidth : 0;
      cells.push(gap, ...(resets ?? []), ...(pad > 0 ? [[theme.text, " ".repeat(pad)] as Segment] : []));
    }
    if (columns.credits > 0 && credits) cells.push(gap, ...credits);
    return cells;
  };
  switch (line.kind) {
    case "blank": return [];
    case "text": return line.segments;
    case "heading": {
      const label = headingSegments(line, maxWidth);
      label.push([theme.boldOff, " ".repeat(Math.max(0, DOT_WIDTH + columns.name - segmentsWidth(label)))]);
      const after = trailing(
        // A heading without the Resets label pads its whole column, as a row without a Resets cell does.
        line.resets ? [[theme.muted, RESETS_LABEL]] : null, line.resets ? termWidth(RESETS_LABEL) : 0,
        line.credits ? [[theme.muted, CREDITS_LABEL]] : null,
      );
      if (!line.columns) return after.length > 0 ? [...label, gap, blankCells, ...after] : label;
      const labels = COLUMN_LABELS.slice(0, columns.usage);
      return [
        ...label,
        ...labels.flatMap((text, index): Segment[] => [
          gap,
          // The last label of a row with nothing after it is not padded.
          [theme.muted, index < labels.length - 1 || after.length > 0 ? text.padEnd(cellWidth(columns)) : text],
        ]),
        ...after,
      ];
    }
    case "row": {
      const { row } = line;
      const segments: Segment[] = [
        [row.dot, "● "],
        row.name, [theme.boldOff, ""],
        ...(row.plan ? [[theme.text, "  "], row.plan] as Segment[] : []),
        ...(row.tag ? [[theme.muted, row.plan ? " · " : "  "], row.tag] as Segment[] : []),
        [theme.text, " ".repeat(Math.max(0, columns.name - nameWidth(row)))],
        gap,
      ];
      if (row.note) return [...segments, ...row.note];
      const after = trailing(
        row.resets ? resetSegments(row.resets) : null, row.resets ? resetWidth(row.resets) : 0,
        row.credits ? creditSegments(row.credits) : null,
      );
      if (!row.windows) return after.length > 0 ? [...segments, blankCells, ...after] : segments;
      const cells = Array.from({ length: columns.usage }, (_, index) => row.windows![index] ?? null);
      return [...segments, ...cells.flatMap((cell, index): Segment[] => [...(index > 0 ? [gap] : []), ...cellSegments(cell, columns)]), ...after];
    }
  }
}

// ── Render ───────────────────────────────────────────────────────────

const MARGIN_COLUMNS = 2;
/** Border plus two columns of padding on each side. */
const SIDE_COLUMNS = 6;
/** Top border, a blank row above and below the content, bottom border. */
const CHROME_ROWS = 4;
const TITLE = "Accounts";

function cleanText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function segmentsWidth(segments: Segment[]): number {
  return segments.reduce((sum, [, text]) => sum + termWidth(cleanText(text)), 0);
}

/** One content row: segments cut to `width`, then padded to it. */
function fitSegments(segments: Segment[], width: number, bg: string): string {
  let text = "";
  let used = 0;
  for (const [color, raw] of segments) {
    if (used >= width) break;
    const part = truncateToWidth(cleanText(raw), width - used);
    text += color + part;
    used += termWidth(part);
  }
  return text + theme.reset + bg + theme.boldOff + " ".repeat(Math.max(0, width - used));
}

/** `╭─ title ─────╮` and `╰──────── note ─╯` borders. */
function borderLine(corners: [string, string], width: number, leftText: string, rightText: string, leftColor = theme.muted): string {
  const inner = width - 2;
  const framed = (text: string) => text ? termWidth(text) + 3 : 0;
  const right = framed(leftText) + framed(rightText) <= inner ? rightText : "";
  const left = truncateToWidth(leftText, Math.max(0, inner - framed(right) - 3));
  const fill = "─".repeat(Math.max(0, inner - framed(left) - framed(right)));
  const border = theme.accent;
  return border + corners[0]
    + (left ? `─ ${leftColor}${left}${theme.reset}${theme.sidebarBg}${theme.boldOff}${border} ` : "")
    + fill
    + (right ? ` ${theme.muted}${right}${border} ─` : "")
    + corners[1];
}

export interface RenderedAccountsScreen {
  payload: string;
  rect: ScreenRect;
}

/**
 * The screen: a card sized to its table, centred over the chat, which stays
 * visible around it. Clamps `screen.scroll` to the content.
 */
export function renderAccountsScreen(state: RenderState, screen: AccountsScreenState, totalRows: number, totalCols: number, now = Date.now()): RenderedAccountsScreen {
  const lines = accountsScreenLines(state, screen, now);
  const maxInner = Math.max(16, totalCols - MARGIN_COLUMNS * 2 - SIDE_COLUMNS);
  const columns = layoutColumns(lines, maxInner);
  const content = lines.map(line => lineSegments(line, columns, maxInner));
  const chromeWidth = termWidth(TITLE) + 8;
  const inner = Math.min(maxInner, Math.max(chromeWidth, ...content.map(segmentsWidth)));
  const width = inner + SIDE_COLUMNS;
  const bodyRows = Math.max(1, Math.min(content.length, totalRows - 2 - CHROME_ROWS));
  const height = bodyRows + CHROME_ROWS;
  const { top, left } = centeredCard(totalRows, totalCols, width, height);
  const scroll = Math.max(0, Math.min(content.length - bodyRows, screen.scroll));
  screen.scroll = scroll;

  const bg = theme.sidebarBg;
  let payload = "";
  const row = (index: number, segments: Segment[]) => moveTo(top + index, left) + bg + theme.accent + "│  " + bg + fitSegments(segments, inner, bg) + theme.accent + "  │" + theme.reset;
  payload += moveTo(top, left) + bg + borderLine(["╭", "╮"], width, TITLE, "", theme.bold + theme.text) + theme.reset;
  payload += row(1, []);
  for (let i = 0; i < bodyRows; i++) payload += row(i + 2, content[scroll + i] ?? []);
  payload += row(bodyRows + 2, []);
  const below = content.length - scroll - bodyRows;
  const more = below > 0 ? `↓ ${below} more` : scroll > 0 ? "↑ more above" : "";
  payload += moveTo(top + height - 1, left) + bg + borderLine(["╰", "╯"], width, "", more) + theme.reset;
  return { payload, rect: { top, bottom: top + height - 1, left, right: left + width - 1 } };
}
