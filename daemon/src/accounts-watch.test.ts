import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { createAccountsWatch } from "./accounts-watch";
import { proxiedConversationName, setIsolatedRoute } from "./provider-proxy/route";
import { emitClaudeAccountsChanged } from "./providers/anthropic/account-events";
import { DEFAULT_ROUTING_POLICY } from "./providers/anthropic/routing";
import type { AccountsEvent, ClaudeAccountInfo, ClaudeAccountsInfo, Event, GeminiAccountInfo, OpenAIAccountInfo } from "./protocol";
import type { ConnectedClient } from "./server";
import { LineSplitter } from "./line-splitter";

beforeEach(() => { jest.useFakeTimers({ now: Date.now() }); });
afterEach(() => { jest.useRealTimers(); });

function account(id: string, extra: Partial<ClaudeAccountInfo> = {}): ClaudeAccountInfo {
  return {
    id, email: `${id}@example.com`, plan: "max", configDir: `~/.claude-${id}`, state: "ready", stateDetail: null,
    limitedUntil: null, blockedUntil: null, usage: null, usageUpdatedAt: null, activeTurns: 0, conversations: [],
    loginCommand: null, ...extra,
  };
}

function fakeClient(): ConnectedClient {
  return { id: "c1", socket: { destroyed: false }, subscriptions: new Set(), lines: new LineSplitter(), capabilities: new Set() } as unknown as ConnectedClient;
}

function setup(claudeIds: string[], openai: OpenAIAccountInfo[] = [], initialGemini: GeminiAccountInfo | null = null) {
  const sent: Array<{ client: ConnectedClient; event: Event }> = [];
  let accounts = claudeIds.map(id => account(id));
  let refreshes = 0;
  let gemini = initialGemini;
  let geminiRefreshes = 0;
  const convIds: Array<string | null> = [];
  let onClosed: ((client: ConnectedClient) => void) | null = null;
  const watch = createAccountsWatch({
    onClientClosed: listener => {
      onClosed = listener;
      return () => { onClosed = null; };
    },
    send: (client, event) => { sent.push({ client, event }); },
    claudeInfo: (convId): ClaudeAccountsInfo => {
      convIds.push(convId ?? null);
      return { proxied: false, accounts, combined: null, routing: { ...DEFAULT_ROUTING_POLICY }, nextNewWork: null };
    },
    openaiAccounts: () => openai,
    refreshClaude: async () => { refreshes += 1; return null; },
    isProxied: () => false,
    geminiInfo: () => gemini,
    refreshGemini: async () => { geminiRefreshes += 1; },
  });
  return {
    watch, sent, convIds,
    disconnect(client: ConnectedClient) { onClosed?.(client); },
    listening: () => onClosed !== null,
    refreshes: () => refreshes,
    geminiRefreshes: () => geminiRefreshes,
    setGemini: (next: GeminiAccountInfo | null) => { gemini = next; },
    setAccounts: (next: ClaudeAccountInfo[]) => { accounts = next; },
    snapshots: () => sent.map(entry => entry.event).filter((event): event is AccountsEvent => event.type === "accounts"),
  };
}

test("accounts answers with a structured snapshot, enabled with one or more accounts", () => {
  const single = setup(["main"]);
  single.watch.handle(fakeClient(), { type: "accounts", reqId: "r1" });
  expect(single.snapshots()).toHaveLength(1);
  expect(single.snapshots()[0]).toMatchObject({ reqId: "r1", snapshot: { enabled: true, claude: { accounts: [{ id: "main" }] } } });

  const pair = setup(["main", "max2"]);
  pair.watch.handle(fakeClient(), { type: "accounts", reqId: "r2", convId: "conv-1" });
  expect(pair.snapshots()[0].snapshot.enabled).toBe(true);
  expect(pair.convIds).toEqual(["conv-1"]);

  const openai = setup([], [
    { index: 1, email: "a@example.com", displayName: null, plan: "pro", current: true },
  ]);
  const client = fakeClient();
  openai.watch.handle(client, { type: "accounts", reqId: "r3", watch: true });
  expect(openai.snapshots()[0].snapshot).toMatchObject({ enabled: true, openai: { proxied: false, accounts: [{ index: 1 }] } });
  // An OpenAI pool alone is watched without checking Claude.
  expect(openai.watch.watcherCount()).toBe(1);
  expect(openai.refreshes()).toBe(0);
  openai.watch.handle(client, { type: "accounts", watch: false });
});

test.each(["openai", "anthropic"] as const)("untrusted %s alone keeps the Accounts card available", provider => {
  const events: Event[] = [];
  const watch = createAccountsWatch({
    send: (_, event) => { events.push(event); },
    claudeInfo: () => ({
      proxied: provider === "anthropic", accounts: [], combined: null,
      routing: { ...DEFAULT_ROUTING_POLICY }, nextNewWork: null,
    }),
    openaiAccounts: () => [],
    geminiInfo: () => null,
  });
  setIsolatedRoute(provider, { alias: "box", controller: new AbortController(), report() {} });
  try {
    watch.handle(fakeClient(), { type: "accounts", watch: true });
    expect(events[0]).toMatchObject({ type: "accounts", snapshot: { enabled: true } });
    expect(watch.watcherCount()).toBe(1);
  } finally {
    watch.dispose();
    setIsolatedRoute(provider, null);
  }
});

test("the snapshot carries the Gemini sign-in and plan limits; watching re-reads them and pushes the change", async () => {
  const limits = (pct: number): GeminiAccountInfo => ({
    email: "g@example.com", plan: "Google AI Pro", signedIn: true, usageReadAt: Date.now(),
    shared: { fiveHour: { utilization: pct, resetsAt: Date.now() + 3_600_000 }, weekly: { utilization: 4, resetsAt: Date.now() + 86_400_000 } },
    argon: { fiveHour: null, weekly: { utilization: 0, resetsAt: null } },
  });
  const none = setup(["main", "max2"]);
  none.watch.handle(fakeClient(), { type: "accounts", reqId: "r0" });
  expect(none.snapshots()[0].snapshot.gemini).toBeNull();

  const t = setup([], [], limits(10));
  const client = fakeClient();
  t.watch.handle(client, { type: "accounts", reqId: "r1", watch: true });
  expect(t.snapshots()[0].snapshot.gemini).toMatchObject({ email: "g@example.com", plan: "Google AI Pro", shared: { fiveHour: { utilization: 10 } }, argon: { weekly: { utilization: 0 } } });
  expect(t.snapshots()[0].snapshot.enabled).toBe(true);
  expect(t.geminiRefreshes()).toBe(1);
  t.setGemini(limits(30));
  await t.watch.settled();
  jest.advanceTimersByTime(250);
  expect(t.snapshots()).toHaveLength(2);
  expect(t.snapshots().at(-1)!.snapshot.gemini!.shared!.fiveHour!.utilization).toBe(30);
  t.watch.handle(client, { type: "accounts", watch: false });

  // An OpenAI pool with Gemini: Gemini is still kept fresh, Claude is not checked.
  const openai = setup([], [
    { index: 1, email: "a@example.com", displayName: null, plan: "pro", current: true },
    { index: 2, email: "b@example.com", displayName: null, plan: "plus", current: false },
  ], limits(10));
  openai.watch.handle(client, { type: "accounts", watch: true });
  await openai.watch.settled();
  expect(openai.geminiRefreshes()).toBe(1);
  expect(openai.refreshes()).toBe(0);
  openai.watch.handle(client, { type: "accounts", watch: false });
});

test("watchers get a push per burst of changes until they stop watching", async () => {
  const t = setup(["main", "max2"]);
  const client = fakeClient();
  t.watch.handle(client, { type: "accounts", reqId: "open", watch: true, convId: "conv-1" });
  expect(t.watch.watcherCount()).toBe(1);
  expect(t.refreshes()).toBe(1);
  await t.watch.settled();
  // Let the initial refresh push settle, so it cannot mask a missing subscription.
  jest.advanceTimersByTime(250);
  const before = t.snapshots().length;

  t.setAccounts([account("main", { activeTurns: 1 }), account("max2")]);
  emitClaudeAccountsChanged();
  emitClaudeAccountsChanged();
  jest.advanceTimersByTime(249);
  expect(t.snapshots()).toHaveLength(before);
  jest.advanceTimersByTime(1);
  const pushed = t.snapshots().slice(before);
  expect(pushed).toHaveLength(1);
  expect(pushed[0].reqId).toBeUndefined();
  expect(pushed[0].snapshot.claude.accounts[0].activeTurns).toBe(1);
  expect(t.convIds.at(-1)).toBe("conv-1");

  t.watch.handle(client, { type: "accounts", reqId: "close", watch: false });
  expect(t.watch.watcherCount()).toBe(0);
  const count = t.sent.length;
  emitClaudeAccountsChanged();
  jest.advanceTimersByTime(60_000);
  expect(t.refreshes()).toBe(1);
  expect(t.sent.length).toBe(count);
});

test("an idle OpenAI-only watch releases a disconnected client without waiting for a push", () => {
  const t = setup([], [{ index: 1, current: true, email: null, displayName: null, plan: "pro" }]);
  const client = fakeClient();
  t.watch.handle(client, { type: "accounts", watch: true });
  t.disconnect(client);
  jest.advanceTimersByTime(120_000);
  expect(t.watch.watcherCount()).toBe(0);
});

test("a disconnected watcher stops refreshing while other live cards stay subscribed", async () => {
  const t = setup(["main"]);
  const a = fakeClient(), b = fakeClient();
  t.watch.handle(a, { type: "accounts", watch: true });
  t.watch.handle(b, { type: "accounts", watch: true });
  await t.watch.settled();
  t.disconnect(a);
  jest.advanceTimersByTime(250);
  expect(t.sent.map(entry => entry.client === a)).toEqual([true, false, false]);
  t.disconnect(b);
  jest.advanceTimersByTime(120_000);
  expect(t.refreshes()).toBe(1);
});

test("stopping the daemon releases open watchers and cancels their pending pushes", async () => {
  const t = setup(["main"]);
  t.watch.handle(fakeClient(), { type: "accounts", watch: true });
  expect(t.listening()).toBe(true);
  t.watch.changed();
  t.watch.dispose();
  await t.watch.settled();
  jest.advanceTimersByTime(120_000);
  expect(t.listening()).toBe(false);
  expect(t.snapshots()).toHaveLength(1);
  expect(t.refreshes()).toBe(1);
});

test("empty snapshots skip the watch; a single account is watched until the socket closes", async () => {
  const empty = setup([]);
  empty.watch.handle(fakeClient(), { type: "accounts", watch: true });
  expect(empty.watch.watcherCount()).toBe(0);
  expect(empty.refreshes()).toBe(0);

  const single = setup(["main"]);
  const client = fakeClient();
  single.watch.handle(client, { type: "accounts", watch: true });
  expect(single.watch.watcherCount()).toBe(1);
  expect(single.refreshes()).toBe(1);
  (client.socket as { destroyed: boolean }).destroyed = true;
  single.watch.changed();
  await single.watch.settled();
  jest.advanceTimersByTime(250);
  expect(single.watch.watcherCount()).toBe(0);
});

test("under /proxy the screen shows the remote's pool, refreshed through the remote", async () => {
  const sent: Event[] = [];
  let shared: ReturnType<NonNullable<Parameters<typeof createAccountsWatch>[0]["proxiedClaude"]>> = null;
  let localRefreshes = 0;
  let remoteRefreshes = 0;
  const watch = createAccountsWatch({
    send: (_client, event) => { sent.push(event); },
    claudeInfo: (): ClaudeAccountsInfo => ({
      proxied: true,
      accounts: [account("main", { conversations: [{ convId: "here", lastUsedAt: Date.now(), running: true, warm: true }] })],
      combined: null,
      routing: { ...DEFAULT_ROUTING_POLICY },
      nextNewWork: null,
    }),
    openaiAccounts: () => [],
    refreshClaude: async () => { localRefreshes += 1; return null; },
    refreshProxiedClaude: async () => { remoteRefreshes += 1; return null; },
    isProxied: () => false,
    proxiedClaude: () => shared,
    geminiInfo: () => null,
  });
  const snapshots = () => sent.filter((event): event is AccountsEvent => event.type === "accounts").map(event => event.snapshot);

  // Not shared (yet, or an older remote): nothing to show, as before.
  watch.handle(fakeClient(), { type: "accounts", reqId: "r1", watch: true });
  expect(snapshots()[0]).toMatchObject({ enabled: false, claude: { proxied: true } });
  expect(watch.watcherCount()).toBe(0);

  shared = {
    pool: {
      proxied: false,
      accounts: [
        account("main", { conversations: [{ convId: `proxy:${proxiedConversationName("here")}`, lastUsedAt: Date.now(), running: true, warm: true }] }),
        account("max2", { conversations: [{ convId: "there", lastUsedAt: Date.now(), running: false, warm: true }] }),
      ],
      combined: null,
      routing: { ...DEFAULT_ROUTING_POLICY },
      nextNewWork: { account: "max2", detail: "it is furthest behind its weekly pace (90% left over 5 days vs 60% over 6 days)" },
    },
    remote: { alias: "whale", host: "yeyito@whale", state: "connected" },
  };
  const client = fakeClient();
  watch.handle(client, { type: "accounts", reqId: "r2", watch: true });
  const snapshot = snapshots()[1];
  expect(snapshot.enabled).toBe(true);
  expect(snapshot.claude).toMatchObject({ proxied: false, remote: { alias: "whale" }, nextNewWork: { account: "max2" } });
  expect(snapshot.claude.accounts[0].conversations.map(conv => [conv.convId, conv.remote ?? false])).toEqual([["here", false]]);
  expect(snapshot.claude.accounts[1].conversations.map(conv => [conv.convId, conv.remote ?? false])).toEqual([["there", true]]);
  await watch.settled();
  expect(remoteRefreshes).toBe(1);
  expect(localRefreshes).toBe(0);
  watch.handle(client, { type: "accounts", watch: false });
  expect(watch.watcherCount()).toBe(0);
});
