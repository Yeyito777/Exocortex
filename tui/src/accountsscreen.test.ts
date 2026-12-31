import { expect, test } from "bun:test";
import {
  ACCOUNTS_UNAVAILABLE_HINT,
  accountsReconnected,
  accountsScreenLines,
  closeAccountsScreen,
  creditCell,
  formatCreditCountdown,
  openAICredits,
  handleAccountsScreenKey,
  prefetchAccounts,
  renderAccountsScreen,
  requestAccountsScreen,
  resetCell,
  tokenNote,
  webSessionCell,
} from "./accountsscreen";
import { tryCommand } from "./commands";
import { handleEvent } from "./events";
import { handleFocusedKey } from "./focus";
import { createInitialState } from "./state";
import { theme } from "./theme";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import type { AccountsSnapshot, ClaudeAccountInfo, GeminiAccountInfo } from "./protocol";
import type { ConversationSummary } from "./messages";

const NOW = Date.now();
const H = 3_600_000;

function claude(id: string, extra: Partial<ClaudeAccountInfo> = {}): ClaudeAccountInfo {
  return {
    id,
    email: `${id}@example.com`,
    plan: "max",
    configDir: id === "main" ? "~/.claude" : `~/.claude-${id}`,
    state: "ready",
    stateDetail: null,
    limitedUntil: null,
    blockedUntil: null,
    usage: { fiveHour: { utilization: 40, resetsAt: NOW + 2 * H }, sevenDay: { utilization: 20, resetsAt: NOW + 72 * H } },
    usageUpdatedAt: NOW,
    activeTurns: 0,
    conversations: [],
    loginCommand: null,
    ...extra,
  };
}

function snapshot(overrides: Partial<AccountsSnapshot> = {}, accounts?: ClaudeAccountInfo[]): AccountsSnapshot {
  return {
    generatedAt: NOW,
    enabled: true,
    claude: {
      proxied: false,
      accounts: accounts ?? [
        claude("main", {
          activeTurns: 1,
          conversations: [
            { convId: "conv-run", lastUsedAt: NOW - 2 * H, running: true, warm: false },
            { convId: "conv-warm", lastUsedAt: NOW - 10 * 60_000, running: false, warm: true },
          ],
        }),
        claude("max2", {
          email: null,
          plan: null,
          state: "signed_out",
          usage: null,
          loginCommand: "CLAUDE_CONFIG_DIR=~/.claude-max2 command claude auth login --claudeai",
        }),
      ],
      combined: { fiveHour: { utilization: 74, resetsAt: NOW + 2 * H }, sevenDay: { utilization: 31, resetsAt: NOW + 72 * H }, capacity: 200 },
      routing: { cacheTtlMs: H, fiveHourFloor: 10, weeklyFloor: 10, fiveHourComfort: 40, scoreTie: 0.1, coldMoveRatio: 1.25 },
      nextNewWork: { account: "main", detail: "it is furthest behind its weekly pace (90% left over 5 days vs 60% over 6 days)" },
      currentConversation: { convId: "conv-warm", account: "main", lastUsedAt: NOW - 10 * 60_000, warm: true },
    },
    openai: { proxied: false, accounts: [] },
    ...overrides,
  };
}

function conversation(id: string, title: string): ConversationSummary {
  return {
    id, provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, createdAt: 0, updatedAt: 0,
    messageCount: 1, title, marked: false, pinned: false, streaming: false, unread: false, sortOrder: 0,
  } as ConversationSummary;
}

function fakeDaemon() {
  const calls: Array<{ watch?: boolean; convId?: string | null }> = [];
  return {
    calls,
    accounts(options: { watch?: boolean; convId?: string | null }) {
      calls.push(options);
      return `accounts_${calls.length}`;
    },
  };
}

const noDaemon = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };

function openScreen(snap = snapshot()) {
  const state = createInitialState();
  state.convId = "conv-warm";
  state.sidebar.conversations = [conversation("conv-run", "Fix login bug"), conversation("conv-warm", "PMV5 review")];
  state.usageByProvider.openai = { fiveHour: null, sevenDay: { utilization: 12, resetsAt: NOW + 48 * H } };
  const daemon = fakeDaemon();
  requestAccountsScreen(state, daemon);
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snap }, state, noDaemon);
  return { state, daemon };
}

function screenText(state: ReturnType<typeof createInitialState>, rows = 40, cols = 150, behind = ""): string[] {
  const screen = new TerminalScreen(rows, cols);
  if (behind) screen.feed(behind);
  screen.feed(renderAccountsScreen(state, state.accountsScreen!, rows, cols, NOW).payload);
  return screen.plainRows();
}

test("/accounts asks for the screen; g a does too from prompt, history and sidebar normal mode", () => {
  const state = createInitialState();
  state.inputBuffer = "/accounts";
  expect(tryCommand("/accounts", state)).toMatchObject({ type: "open_accounts" });

  const prompt = createInitialState();
  expect(handleFocusedKey({ type: "escape" }, prompt)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "g" }, prompt)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "a" }, prompt)).toEqual({ type: "open_accounts" });
  // gg still goes to the top.
  expect(handleFocusedKey({ type: "char", char: "g" }, prompt)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "g" }, prompt)).toEqual({ type: "handled" });
  expect(prompt.vim.pendingKeys).toBe("");

  const sidebar = createInitialState();
  sidebar.sidebar.open = true;
  sidebar.panelFocus = "sidebar";
  sidebar.vim.mode = "normal";
  sidebar.sidebar.conversations = [conversation("conv-a", "A")];
  sidebar.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
  expect(handleFocusedKey({ type: "char", char: "g" }, sidebar)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "a" }, sidebar)).toEqual({ type: "open_accounts" });

  // Insert mode types the letters.
  const typing = createInitialState();
  handleFocusedKey({ type: "char", char: "g" }, typing);
  expect(handleFocusedKey({ type: "char", char: "a" }, typing)).toEqual({ type: "handled" });
  expect(typing.inputBuffer).toBe("ga");
});

test("the screen opens at once with a loading line, and fills in when the answer arrives", () => {
  const state = createInitialState();
  state.usageByProvider.anthropic = { fiveHour: { utilization: 40, resetsAt: NOW + H }, sevenDay: null, capacity: 200 } as never;
  const daemon = fakeDaemon();
  requestAccountsScreen(state, daemon);
  expect(state.accountsScreen).not.toBeNull();
  expect(screenText(state).join("\n")).toContain("Loading accounts…");
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot() }, state, noDaemon);
  expect(state.accountsOpenRequest).toBeNull();
  const text = screenText(state).join("\n");
  expect(text).not.toContain("Loading accounts…");
  expect(text).toContain("max2");
});

test("reopening shows the last snapshot right away while a fresh one is fetched", () => {
  const { state } = openScreen();
  closeAccountsScreen(state, null);
  const daemon = fakeDaemon();
  requestAccountsScreen(state, daemon);
  expect(daemon.calls).toEqual([{ watch: true, convId: "conv-warm" }]);
  expect(state.accountsOpenRequest).not.toBeNull();
  const text = screenText(state).join("\n");
  expect(text).not.toContain("Loading accounts…");
  expect(text).toContain("max2");
});

test("a snapshot fetched at connect makes the first open instant, with no loading line", () => {
  const state = createInitialState();
  state.convId = "conv-warm";
  const daemon = fakeDaemon();
  prefetchAccounts(state, daemon, { force: true });
  expect(daemon.calls).toEqual([{ convId: "conv-warm" }]);
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot() }, state, noDaemon);
  expect(state.accountsPrefetchReqId).toBeNull();
  expect(state.accountsScreen).toBeNull();

  requestAccountsScreen(state, daemon);
  expect(daemon.calls[1]).toEqual({ watch: true, convId: "conv-warm" });
  const text = screenText(state).join("\n");
  expect(text).not.toContain("Loading accounts…");
  expect(text).toContain("max2");
  expect(highlighted(state)).toEqual(["main"]);
  // The watch's answer refreshes it in place.
  const later = snapshot({}, [claude("main"), claude("max2", { state: "limited", limitedUntil: NOW + H })]);
  handleEvent({ type: "accounts", reqId: "accounts_2", snapshot: later }, state, noDaemon);
  expect(state.accountsScreen?.snapshot?.claude.accounts[1]?.state).toBe("limited");
});

function prefetchingDaemon() {
  const daemon = fakeDaemon();
  return Object.assign(daemon, noDaemon, { accounts: daemon.accounts });
}

test("sign-in, usage, account and /proxy events refresh the cached snapshot, one ask at a time", () => {
  const state = createInitialState();
  state.convId = "conv-warm";
  const daemon = prefetchingDaemon();
  handleEvent({ type: "usage_update", provider: "anthropic", usage: null }, state, daemon);
  expect(daemon.calls).toEqual([{ convId: "conv-warm" }]);
  // Already in the unanswered ask's snapshot.
  handleEvent({ type: "auth_status", message: "Switched" }, state, daemon);
  handleEvent({ type: "provider_proxies", proxies: [] }, state, daemon);
  expect(daemon.calls).toHaveLength(1);
  // Unrelated events never ask.
  handleEvent({ type: "pong" } as never, state, daemon);
  expect(daemon.calls).toHaveLength(1);

  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot() }, state, daemon);
  handleEvent({ type: "auth_status", message: "Logged out from openai" }, state, daemon);
  expect(daemon.calls).toHaveLength(2);
  const loggedOut = snapshot({}, [claude("main"), claude("max2", { state: "signed_out" })]);
  handleEvent({ type: "accounts", reqId: "accounts_2", snapshot: loggedOut }, state, daemon);
  expect(state.accountsSnapshotCache).toBe(loggedOut);

  // While the screen is open its watch pushes changes; no extra asks.
  requestAccountsScreen(state, daemon);
  handleEvent({ type: "usage_update", provider: "anthropic", usage: null }, state, daemon);
  expect(daemon.calls.slice(2)).toEqual([{ watch: true, convId: "conv-warm" }]);
});

test("a reconnect asks again even if the last ask was lost", () => {
  const state = createInitialState();
  const daemon = fakeDaemon();
  prefetchAccounts(state, daemon, { force: true });
  prefetchAccounts(state, daemon);
  expect(daemon.calls).toHaveLength(1);
  // The connection dropped before the answer; the next one starts over.
  prefetchAccounts(state, daemon, { force: true });
  expect(daemon.calls).toHaveLength(2);
  expect(state.accountsPrefetchReqId).toBe("accounts_2");
  handleEvent({ type: "accounts", reqId: "accounts_2", snapshot: snapshot() }, state, noDaemon);
  expect(state.accountsSnapshotCache?.claude.accounts).toHaveLength(2);
});

test("an unsupported Accounts watch closes the loading screen and shows its error", () => {
  const state = createInitialState();
  const daemon = prefetchingDaemon();
  requestAccountsScreen(state, daemon);
  handleEvent({ type: "error", reqId: "accounts_1", message: "Unknown command: accounts" }, state, daemon);
  expect(state.accountsScreen).toBeNull();
  expect(state.accountsOpenRequest).toBeNull();
  expect(state.messages.at(-1)).toMatchObject({ role: "system", text: expect.stringContaining("Unknown command: accounts") });
  expect(daemon.calls).toHaveLength(1);
});

test("a reconnect while opening Accounts tracks the new watch and releases the old prefetch", () => {
  const state = createInitialState();
  const daemon = prefetchingDaemon();
  prefetchAccounts(state, daemon);
  requestAccountsScreen(state, daemon);
  // The link dropped before either answer.
  accountsReconnected(state, daemon);
  expect(daemon.calls[2]).toEqual({ watch: true, convId: null });
  const disabled = snapshot({ enabled: false }, []);
  handleEvent({ type: "accounts", reqId: "accounts_3", snapshot: disabled }, state, daemon);
  expect(state.accountsOpenRequest).toBeNull();
  expect(state.accountsScreen).toBeNull();
  expect(state.messages.at(-1)).toMatchObject({ text: ACCOUNTS_UNAVAILABLE_HINT });
  handleEvent({ type: "usage_update", provider: "anthropic", usage: null }, state, daemon);
  expect(daemon.calls).toHaveLength(4);
});

test("a daemon without the accounts command rejects the ask silently, and is not asked again", () => {
  const state = createInitialState();
  const daemon = prefetchingDaemon();
  prefetchAccounts(state, daemon, { force: true });
  handleEvent({ type: "error", reqId: "accounts_1", message: "Unknown command: accounts" }, state, daemon);
  expect(state.messages).toHaveLength(0);
  handleEvent({ type: "usage_update", provider: "anthropic", usage: null }, state, daemon);
  expect(daemon.calls).toHaveLength(1);
});

/** Claude rows drawn as this conversation's account (bold accent name). */
function highlighted(state: ReturnType<typeof createInitialState>): string[] {
  return accountsScreenLines(state, state.accountsScreen!, NOW).flatMap(line =>
    line.kind === "row" && line.row.name[0] === theme.bold + theme.accent ? [line.row.name[1]] : []);
}

function withoutCurrent(snap: AccountsSnapshot): AccountsSnapshot {
  const { currentConversation: _current, ...claude } = snap.claude;
  return { ...snap, claude };
}

test("reopening highlights this conversation's account at once, though closing's answer named no conversation", () => {
  const { state } = openScreen();
  expect(highlighted(state)).toEqual(["main"]);
  const closing = fakeDaemon();
  closeAccountsScreen(state, closing);
  expect(closing.calls).toEqual([{ watch: false }]);
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: withoutCurrent(snapshot()) }, state, noDaemon);

  requestAccountsScreen(state, fakeDaemon());
  expect(highlighted(state)).toEqual(["main"]);
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot() }, state, noDaemon);
  expect(highlighted(state)).toEqual(["main"]);
});

test("a late answer to closing keeps the reopened screen's highlight", () => {
  const { state } = openScreen();
  closeAccountsScreen(state, fakeDaemon());
  requestAccountsScreen(state, fakeDaemon());
  // The close's answer (another reqId, no conversation) lands after the reopen.
  handleEvent({ type: "accounts", reqId: "accounts_close", snapshot: withoutCurrent(snapshot()) }, state, noDaemon);
  expect(state.accountsOpenRequest).not.toBeNull();
  expect(highlighted(state)).toEqual(["main"]);
});

test("in another conversation the highlight follows what earlier snapshots said about it, or waits", () => {
  const { state } = openScreen();
  closeAccountsScreen(state, null);

  // Running on main, by main's list in the cached snapshot.
  state.convId = "conv-run";
  requestAccountsScreen(state, fakeDaemon());
  expect(highlighted(state)).toEqual(["main"]);
  closeAccountsScreen(state, null);

  // An earlier snapshot asked for conv-cold said max2.
  const cold = snapshot();
  cold.claude.currentConversation = { convId: "conv-cold", account: "max2", lastUsedAt: NOW - 50 * H, warm: false };
  handleEvent({ type: "accounts", snapshot: cold } as never, state, noDaemon);
  handleEvent({ type: "accounts", snapshot: withoutCurrent(snapshot()) } as never, state, noDaemon);
  state.convId = "conv-cold";
  requestAccountsScreen(state, fakeDaemon());
  expect(highlighted(state)).toEqual(["max2"]);
  closeAccountsScreen(state, null);

  // Nothing known: no highlight rather than another conversation's.
  state.convId = "conv-new";
  requestAccountsScreen(state, fakeDaemon());
  expect(highlighted(state)).toEqual([]);
  handleEvent({
    type: "accounts", reqId: "accounts_1",
    snapshot: { ...snapshot(), claude: { ...snapshot().claude, currentConversation: { convId: "conv-new", account: "max2", lastUsedAt: NOW, warm: true } } },
  }, state, noDaemon);
  expect(highlighted(state)).toEqual(["max2"]);
});

test("a single account opens before prefetch and shows its usage", () => {
  const state = createInitialState();
  requestAccountsScreen(state, fakeDaemon());
  expect(screenText(state).join("\n")).toContain("Loading accounts…");
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot({}, [claude("main", { state: "unchecked" })]) }, state, noDaemon);
  const text = screenText(state).join("\n");
  expect(text).toContain("main");
  expect(text).toContain("40%");
});

test("with no accounts the answer explains how to add one and no screen opens", () => {
  const state = createInitialState();
  const daemon = fakeDaemon();
  requestAccountsScreen(state, daemon);
  expect(daemon.calls).toEqual([{ watch: true, convId: null }]);
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snapshot({ enabled: false }, []) }, state, noDaemon);
  expect(state.accountsScreen).toBeNull();
  expect(state.accountsOpenRequest).toBeNull();
  expect(JSON.stringify(state.messages.at(-1))).toContain("/account claude add <name>");
  expect(ACCOUNTS_UNAVAILABLE_HINT).toContain("/login openai");
});

test("a Fable refusal outlasting a reported reset keeps the measured percent and the later countdown", () => {
  const fable = { utilization: 83, resetsAt: NOW - H, limitedUntil: NOW + 2 * H };
  const { state } = openScreen(snapshot({}, [claude("main", { usage: {
    fiveHour: null, sevenDay: { utilization: 43, resetsAt: NOW + 10 * H }, fable,
  } })]));
  const row = screenText(state).find(line => line.includes("● main"));
  expect(row).toContain("Fable out");
  expect(row).toMatch(/83% +2h/);
  expect(fable.resetsAt).toBe(NOW - H);
});

test("OpenAI rows keep observed usage past the scheduled reset", () => {
  const snap = snapshot();
  snap.openai.accounts = [{ index: 1, email: "local@example.com", displayName: null, plan: "pro", current: true }];
  const { state } = openScreen(snap);
  state.usageByProvider.openai = { fiveHour: null, sevenDay: { utilization: 97, resetsAt: NOW } };
  expect(screenText(state).find(line => line.includes("local@example.com"))).toContain("97%");
});

test("OpenAI rows never attribute proxy usage to a local login", () => {
  const snap = snapshot();
  snap.openai.accounts = [{ index: 1, email: "local@example.com", displayName: null, plan: "pro", current: true }];
  snap.openai.proxied = true;
  const { state } = openScreen(snap);
  state.usageByProvider.openai = { fiveHour: null, sevenDay: { utilization: 66, resetsAt: NOW + H } };
  expect(screenText(state).find(line => line.includes("local@example.com"))).not.toContain("66%");
});

test("the screen is one table: a row per account with its bars and times to reset", () => {
  const snap = snapshot({}, [claude("main"), claude("max2", { usage: { fiveHour: { utilization: 7, resetsAt: NOW + 4 * H }, sevenDay: { utilization: 3, resetsAt: NOW + 30 * H } } })]);
  snap.claude.nextNewWork = { account: "max2", detail: "it is furthest behind its weekly pace (74% left over 6.2 days vs 100% over 6.4 days)" };
  snap.openai.accounts = [
    { index: 1, email: "one@example.com", displayName: "One", plan: "plus", current: true },
    { index: 2, email: "two@example.com", displayName: null, plan: null, current: false },
  ];
  const { state } = openScreen(snap);
  const rows = screenText(state);
  const text = rows.join("\n");
  expect(text).toContain("╭─ Accounts ─");
  expect(text).not.toContain("Esc close");
  expect(text).toMatch(/╰─+╯/);
  expect(text).toMatch(/│ {2}Claude +5-Hour +Weekly +│/);
  expect(text).toMatch(/│ {2}● main +━{14} {2}40% {2}2h {3,}━{14} {2}20% {2}3d +│/);
  expect(text).toMatch(/│ {2}● max2 {2}new work +━{14} {3}7% {2}4h +━{14} {3}3% {2}1d6h {2}│/);
  // OpenAI: the current login's known window only; others are just listed.
  expect(text).toMatch(/│ {2}● one@example\.com {20,}━{14} {2}12% {2}2d +│/);
  expect(text).toMatch(/│ {2}● two@example\.com +│/);
  // One set of columns for every row.
  const barStarts = rows.filter(row => row.includes("━")).map(row => row.indexOf("━"));
  const weeklyLabel = rows.find(row => row.includes("Weekly"))!.indexOf("Weekly");
  expect(rows.find(row => row.includes("5-Hour"))!.indexOf("5-Hour")).toBe(barStarts[0]);
  expect(new Set(barStarts.slice(0, 2)).size).toBe(1);
  expect(rows.find(row => row.includes("one@example"))!.indexOf("━")).toBe(weeklyLabel);
  // Nothing else: no emails or plans for Claude, no conversations, no combined bars, no routing prose.
  for (const gone of ["main@example.com", "Max", "PMV5 review", "Fix login bug", "combined", "total", "?%", "resets in", "j/k", "Enter", "updated"]) {
    expect(text).not.toContain(gone);
  }
  // The card fits its table and is centred.
  const top = rows.findIndex(row => row.includes("╭─ Accounts"));
  const left = rows[top]!.indexOf("╭");
  const right = rows[top]!.indexOf("╮");
  expect(right - left + 1).toBeLessThan(100);
  expect(Math.abs(left - (150 - right - 1))).toBeLessThanOrEqual(1);
  const bottom = rows.findIndex(row => row.includes("╰─"));
  expect(Math.abs(top - (40 - bottom - 1))).toBeLessThanOrEqual(1);
});

test("the card is an overlay: the chat stays visible around it", () => {
  const { state } = openScreen();
  const behind = Array.from({ length: 40 }, (_, row) => `\x1b[${row + 1};1H${"chat text ".repeat(15)}`).join("");
  const rows = screenText(state, 40, 150, behind);
  const top = rows.findIndex(row => row.includes("╭─ Accounts"));
  expect(top).toBeGreaterThan(0);
  expect(rows.slice(0, top).every(row => row.startsWith("chat text"))).toBe(true);
  const left = rows[top]!.indexOf("╭");
  expect(rows[top]!.slice(0, left)).toContain("chat");
  const bottom = rows.findIndex(row => row.includes("╰─"));
  expect(rows.slice(bottom + 1).every(row => row.startsWith("chat text"))).toBe(true);
});

test("the overlay rect is the card, so images outside it stay placed", () => {
  const { state } = openScreen();
  const { rect } = renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW);
  const rows = screenText(state, 40, 150);
  const top = rows.findIndex(row => row.includes("╭─ Accounts"));
  const bottom = rows.findIndex(row => row.includes("╰─"));
  expect(rect.top).toBe(top + 1);
  expect(rect.bottom).toBe(bottom + 1);
  expect(rect.left).toBe(rows[top]!.indexOf("╭") + 1);
  expect(rect.right).toBe(rows[top]!.indexOf("╮") + 1);
});

test("no note explains routing: the new-work tag says where new work goes", () => {
  const near = claude("main", { usage: { fiveHour: { utilization: 40, resetsAt: NOW + 2 * H }, sevenDay: { utilization: 95, resetsAt: NOW + 72 * H } } });
  const both = snapshot({}, [near, claude("max2", { usage: near.usage })]);
  both.claude.nextNewWork = { account: "max2", detail: "x" };
  const text = screenText(openScreen(both).state).join("\n");
  expect(text).not.toContain("→");
  expect(text).not.toContain("near a limit");
  expect(text).toMatch(/● max2 {2}new work /);
});

test("a Credits column: the balance, each grant's countdown, the account spending them now", () => {
  const credits = (balanceUsd: number, grantedUsd: number, expiresIn: number[], active = false) =>
    ({ balanceUsd, grantedUsd, expiresAt: expiresIn.map(ms => NOW + ms), active });
  const snap = snapshot({}, [
    claude("main", { state: "limited", credits: credits(688.4, 700, [171 * 24 * H + H, 13 * 24 * H + 5 * H], true) }),
    claude("max2", { credits: credits(200, 200, [20 * 24 * H + 3 * H]) }),
    claude("max3"),
  ]);
  snap.openai.accounts = [{ index: 1, email: "owner@example.com", displayName: null, plan: null, current: true }];
  const { state } = openScreen(snap);
  state.usageByProvider.openai = {
    fiveHour: null, sevenDay: null,
    apiKey: {
      label: "sk-…abcd",
      today: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, estimatedCostUsd: 0, unpricedRequests: 0 },
      month: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, estimatedCostUsd: 0, unpricedRequests: 0 },
      credit: { amountUsd: 1000, since: "2026-10-20", expires: "2099-10-20", asOf: "2026-10-29", usedUsd: 64.6, firstTrackedDay: "2026-10-20", paceUsd: 0, paceDays: 0 },
    },
  };
  const rows = screenText(state);
  const header = rows.find(row => row.includes("5-Hour"))!;
  const main = rows.find(row => row.includes("● main"))!;
  expect(main).toMatch(/\$688 13d · 171d ◀/);
  expect(rows.find(row => row.includes("● max2"))).toMatch(/\$200 20d +│/);
  // Without credits the column is empty.
  expect(rows.find(row => row.includes("● max3"))).not.toContain("$");
  // OpenAI's row and heading line up with Claude's Credits column.
  const openaiHeader = rows.find(row => row.includes("OpenAI"))!;
  const openaiRow = rows.find(row => row.includes("owner@example.com"))!;
  // Counted by Exocortex, not OpenAI's balance: an estimate.
  expect(openaiRow).toMatch(/≈\$935 \d+d/);
  expect(header.indexOf("Credits")).toBe(main.indexOf("$688"));
  expect(openaiHeader.indexOf("Credits")).toBe(main.indexOf("$688"));
  expect(openaiRow.indexOf("≈$935")).toBe(main.indexOf("$688"));
  // A section without credits has no Credits label.
  state.usageByProvider.openai = { fiveHour: null, sevenDay: null };
  expect(screenText(state).find(row => row.includes("OpenAI"))).not.toContain("Credits");
  // Spending now: bold blue. Otherwise green.
  const lines = accountsScreenLines(state, state.accountsScreen!, NOW);
  const cell = (id: string) => lines.flatMap(line => line.kind === "row" && line.row.name[1] === id ? [line.row.credits] : [])[0];
  expect(cell("main")?.amount[0]).toBe(theme.bold + theme.accent);
  expect(cell("max2")?.amount[0]).toBe(theme.success);
});

test("Credits cells: coarse countdowns, expired grants dropped, red when low", () => {
  expect(formatCreditCountdown(13 * 24 * H + 23 * H)).toBe("13d");
  expect(formatCreditCountdown(5 * H + 59 * 60_000)).toBe("5h");
  expect(formatCreditCountdown(59 * 60_000)).toBe("<1h");
  const cell = creditCell({ balanceUsd: 15, grantedUsd: 700, expiresAt: [NOW - H, NOW + 30 * 60_000, NOW + 2 * 24 * H], active: false }, NOW)!;
  expect(cell.expiries).toBe("<1h · 2d");
  expect(cell.amount).toEqual([theme.error, "$15"]);
  expect(creditCell({ balanceUsd: 100, grantedUsd: 200, expiresAt: [NOW - H], active: false }, NOW)).toEqual({ amount: [theme.error, "$0"], expiries: "", active: false });
  expect(creditCell(null, NOW)).toBeNull();
  expect(openAICredits({ amountUsd: 1000, since: "2026-10-20", expires: "2027-10-20", asOf: "2026-10-29", usedUsd: 65, firstTrackedDay: null, paceUsd: 0, paceDays: 0 }))
    .toEqual({ balanceUsd: 935, grantedUsd: 1000, expiresAt: [new Date(2027, 9, 21).getTime()], active: false, approximate: true });
});

test("Credits cells: ≈ for an estimate, a muted sign-in note, credits that never expire", () => {
  const synced = { balanceUsd: 199.99, grantedUsd: 200, expiresAt: [NOW + 19 * 24 * H + 5 * H], active: false };
  expect(creditCell(synced, NOW)).toEqual({ amount: [theme.success, "$200"], expiries: "19d", active: false });
  expect(creditCell({ ...synced, approximate: true }, NOW)?.amount[1]).toBe("≈$200");
  expect(creditCell({ ...synced, approximate: true, signInNeeded: true }, NOW)).toMatchObject({ amount: [theme.success, "≈$200"], signInNeeded: true });
  // Bought credits without an expiry still show; a section whose grants all expired does not.
  expect(creditCell({ balanceUsd: 12, grantedUsd: 12, expiresAt: [], active: false }, NOW)).toEqual({ amount: [theme.success, "$12"], expiries: "", active: false });
  // Synced with no grant left (spent): a red $0, not a blank that reads as "no credits".
  expect(creditCell({ balanceUsd: 0, grantedUsd: 0, expiresAt: [], active: false }, NOW)).toEqual({ amount: [theme.error, "$0"], expiries: "", active: false });

  const snap = snapshot({}, [
    claude("main", { credits: { ...synced, balanceUsd: 688.4, grantedUsd: 700, active: true } }),
    claude("max2", { credits: { ...synced, approximate: true, signInNeeded: true } }),
  ]);
  const { state } = openScreen(snap);
  state.usageByProvider.openai = null;
  const rows = screenText(state);
  const main = rows.find(row => row.includes("● main"))!;
  const max2 = rows.find(row => row.includes("● max2"))!;
  expect(main).toMatch(/\$688 19d ◀/);
  expect(max2).toMatch(/≈\$200 19d sign-in needed +│/);
  expect(max2.indexOf("≈$200")).toBe(main.indexOf("$688"));
  const lines = accountsScreenLines(state, state.accountsScreen!, NOW);
  const row = lines.find(line => line.kind === "row" && line.row.name[1] === "max2");
  expect(row?.kind === "row" && row.row.credits?.signInNeeded).toBe(true);
});

test("limited, blocked, signed-out and other states replace the bars with a short word", () => {
  const snap = snapshot({}, [
    claude("main", { state: "limited", limitedUntil: NOW + 3 * H }),
    claude("max2", { state: "blocked", stateDetail: "token refresh failed", blockedUntil: NOW + 10 * 60_000, usage: null }),
    claude("max3", { state: "signed_out", usage: null, loginCommand: "CLAUDE_CONFIG_DIR=~/.claude-max3 command claude auth login --claudeai" }),
    claude("max4", { state: "not_subscription", stateDetail: "apiKey" }),
    claude("max5", { state: "unchecked", usage: null }),
  ]);
  snap.claude.nextNewWork = null;
  const text = screenText(openScreen(snap).state, 40, 160).join("\n");
  expect(text).toMatch(/● main {2}limited {3}━{14} {2}40%/);
  expect(text).toMatch(/● max2 {12}blocked: token refresh failed · retry in 10m +│/);
  expect(text).toMatch(/● max3 {12}signed out +│/);
  expect(text).toMatch(/● max4 {12}not a subscription \(apiKey\) +│/);
  expect(text).toMatch(/● max5 {12}checking… +│/);
  expect(text).toContain("sign in max3: CLAUDE_CONFIG_DIR=~/.claude-max3 command claude auth login --claudeai");
});

test("a limited account shows its reset time by the name only when there are no usage columns", () => {
  const snap = snapshot({}, [
    claude("main", { state: "limited", limitedUntil: NOW + 3 * H }),
    claude("max2", { state: "limited", limitedUntil: NOW + 3 * H, usage: null }),
  ]);
  snap.claude.nextNewWork = null;
  const text = screenText(openScreen(snap).state, 40, 160).join("\n");
  expect(text).toMatch(/● main {2}limited {6}━/);
  expect(text).toMatch(/● max2 {2}limited 3h/);
});

test("an account without usage yet shows no bars, not ?%", () => {
  const snap = snapshot({}, [claude("main"), claude("max2", { usage: null })]);
  const { state } = openScreen(snap);
  state.usageByProvider.openai = null;
  const text = screenText(state).join("\n");
  expect(text).toMatch(/│ {2}● max2 +│/);
  expect(text).not.toContain("?");
});

test("/proxy shows the remote's login instead of the Claude accounts", () => {
  const snap = snapshot();
  snap.claude.proxied = true;
  snap.openai.accounts = [{ index: 1, email: "one@example.com", displayName: null, plan: null, current: true }];
  const text = screenText(openScreen(snap).state).join("\n");
  expect(text).toContain("the remote daemon's login (/proxy)");
  expect(text).not.toContain("● main");
  // The column labels move to the OpenAI table.
  expect(text).toMatch(/OpenAI +5-Hour +Weekly/);
});

test("Accounts marks each untrusted host even without a local login, and updates on a trust change", () => {
  const snap = snapshot({ gemini: gemini({ proxyAlias: "gabe" }) }, []);
  snap.claude.proxied = true;
  snap.openai.proxied = true;
  const { state } = openScreen(snap);
  state.providerProxies = [
    { provider: "gemini", alias: "gabe", state: "connected", untrusted: true },
    { provider: "anthropic", alias: "lab", state: "disconnected", untrusted: true },
    { provider: "openai", alias: "box", state: "connecting", untrusted: true },
  ];
  const text = screenText(state).join("\n");
  expect(text).toContain("Claude via lab (untrusted)");
  expect(text).toContain("OpenAI via box (untrusted)");
  expect(text).toMatch(/Gemini via gabe \(untrusted\) +5-Hour +Weekly/);
  expect(renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW).payload).toContain(theme.warning + " (untrusted)");

  state.providerProxies = state.providerProxies.map(proxy => ({ ...proxy, untrusted: false }));
  const trusted = screenText(state).join("\n");
  expect(trusted).toContain("Gemini via gabe");
  expect(trusted).not.toContain("(untrusted)");
});

test("the untrusted warning survives long aliases and follows legacy Gemini routing", () => {
  const alias = "workstation-".repeat(10);
  const { state } = openScreen(snapshot({ gemini: gemini({ proxyAlias: alias }) }, []));
  state.providerProxies = [{ provider: "gemini", alias, state: "connected" }];
  expect(screenText(state, 24, 42).join("\n")).toContain("… (untrusted)");
  state.providerProxies = [{ provider: "gemini", alias: "other", state: "connected", untrusted: true }];
  expect(screenText(state).join("\n")).not.toContain("(untrusted)");
});

test("hidden sensitive info censors OpenAI emails", () => {
  const snap = snapshot();
  snap.openai.accounts = [{ index: 1, email: "one@example.com", displayName: null, plan: null, current: true }];
  const { state } = openScreen(snap);
  state.hideSensitiveInfo = true;
  const text = screenText(state).join("\n");
  expect(text).not.toContain("one@example.com");
  expect(text).toContain("o**@example.com");
});

test("Esc and q close; other keys are swallowed", () => {
  const { state, daemon } = openScreen();
  const screen = state.accountsScreen!;
  expect(handleAccountsScreenKey({ type: "enter" }, screen)).toEqual({ type: "handled" });
  expect(handleAccountsScreenKey({ type: "char", char: "x" }, screen)).toEqual({ type: "handled" });
  expect(handleAccountsScreenKey({ type: "escape" }, screen)).toEqual({ type: "close" });
  expect(handleAccountsScreenKey({ type: "char", char: "q" }, screen)).toEqual({ type: "close" });

  closeAccountsScreen(state, daemon);
  expect(state.accountsScreen).toBeNull();
  expect(daemon.calls.at(-1)).toEqual({ watch: false });
});

test("pushed snapshots update the open screen live", () => {
  const { state } = openScreen();
  const next = snapshot();
  next.claude.accounts[1] = claude("max2", { state: "limited", limitedUntil: NOW + 3 * H });
  handleEvent({ type: "accounts", snapshot: next }, state, noDaemon);
  expect(state.accountsScreen?.snapshot).toBe(next);
  expect(screenText(state).join("\n")).toMatch(/● max2 {2}limited /);
  // Only the opening request opens the screen; unrelated answers do not reopen a closed one.
  state.accountsScreen = null;
  handleEvent({ type: "accounts", snapshot: next }, state, noDaemon);
  expect(state.accountsScreen).toBeNull();
});

test("a narrow terminal shortens the bars; a short one scrolls with j/k", () => {
  const { state } = openScreen(snapshot({}, [claude("main"), claude("max2")]));
  const narrow = screenText(state, 40, 64).join("\n");
  expect(narrow).toMatch(/● main {2}new work +━{6,13} {2}40%/);
  expect(narrow).not.toMatch(/━{14}/);

  const screen = state.accountsScreen!;
  let rows = screenText(state, 8, 100).join("\n");
  expect(rows).toContain("Claude");
  expect(rows).toContain("↓ 1 more");
  handleAccountsScreenKey({ type: "char", char: "j" }, screen);
  handleAccountsScreenKey({ type: "char", char: "j" }, screen);
  rows = screenText(state, 8, 100).join("\n");
  expect(screen.scroll).toBe(1);
  expect(rows).not.toContain("Claude");
  expect(rows).toContain("● max2");
  expect(rows).toContain("↑ more above");
  handleAccountsScreenKey({ type: "char", char: "k" }, screen);
  expect(screenText(state, 8, 100).join("\n")).toContain("Claude");
});

test("under /proxy the remote's accounts fill the table; the note says whose, or that the link is down", () => {
  const snap = snapshot({}, [claude("main"), claude("max2")]);
  snap.claude.nextNewWork = { account: "max2", detail: "it is furthest behind its weekly pace (90% left over 5 days vs 60% over 6 days)" };
  snap.claude.currentConversation = { convId: "conv-warm", account: "max2", lastUsedAt: NOW, warm: true };
  snap.claude.remote = { alias: "whale", host: "yeyito@whale", state: "connected" };
  const { state } = openScreen(snap);
  let text = screenText(state).join("\n");
  expect(text).toMatch(/max2  new work/);
  expect(text).toContain("accounts on whale (/proxy)");

  // No routing explanation, only whose accounts these are.
  snap.claude.accounts[0] = claude("main", { usage: { fiveHour: { utilization: 40, resetsAt: NOW + 2 * H }, sevenDay: { utilization: 97, resetsAt: NOW + 30 * H } } });
  state.accountsScreen!.snapshot = snap;
  text = screenText(state).join("\n");
  expect(text).toContain("accounts on whale (/proxy)");
  expect(text).not.toContain("→");
  expect(text).not.toContain("the remote daemon's login");

  state.accountsScreen!.snapshot = { ...snap, claude: { ...snap.claude, remote: { alias: "whale", host: null, state: "disconnected", message: "The SSH connection to whale was lost." } } };
  text = screenText(state).join("\n");
  expect(text).toContain("/proxy whale down: The SSH connection to whale was lost.");

  // A long reason is clipped rather than widening the card.
  const long = "Could not reach the Exocortex daemon on whale over SSH (exit 1): exocortexd proxy: cannot connect to its socket";
  state.accountsScreen!.snapshot = { ...snap, claude: { ...snap.claude, remote: { alias: "whale", host: null, state: "disconnected", message: long } } };
  text = screenText(state).join("\n");
  expect(text).toContain(`/proxy whale down: ${long.slice(0, 47)}…`);
  expect(text).not.toContain("cannot connect");
  expect(text).not.toContain("accounts on whale");
});

test("under /proxy without the remote's accounts the answer says why", () => {
  const state = createInitialState();
  requestAccountsScreen(state, fakeDaemon());
  const snap = snapshot({ enabled: false }, []);
  snap.claude.proxied = true;
  handleEvent({ type: "accounts", reqId: "accounts_1", snapshot: snap }, state, noDaemon);
  expect(state.accountsScreen).toBeNull();
  expect(JSON.stringify(state.messages.at(-1))).toContain("the remote's Claude accounts are not available");
});

test("an account with no 5-hour limit shows a crossed-out 5-hour cell; the limited tag stays correct", () => {
  const verified = { fiveHour: null, sevenDay: { utilization: 11, resetsAt: NOW + 120 * H }, noFiveHourLimit: true };
  const { state } = openScreen(snapshot({}, [
    claude("main", { usage: verified }),
    claude("max2", { usage: { fiveHour: { utilization: 2, resetsAt: NOW + 4 * H }, sevenDay: { utilization: 28, resetsAt: NOW + 110 * H } } }),
    claude("max3", { state: "limited", usage: { ...verified, sevenDay: { utilization: 100, resetsAt: NOW + 24 * H } } }),
  ]));
  const rows = screenText(state);
  const row = (id: string) => rows.find(text => text.includes(`● ${id}`))!;
  expect(row("main")).toMatch(/X{6,14} +n\/a +━+ +11% +5d/);
  expect(row("main")).not.toContain("limited");
  expect(row("max2")).not.toContain("X");
  expect(row("max2")).toMatch(/━+ +2% +4h/);
  expect(row("max3")).toContain("limited");
  expect(row("max3")).toMatch(/X{6,14} +n\/a +━+ +100% +1d/);
});

test("the crossed-out cell ends its dim, and the Accounts screen stays aligned around it", () => {
  const verified = { fiveHour: null, sevenDay: { utilization: 11, resetsAt: NOW + 120 * H }, noFiveHourLimit: true };
  const { state } = openScreen(snapshot({}, [
    claude("main", { usage: verified }),
    claude("max2", { usage: { fiveHour: { utilization: 2, resetsAt: NOW + 4 * H }, sevenDay: { utilization: 28, resetsAt: NOW + 110 * H } } }),
  ]));
  const payload = renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW).payload;
  expect(payload).toContain(`${theme.text}${theme.dim}XX`);
  expect(payload).toContain(`${theme.boldOff}${theme.muted}  n/a`);
  const rows = screenText(state);
  const weekly = (id: string) => rows.find(text => text.includes(`● ${id}`))!.lastIndexOf("━");
  expect(weekly("main")).toBe(weekly("max2"));
});


test("a Fable column while some Claude account reports a Fable allowance; rows without one leave it blank", () => {
  const usage = (weekly: number, fable?: number) => ({
    fiveHour: null, sevenDay: { utilization: weekly, resetsAt: NOW + 108 * H }, noFiveHourLimit: true,
    ...(fable !== undefined ? { fable: { utilization: fable, resetsAt: NOW + 108 * H, allowanceOfWeekly: 50 } } : {}),
  });
  const snap = snapshot({}, [claude("main", { usage: usage(43, 11) }), claude("max2", { usage: usage(34, 100) }), claude("max3", { usage: usage(5) })]);
  snap.openai.accounts = [{ index: 1, email: "owner@example.com", displayName: null, plan: null, current: true }];
  const { state } = openScreen(snap);
  const rows = screenText(state);
  const header = rows.find(row => row.includes("5-Hour"))!;
  const main = rows.find(row => row.includes("● main"))!;
  const max2 = rows.find(row => row.includes("● max2"))!;
  expect(header).toMatch(/Claude +5-Hour +Weekly +Fable/);
  expect(main).toMatch(/n\/a +━+ +43% +4d12h +━+ +11% +4d12h/);
  expect(max2).toMatch(/34% +4d12h +━+ +100% +4d12h/);
  // The column sits where its label is, in every row.
  expect(main.indexOf("11%")).toBeGreaterThan(header.indexOf("Fable"));
  expect(main.lastIndexOf("━", main.indexOf("11%"))).toBeGreaterThanOrEqual(header.indexOf("Fable"));
  // No allowance reported for the account: nothing after its weekly cell.
  expect(rows.find(row => row.includes("● max3"))).toMatch(/5% +4d12h +│/);
  expect(rows.find(row => row.includes("owner@example.com"))).not.toContain("Fable");
  // The card grows by the one column and still fits its content.
  expect(Math.max(...rows.filter(row => row.includes("│")).map(row => row.trimEnd().length))).toBeLessThan(150);

  // A refused Fable request while the bar still reads under 100% is said in a word.
  const refused = openScreen(snapshot({}, [
    claude("main", { usage: { ...usage(43, 97), fable: { utilization: 97, resetsAt: NOW + 108 * H, limitedUntil: NOW + 108 * H } } }),
    claude("max2", { usage: usage(34, 100) }),
  ]));
  const refusedRows = screenText(refused.state);
  expect(refusedRows.find(row => row.includes("● main"))).toMatch(/● main {2}Fable out /);
  expect(refusedRows.find(row => row.includes("● max2"))).not.toContain("Fable out");

  // An account reported to have no Fable allowance: crossed out, like a missing 5-hour limit.
  const mixed = openScreen(snapshot({}, [claude("main", { usage: usage(43, 11) }), claude("max2", { usage: { ...usage(34), fable: null } })]));
  const mixedRows = screenText(mixed.state);
  expect(mixedRows.find(row => row.includes("● max2"))).toMatch(/34% +4d12h +X+ +n\/a/);
  // No account has one: no column, the table from before.
  const none = openScreen(snapshot({}, [claude("main", { usage: { ...usage(43), fable: null } }), claude("max2", { usage: { ...usage(34), fable: null } })]));
  const noneRows = screenText(none.state);
  expect(noneRows.find(row => row.includes("5-Hour"))).not.toContain("Fable");
  expect(noneRows.find(row => row.includes("● max2"))).toMatch(/34% +4d12h +│/);

  // No account reports one: the table is the one from before.
  const before = openScreen(snapshot({}, [claude("main", { usage: usage(43) }), claude("max2", { usage: usage(34) })]));
  expect(screenText(before.state).find(row => row.includes("5-Hour"))).not.toContain("Fable");
});

test("a Resets column while an account has free limit resets left: how many, and the nearest expiry", () => {
  const usage = (resets?: { availableCount: number; nextExpiresAt: number | null }) => ({
    fiveHour: null, sevenDay: { utilization: 43, resetsAt: NOW + 108 * H }, noFiveHourLimit: true,
    fable: { utilization: 11, resetsAt: NOW + 108 * H },
    ...(resets ? { resetCredits: resets } : {}),
  });
  const credits = { balanceUsd: 200, grantedUsd: 200, expiresAt: [NOW + 20 * 24 * H + 3 * H], active: false };
  const snap = snapshot({}, [
    claude("main", { usage: usage({ availableCount: 2, nextExpiresAt: NOW + 4 * 24 * H + 3 * H }), credits }),
    claude("max2", { usage: usage(), credits }),
  ]);
  const { state } = openScreen(snap);
  const rows = screenText(state);
  const header = rows.find(row => row.includes("5-Hour"))!;
  const main = rows.find(row => row.includes("● main"))!;
  const max2 = rows.find(row => row.includes("● max2"))!;
  expect(header).toMatch(/Fable +Resets +Credits/);
  expect(main).toMatch(/11% +4d12h +2 4d +\$200 20d/);
  expect(main.indexOf("2 4d")).toBe(header.indexOf("Resets"));
  // An account with none keeps the column blank, and its credits stay in line.
  expect(max2.indexOf("$200")).toBe(header.indexOf("Credits"));
  expect(main.indexOf("$200")).toBe(header.indexOf("Credits"));

  expect(resetCell({ availableCount: 1, nextExpiresAt: null }, NOW)).toEqual({ count: "1", expiry: "" });
  expect(resetCell({ availableCount: 0, nextExpiresAt: NOW + H }, NOW)).toBeNull();
  expect(resetCell({ availableCount: 2, nextExpiresAt: NOW - H }, NOW)).toBeNull();
  expect(resetCell(null, NOW)).toBeNull();
  // Without any, no column.
  const none = openScreen(snapshot({}, [claude("main", { usage: usage() }), claude("max2", { usage: usage() })]));
  expect(screenText(none.state).find(row => row.includes("5-Hour"))).not.toContain("Resets");
});

test("an account whose claude.ai session needs the owner says so quietly in the Resets column", () => {
  const usage = (resets?: { availableCount: number; nextExpiresAt: number | null }) => ({
    fiveHour: null, sevenDay: { utilization: 43, resetsAt: NOW + 108 * H }, noFiveHourLimit: true,
    ...(resets ? { resetCredits: resets } : {}),
  });
  const snap = snapshot({}, [
    claude("main", { usage: usage({ availableCount: 2, nextExpiresAt: NOW + 120 * 24 * H }) }),
    claude("max2", { usage: usage(), webSession: "expired" }),
  ]);
  const rows = screenText(openScreen(snap).state);
  const header = rows.find(row => row.includes("5-Hour"))!;
  const max2 = rows.find(row => row.includes("● max2"))!;
  expect(header).toContain("Resets");
  expect(max2.indexOf("web session expired")).toBe(header.indexOf("Resets"));
  expect(rows.find(row => row.includes("● main"))).toMatch(/2 120d/);

  // Its own resets win over the note; each problem has its words.
  const both = screenText(openScreen(snapshot({}, [claude("main", { usage: usage({ availableCount: 1, nextExpiresAt: null }), webSession: "missing" })])).state);
  expect(both.join("\n")).not.toContain("web session");
  expect(webSessionCell("missing")?.note).toBe("no web session");
  expect(webSessionCell("other_account")?.note).toBe("web session is another account's");
  expect(webSessionCell(null)).toBeNull();
  // With the switch off nothing is sent, and the table is the one from before.
  const off = screenText(openScreen(snapshot({}, [claude("main", { usage: usage() }), claude("max2", { usage: usage() })])).state);
  expect(off.find(row => row.includes("5-Hour"))).not.toContain("Resets");
});

test("an account's long-lived token shows only once it needs the owner", () => {
  const DAY = 24 * H;
  const usage = { fiveHour: null, sevenDay: { utilization: 43, resetsAt: NOW + 108 * H }, noFiveHourLimit: true };
  const row = (token: ClaudeAccountInfo["token"]) =>
    screenText(openScreen(snapshot({}, [claude("main", { usage }), claude("max2", { usage, token })])).state).find(line => line.includes("● max2"))!;
  expect(row({ expiresAt: NOW + 300 * DAY })).not.toContain("token");
  expect(row({ expiresAt: NOW + 12 * DAY + H })).toContain("token ends 12d");
  expect(row({ expiresAt: NOW + 300 * DAY, problem: "HTTP 401" })).toContain("token refused");
  expect(tokenNote({ expiresAt: NOW - DAY }, NOW)).toBe("token past its year");
  expect(tokenNote(null, NOW)).toBeNull();
  expect(tokenNote(undefined, NOW)).toBeNull();
});

test("a subscription end, an ended subscription and a pause show on the account's row", () => {
  const usage = { fiveHour: null, sevenDay: { utilization: 4, resetsAt: NOW + 150 * H }, noFiveHourLimit: true };
  const row = (extra: Partial<ClaudeAccountInfo>) =>
    screenText(openScreen(snapshot({}, [claude("main", { usage }), claude("max2", { usage, ...extra })])).state).find(line => line.includes("● max2"))!;
  expect(row({ subscriptionEndsAt: NOW + 70 * H })).toContain("ends 2d22h");
  expect(row({ paused: true })).toContain("paused");
  const ended = row({ state: "ended", subscriptionEndsAt: NOW - H });
  expect(ended).toContain("subscription ended");
  expect(ended).not.toContain("ends ");
});

function gemini(extra: Partial<GeminiAccountInfo> = {}): GeminiAccountInfo {
  return {
    email: "gem@example.com",
    plan: "Google AI Pro",
    signedIn: true,
    usageReadAt: NOW,
    shared: { fiveHour: { utilization: 25, resetsAt: NOW + 3 * H }, weekly: { utilization: 9, resetsAt: NOW + 120 * H } },
    argon: { fiveHour: null, weekly: { utilization: 40, resetsAt: NOW + 100 * H } },
    ...extra,
  };
}

test("a Gemini section: the Google account and plan with the shared limits, and Argon's own weekly limit", () => {
  const { state } = openScreen(snapshot({ gemini: gemini() }, [claude("main"), claude("max2")]));
  const rows = screenText(state);
  const text = rows.join("\n");
  expect(text).toMatch(/│ {2}Gemini +│/);
  expect(text).toMatch(/● gem@example\.com {2}Google AI Pro +━{6,14} +25% {2}3h +━{6,14} {3}9% {2}5d/);
  // Argon has no five-hour limit: crossed out like a Claude account without one.
  expect(text).toMatch(/● Argon +X{6,14} +n\/a +━{6,14} +40% {2}4d4h/);
  // Gemini comes after Claude, in the same columns.
  expect(rows.findIndex(row => row.includes("Gemini"))).toBeGreaterThan(rows.findIndex(row => row.includes("● max2")));
  const weeklyEnd = (name: string) => rows.find(row => row.includes(`● ${name}`))!.lastIndexOf("━");
  expect(weeklyEnd("gem@example.com")).toBe(weeklyEnd("main"));
  expect(weeklyEnd("Argon")).toBe(weeklyEnd("main"));
  const payload = renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW).payload;
  expect(payload).toContain(`${theme.success}● ${theme.bold}${theme.accent}gem@example.com`);
});

test("Gemini states: a spent limit, a first read still on its way, signed out, an older daemon", () => {
  const spent = gemini({ shared: { fiveHour: { utilization: 100, resetsAt: NOW + 2 * H }, weekly: { utilization: 30, resetsAt: NOW + 50 * H } } });
  let state = openScreen(snapshot({ gemini: spent }, [claude("main"), claude("max2")])).state;
  let text = screenText(state).join("\n");
  expect(text).toMatch(/● gem@example\.com {2}Google AI Pro · limited +━+ +100% {2}2h/);
  expect(renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW).payload).toContain(`${theme.warning}● `);
  // A spent window past its reset has started over.
  const later = renderAccountsScreen(state, state.accountsScreen!, 40, 150, NOW + 3 * H).payload;
  expect(later).not.toContain("limited");

  state = openScreen(snapshot({ gemini: gemini({ usageReadAt: null, shared: null, argon: null }) }, [claude("main"), claude("max2")])).state;
  text = screenText(state).join("\n");
  expect(text).toMatch(/● gem@example\.com {2}Google AI Pro +checking… +│/);
  expect(text).not.toContain("Argon");

  state = openScreen(snapshot({ gemini: gemini({ signedIn: false, email: null, plan: null, shared: null, argon: null }) }, [claude("main"), claude("max2")])).state;
  text = screenText(state).join("\n");
  expect(text).toMatch(/● Google account +signed out +│/);
  expect(text).toContain("sign in Gemini: exocortexd login gemini");

  state = openScreen(snapshot({ gemini: gemini({ signedIn: false, proxyAlias: "box" }) })).state;
  text = screenText(state).join("\n");
  expect(text).toContain("Gemini via box");
  expect(text).toContain("sign in Gemini on box: agy acp --login");
  expect(text).not.toContain("exocortexd login gemini");

  state = openScreen(snapshot({}, [claude("main"), claude("max2")])).state;
  expect(screenText(state).join("\n")).not.toContain("Gemini");
});

test("Gemini alone below a /proxy Claude takes the column labels; hidden sensitive info censors its email", () => {
  const snap = snapshot({ gemini: gemini() });
  snap.claude.proxied = true;
  const { state } = openScreen(snap);
  state.hideSensitiveInfo = true;
  const text = screenText(state).join("\n");
  expect(text).toMatch(/Gemini +5-Hour +Weekly/);
  expect(text).not.toContain("gem@example.com");
  expect(text).toContain("g**@example.com");
});

/** The owner's screen: Claude with resets and credits, OpenAI on an API key's credit grant, Gemini on a plan. */
function mixedProviders(openaiPlan: string | null = "api_key", geminiInfo: GeminiAccountInfo = gemini()) {
  const credits = (balanceUsd: number, expiresIn: number[]) => ({ balanceUsd, grantedUsd: 700, expiresAt: expiresIn.map(ms => NOW + ms), active: false });
  const usage = { fiveHour: null, sevenDay: { utilization: 100, resetsAt: NOW + 15 * H }, noFiveHourLimit: true, fable: { utilization: 9, resetsAt: NOW + 15 * H } };
  const snap = snapshot({ gemini: geminiInfo }, [
    claude("main", { state: "limited", usage: { ...usage, resetCredits: { availableCount: 1, nextExpiresAt: NOW + 13 * 24 * H + H } }, credits: credits(525, [13 * 24 * H + H, 141 * 24 * H + H, 343 * 24 * H + H]) }),
    claude("max2", { state: "limited", usage, credits: credits(200, [20 * 24 * H + H]) }),
  ]);
  snap.openai.accounts = [{ index: 1, email: "owner@example.com", displayName: null, plan: openaiPlan, current: true }];
  const { state } = openScreen(snap);
  state.usageByProvider.openai = {
    fiveHour: null, sevenDay: null,
    apiKey: {
      label: "sk-…abcd",
      today: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, estimatedCostUsd: 0, unpricedRequests: 0 },
      month: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, requests: 0, estimatedCostUsd: 0, unpricedRequests: 0 },
      credit: { amountUsd: 1000, since: "2026-10-20", expires: "2099-10-20", asOf: "2026-10-29", usedUsd: 66, firstTrackedDay: "2026-10-20", paceUsd: 0, paceDays: 0 },
    },
  };
  return state;
}

test("every section's Credits and Resets headers sit over their values, at every width", () => {
  const state = mixedProviders();
  for (const cols of [200, 150, 120, 100, 80, 60]) {
    const rows = screenText(state, 40, cols);
    const at = (needle: string, text: string) => rows.find(row => row.includes(needle))!.indexOf(text);
    const claudeCredits = at("Claude", "Credits");
    const openaiCredits = at("OpenAI", "Credits");
    if (cols >= 150) {
      expect(claudeCredits).toBeGreaterThan(0);
      expect(at("Claude", "Resets")).toBeGreaterThan(0);
    }
    // Both headings show the label, or the card cuts both off.
    expect(openaiCredits).toBe(claudeCredits);
    if (claudeCredits < 0) continue;
    for (const [row, value] of [["● main", "$525"], ["● max2", "$200"], ["owner@example.com", "≈$934"]] as const) {
      const index = at(row, value);
      if (index >= 0) expect([cols, row, index]).toEqual([cols, row, claudeCredits]);
    }
    const resets = at("Claude", "Resets");
    if (resets >= 0) expect(at("● main", "1 13d")).toBe(resets);
    // The usage columns line up across providers too: Claude's first percent (5-hour is n/a) and Gemini's second are both weekly.
    const percentEnd = (needle: string, nth: number) => {
      const hit = [...rows.find(row => row.includes(needle))!.matchAll(/\d+%/g)][nth];
      return hit ? hit.index! + hit[0].length : -1;
    };
    if (percentEnd("● main", 0) >= 0) expect(percentEnd("gem@example.com", 1)).toBe(percentEnd("● main", 0));
  }
});

test("subscribed providers come first, then credit- and API-only ones", () => {
  const order = (state: ReturnType<typeof createInitialState>) => {
    const rows = screenText(state);
    return ["Claude", "OpenAI", "Gemini"]
      .map(label => ({ label, at: rows.findIndex(row => new RegExp(`│ {2}${label}\\b`).test(row)) }))
      .filter(entry => entry.at >= 0).sort((a, b) => a.at - b.at).map(entry => entry.label);
  };
  // OpenAI on an API key: Gemini's plan goes above it.
  let state = mixedProviders("api_key");
  expect(order(state)).toEqual(["Claude", "Gemini", "OpenAI"]);
  // Claude's heading keeps the usage columns' labels; Gemini's and OpenAI's lines stay in them.
  const rows = screenText(state);
  expect(rows.find(row => row.includes("Claude"))).toContain("5-Hour");
  expect(rows.find(row => row.includes("Gemini"))).not.toContain("5-Hour");
  // A ChatGPT plan is a subscription: the usual order stays.
  expect(order(mixedProviders("plus"))).toEqual(["Claude", "OpenAI", "Gemini"]);
  expect(order(mixedProviders("free"))).toEqual(["Claude", "Gemini", "OpenAI"]);
  // Gemini signed out has no plan: below a subscribed OpenAI, still above none.
  const signedOut = gemini({ signedIn: false, email: null, plan: null, shared: null, argon: null });
  expect(order(mixedProviders("pro", signedOut))).toEqual(["Claude", "OpenAI", "Gemini"]);
  expect(order(mixedProviders(null, signedOut))).toEqual(["Claude", "OpenAI", "Gemini"]);
  // Only the remote's Claude login: still a subscription, and the first table below it takes the labels.
  state = mixedProviders("api_key");
  state.accountsScreen!.snapshot!.claude.proxied = true;
  expect(order(state)).toEqual(["Claude", "Gemini", "OpenAI"]);
  expect(screenText(state).find(row => row.includes("Gemini"))).toContain("5-Hour");
  // Claude accounts that are not subscriptions go below Gemini's plan, which then carries the labels.
  state = mixedProviders("api_key");
  for (const account of state.accountsScreen!.snapshot!.claude.accounts) account.state = "not_subscription";
  expect(order(state)).toEqual(["Gemini", "Claude", "OpenAI"]);
  expect(screenText(state).find(row => row.includes("Gemini"))).toContain("5-Hour");
});
