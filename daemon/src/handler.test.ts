import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { clearConversationDefaults, configuredConversationDefaults, productConversationDefaults, saveConversationDefaults } from "@exocortex/shared/config";
import { localMacroEnvironment } from "@exocortex/shared/macro-environment";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { listUserMacros, userMacrosPath } from "./user-macros";
import { join } from "node:path";
import { registerAppConversation, removeAppConversationRecord } from "./app-registry";
import { resumeQueuedMessageDelivery, suspendQueuedMessageDelivery } from "./message-queue";
import { chronoInternalsForTest, deferChronoSleep, listDeferredChronoSleeps } from "./chrono-service";
import { DaemonServer, type ConnectedClient } from "./server";
import { purge, listSummaries, loadFromDisk, removeMany, appendMessages, consumeGoalContinuationAfterStream, create, deleteFolder, isUnread, mute, ensureTopLevelFolder, findTopLevelFolderByName, get, getQueuedMessageById, getQueuedMessages, getSummary, listQueuedMessages, pushGlobalIdleQueuedMessage, pushQueuedMessage, remove, removeQueuedMessageById, setGoal, setSubagentPolicy, updateGoalStatus } from "./conversations";
import { loadConversationBtwState, save, saveConversationBtwState } from "./persistence";
import { notifyConversationRemoved } from "./conversation-lifecycle";
import { createConversation, DEFAULT_MODEL_BY_PROVIDER, DEFAULT_PROVIDER_ID, defaultEffortForModelId, type UserMessageAutomation } from "./messages";
import { appendToStreamingBlock, clearActiveJob, clearActiveSteerHandler, clearActiveToolBackgrounder, clearCurrentStreamingBlocks, getStreamTurnId, initStreamingState, replaceCurrentStreamingBlocks, setActiveJob, setActiveSteerHandler, setActiveToolBackgrounder, setStreamingCommittedBlocks, setStreamingCommittedMessageCount } from "./streaming";
import { acknowledgeSubagentNotification, beginPendingSubagentNotification, getSubagentNotificationRuntime, listPendingSubagentNotifications, removePendingSubagentNotificationsForConversation } from "./subagent-notifications";
import { beginDaemonShutdown, getDaemonShutdownMode, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import { clearActiveGoalRestartMarker, clearInterruptedStreamIds, hasActiveGoalRestartMarker, readInterruptedStreamIds } from "./restart-markers";
import { invalidateCredentialsCache } from "./auth";
import { clearProviderAuth, saveProviderAuth } from "./store";
import { resetExternalNotificationsForTest } from "./external-notifications";
import { listPendingExternalNotificationSoftWakes, resetExternalNotificationSoftWakesForTest } from "./external-notification-soft-wakes";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { getConversationActivityCounts, getConversationTasks, resetConversationActivityForTest, setBackgroundTaskActive, setChronoTaskActive } from "./conversation-activity";
import { getProviderAdapter } from "./providers/catalog";
import { openClaudeCodeSession } from "./providers/anthropic/session";
import { HISTORY_PAGE_BYTE_BUDGET, THROUGH_PROMPT_BYTE_BUDGET, estimateEntryRows } from "./history-pagination";
import { computeSidebarDigest } from "@exocortex/shared/sidebar-digest";
import type { DisplayEntry } from "./display";
import { ensureConversationWorkspace } from "./workspace-service";

interface TestAssistantOutcome {
  ok: boolean;
  blocks: never[];
  tokens: number;
  durationMs: number;
  endedAt: number;
  error?: string;
  aborted?: boolean;
  watchdog?: boolean;
}

const makeAssistantOutcome = (overrides: Partial<TestAssistantOutcome> = {}): TestAssistantOutcome => ({
  ok: true,
  blocks: [],
  tokens: 0,
  durationMs: 0,
  endedAt: Date.now(),
  ...overrides,
});

/** Like real orchestration, an accepted turn removes its durable queue entry. */
function acceptQueueEntry(options: unknown): void {
  const entryId = (options as { queueEntryId?: string } | undefined)?.queueEntryId;
  if (entryId) removeQueuedMessageById(entryId);
}
/** orchestrateSendMessage takes its turn options ninth; replay and compaction take theirs seventh. */
const acceptSend = async (...args: unknown[]) => { acceptQueueEntry(args[8]); return makeAssistantOutcome(); };
const acceptTurn = async (...args: unknown[]) => { acceptQueueEntry(args[6]); return makeAssistantOutcome(); };
const orchestrateSendMessage = mock(acceptSend);
const orchestrateReplayConversation = mock(acceptTurn);
const orchestrateCompactConversation = mock(acceptTurn);
const orchestrateGoalCycle = mock(async () => {});
const getDaemonUpdateStatus = mock(async () => "restart_needed" as const);
const peekDaemonUpdateStatus = mock((): "none" | null => null);
mock.module("./update-status", () => ({ getDaemonUpdateStatus, peekDaemonUpdateStatus }));

mock.module("./orchestrator", () => ({
  orchestrateSendMessage,
  orchestrateReplayConversation,
  orchestrateCompactConversation,
  orchestrateGoalCycle,
}));

const { createHandler, setQueuePumpDelayForTest } = await import("./handler");

/** The queue's readiness poll in the tests that shorten it (120 ms by default). */
const QUEUE_PUMP_TEST_MS = 20;
function useQueueClock(): void {
  jest.useFakeTimers({ now: Date.now() });
  setQueuePumpDelayForTest(QUEUE_PUMP_TEST_MS);
}
function restoreQueueClock(): void {
  setQueuePumpDelayForTest(null);
  jest.useRealTimers();
}
/** Let each pump dispatch its async jobs and schedule the next readiness poll. */
async function queuePumps(count = 3): Promise<void> {
  for (let i = 0; i < count; i++) {
    jest.advanceTimersByTime(QUEUE_PUMP_TEST_MS);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
async function queueSettles(done: () => boolean): Promise<void> {
  for (let i = 0; i < 40 && !done(); i++) await queuePumps(1);
  expect(done()).toBe(true);
  await queuePumps(); // An extra dispatch must still show up.
}

test("status-only ping returns the host's runtime status without sidebar/usage bootstrap", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const server = {
    sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
    broadcast: mock(() => {}),
    sendToSubscribers: mock(() => {}),
    sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}),
    unsubscribe: mock(() => {}),
    hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  await handle({} as never, { type: "ping", reqId: "status-only", updateStatusOnly: true });
  expect(sent).toEqual([{ type: "pong", reqId: "status-only", updateStatus: "restart_needed" }]);
  expect(server.broadcast).not.toHaveBeenCalled();
  sent.length = 0;
  await handle({} as never, { type: "ping", reqId: "bootstrap" });
  expect(sent.find(event => event.type === "pong")).toMatchObject({ reqId: "bootstrap", sidebarUndoAck: true, deliveryEpoch: expect.any(String) });
  expect(sent.find(event => event.type === "tools_available")?.macroEnvironment)
    .toEqual(localMacroEnvironment());
  expect(sent.find(event => event.type === "tools_available")?.conversationDefaults)
    .toEqual({ defaults: productConversationDefaults(), configured: false });
  // Experimental flags ride along so remote TUIs never read a local config.
  expect(sent.find(event => event.type === "tools_available")?.experimental).toEqual({ images: true });
});

test("token statistics are pushed only to clients that predate get_token_stats", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const stats = Promise.withResolvers<void>();
  const server = {
    sendTo: mock((_client: unknown, event: Record<string, unknown>) => {
      sent.push(event);
      if (event.type === "token_stats") stats.resolve();
    }),
    broadcast: mock(() => {}),
    sendToSubscribers: mock(() => {}),
    sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}),
    unsubscribe: mock(() => {}),
    hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  const legacy = { capabilities: new Set() };
  const capable = { capabilities: new Set() };
  await handle(capable as never, { type: "client_capabilities", capabilities: ["token-stats-on-demand"] });
  await handle(legacy as never, { type: "ping" });
  // Follows once the other instances' files are read.
  await stats.promise;
  expect(sent.filter(event => event.type === "token_stats")).toHaveLength(1);
  sent.length = 0;
  await handle(capable as never, { type: "ping" });
  expect(sent.some(event => event.type === "conversations_list")).toBe(true);
  expect(sent.some(event => event.type === "token_stats")).toBe(false);
  await handle(capable as never, { type: "get_token_stats", reqId: "tokens-1" });
  expect(sent.at(-1)).toMatchObject({ type: "token_stats", reqId: "tokens-1", stats: { days: expect.any(Array) } });
});

test("the bootstrap carries the warm update status ahead of the sidebar, only to clients that take pushes", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const server = {
    sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
    broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  peekDaemonUpdateStatus.mockImplementation(() => "none");
  try {
    const legacy = { capabilities: new Set() };
    await handle(legacy as never, { type: "ping" });
    expect(sent.some(event => event.type === "update_status")).toBe(false);

    sent.length = 0;
    const capable = { capabilities: new Set() };
    await handle(capable as never, { type: "client_capabilities", capabilities: ["update-status-push"] });
    await handle(capable as never, { type: "ping" });
    const types = sent.map(event => event.type);
    expect(sent.find(event => event.type === "update_status")).toEqual({ type: "update_status", status: "none" });
    expect(types.indexOf("update_status")).toBeLessThan(types.indexOf("conversations_list"));

    // Not known yet (a daemon that just started): pushed later instead.
    sent.length = 0;
    peekDaemonUpdateStatus.mockImplementation(() => null);
    await handle(capable as never, { type: "ping" });
    expect(sent.some(event => event.type === "update_status")).toBe(false);
  } finally {
    peekDaemonUpdateStatus.mockImplementation(() => null);
  }
});

// Seed the stored chats, then build the real sidebar index once. Calling
// create/remove per row rewrites the whole JSON index at every step.
function seedSidebar(prefix: string, count: number): string[] {
  const ids = Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
  ids.forEach((id, i) => save(createConversation(id, "openai", "gpt-5.4", -i, `${prefix} ${i}`, "high")));
  loadFromDisk();
  return ids;
}

test("an incremental bootstrap leads with the view's first page and ends with the rest", async () => {
  const sent: Array<Record<string, any>> = [];
  const server = {
    sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
    broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  const created = seedSidebar("incremental", 120);
  try {
    sent.length = 0;
    await handle({ capabilities: new Set() } as never, { type: "list_conversations", reqId: "all" });
    const all = sent.find(event => event.type === "conversations_list")!.conversations.map((c: { id: string }) => c.id);
    expect(all).toEqual(expect.arrayContaining(created));
    const focused = all.at(-1);

    const view = { folderView: "tree", currentFolderId: null, expandedFolderIds: [], scrollOffset: 0, rows: 20, conversationIds: [focused] };
    const capable = { capabilities: new Set() };
    await handle(capable as never, { type: "client_capabilities", capabilities: ["sidebar-incremental"], sidebarView: view as never });
    sent.length = 0;
    await handle(capable as never, { type: "ping" });
    const types = sent.map(event => event.type);
    expect(types[0]).toBe("pong");
    expect(types[1]).toBe("conversations_list");
    // Shortcuts must already expand when the client receives its queue, before the bulk rows.
    expect(types.indexOf("user_macros")).toBeGreaterThan(types.indexOf("tools_available"));
    expect(types.indexOf("user_macros")).toBeLessThan(types.indexOf("queue_updated"));
    expect(types.indexOf("queue_updated")).toBeLessThan(types.lastIndexOf("conversations_list"));
    expect(types.at(-1)).toBe("conversations_list");
    const page = sent[1]!;
    const rest = sent.at(-1)!;
    expect(page.sidebarPartial.remaining).toBe(rest.conversations.length);
    expect(rest.sidebarRest).toBe(true);
    expect(rest.folders).toBeUndefined();
    expect(page.conversations.length).toBeLessThan(all.length);
    expect(page.conversations.some((c: { id: string }) => c.id === focused)).toBe(true);
    expect([...page.conversations, ...rest.conversations].map((c: { id: string }) => c.id).sort()).toEqual([...all].sort());

    // With a digest of a list held from before, the page still leads and only what changed follows.
    const rows = [...page.conversations, ...rest.conversations].map((c: { id: string }) => [c.id, JSON.stringify(c)] as [string, string]);
    const digest = computeSidebarDigest(rows, JSON.stringify(page.folders));
    const holding = { capabilities: new Set() };
    await handle(holding as never, { type: "client_capabilities", capabilities: ["sidebar-incremental", "sidebar-digest-sync"], sidebarView: view as never, sidebarDigest: digest });
    sent.length = 0;
    await handle(holding as never, { type: "ping" });
    const [ledBy, changes] = sent.filter(event => event.type === "conversations_list");
    expect(ledBy).toEqual(page);
    expect(sent.at(-1)).toBe(changes!);
    expect(changes).toMatchObject({ conversations: [], sidebarBuckets: [] });
    expect(changes!.sidebarRest).toBeUndefined();

    // The view is used once; a client without the capability gets one whole list.
    sent.length = 0;
    await handle(capable as never, { type: "ping" });
    expect(sent.filter(event => event.type === "conversations_list")).toHaveLength(1);
    const legacy = { capabilities: new Set() };
    await handle(legacy as never, { type: "client_capabilities", capabilities: [], sidebarView: view as never });
    sent.length = 0;
    await handle(legacy as never, { type: "ping" });
    const lists = sent.filter(event => event.type === "conversations_list");
    expect(lists).toHaveLength(1);
    expect(lists[0]!.sidebarPartial).toBeUndefined();
  } finally {
    removeMany(created, false);
  }
});

test("a long chat list goes out in slices, and what changes meanwhile follows it", async () => {
  const server = new DaemonServer("unused", () => {});
  const handle = createHandler(server);
  const written: string[] = [];
  const socket = { destroyed: false, write: (data: string | Uint8Array) => { written.push(typeof data === "string" ? data : new TextDecoder().decode(data)); return false; } };
  const client = { id: "plain", capabilities: new Set(), subscriptions: new Set(), socket } as unknown as ConnectedClient;
  (server as any).clients.set("plain", client);
  const created = seedSidebar("sliced", 600);
  const lines = () => written.join("").trim().split("\n").map(line => JSON.parse(line) as Record<string, any>);
  try {
    const expected = listSummaries().map(row => row.id);
    expect(expected).toEqual(expect.arrayContaining(created));
    await handle(client, { type: "list_conversations", reqId: "all" });
    expect(written.length).toBe(1);
    const last = expected.filter(id => id.startsWith("sliced-")).slice(-2);
    // One not sent yet goes, one is renamed, and both are told as well.
    await handle(client, { type: "delete_conversation", convId: last[0]! });
    await handle(client, { type: "rename_conversation", convId: last[1]!, title: "renamed meanwhile" });
    expect(written.length).toBe(1);
    await client.sendingRead;
    const [list, ...after] = lines();
    expect(list).toMatchObject({ type: "conversations_list", reqId: "all", folders: expect.any(Array) });
    expect(list!.conversations.map((row: { id: string }) => row.id)).toEqual(expected.filter(id => id !== last[0]));
    expect(list!.conversations.find((row: { id: string }) => row.id === last[1]).title).toBe("renamed meanwhile");
    expect(after.map(event => event.type)).toEqual(expect.arrayContaining(["queue_updated", "conversation_deleted", "conversation_updated"]));
    // Two at once: each is whole.
    written.length = 0;
    await handle(client, { type: "list_conversations", reqId: "one" });
    await handle(client, { type: "list_conversations", reqId: "two" });
    await client.sendingRead;
    const lists = lines().filter(event => event.type === "conversations_list");
    expect(lists.map(event => event.reqId)).toEqual(["one", "two"]);
    expect(lists[1]!.conversations).toEqual(lists[0]!.conversations);
  } finally {
    removeMany(created, false);
  }
});

test("a sidebar digest answers one bootstrap with only the changed buckets", async () => {
  const sent: Array<Record<string, any>> = [];
  const server = {
    sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
    broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  const full = async (client: object) => {
    sent.length = 0;
    await handle(client as never, { type: "list_conversations", reqId: "full" });
    return sent.find(event => event.type === "conversations_list")!;
  };
  const baseline = await full({ capabilities: new Set() });
  const rows = baseline.conversations.map((c: { id: string }) => [c.id, JSON.stringify(c)] as [string, string]);
  const digest = computeSidebarDigest(rows, JSON.stringify(baseline.folders));

  const legacy = { capabilities: new Set() };
  await handle(legacy as never, { type: "client_capabilities", capabilities: [], sidebarDigest: digest });
  expect((await full(legacy)).sidebarBuckets).toBeUndefined();

  const capable = { capabilities: new Set() };
  await handle(capable as never, { type: "client_capabilities", capabilities: ["sidebar-digest-sync"], sidebarDigest: digest });
  sent.length = 0;
  await handle(capable as never, { type: "ping" });
  const answer = sent.find(event => event.type === "conversations_list")!;
  expect(answer.sidebarBuckets).toEqual([]);
  expect(answer.conversations).toEqual([]);
  expect(answer.folders).toBeUndefined();
  // Single use: later lists are complete again.
  expect((await full(capable)).conversations).toHaveLength(baseline.conversations.length);
});

test("repeated identical tools_available snapshots are broadcast once", async () => {
  const broadcasts: Array<Record<string, unknown>> = [];
  const server = {
    sendTo: mock(() => {}),
    broadcast: mock((event: Record<string, unknown>) => { broadcasts.push(event); }),
    sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
  };
  const handle = createHandler(server as never);
  const toolsAvailable = () => broadcasts.filter(event => event.type === "tools_available").length;
  await handle({} as never, { type: "logout", reqId: "first", provider: "deepseek" });
  const afterFirst = toolsAvailable();
  expect(afterFirst).toBeLessThanOrEqual(1);
  await handle({} as never, { type: "logout", reqId: "second", provider: "deepseek" });
  expect(toolsAvailable()).toBe(afterFirst);
});

const IDS: string[] = [];

function mkId(suffix: string): string {
  const id = `handler-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  return id;
}

function cleanupIds(): void {
  resetDaemonShutdownModeForTest();
  for (const id of IDS.splice(0)) {
    clearActiveJob(id);
    removePendingSubagentNotificationsForConversation(id);
    remove(id);
  }
  const subagentsFolder = findTopLevelFolderByName("subagents");
  if (subagentsFolder) deleteFolder(subagentsFolder.id);
}

describe("standby conversation IPC", () => {
  function createPrewarmSpy() { return spyOn(getProviderAdapter("openai"), "prewarmConversation"); }
  let prewarm: ReturnType<typeof createPrewarmSpy>;
  beforeEach(() => { prewarm = createPrewarmSpy(); prewarm.mockResolvedValue(undefined); });
  afterEach(() => { prewarm.mockRestore(); cleanupIds(); });
  // Keep this spy scoped to these tests; other handler tests exercise real auth.
  test("reserved drafts warm only the transport, without creating conversation history", async () => {
    const id = `${Date.now()}-warm01`;
    IDS.push(id);
    const sent: unknown[] = [];
    const handle = createHandler({
      sendTo: (_client: unknown, event: unknown) => sent.push(event),
    } as never);
    await handle({} as never, { type: "prewarm_conversation", convId: id, draft: true, reqId: "standby" });
    expect(prewarm).toHaveBeenCalledWith(id);
    expect(getSummary(id)).toBeNull();
    expect(sent).toEqual([{ type: "ack", convId: id, reqId: "standby" }]);
  });

  test("invalid, missing, deleted, non-OpenAI and active conversations do not prewarm", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const handle = createHandler({ sendTo: (_client: unknown, event: Record<string, unknown>) => sent.push(event) } as never);
    const deleted = `${Date.now()}-trash1`;
    IDS.push(deleted);
    create(deleted, "openai", DEFAULT_MODEL_BY_PROVIDER.openai);
    remove(deleted);
    const other = mkId("standby-other");
    create(other, "deepseek", DEFAULT_MODEL_BY_PROVIDER.deepseek);
    const active = mkId("standby-active");
    create(active, "openai", DEFAULT_MODEL_BY_PROVIDER.openai);
    setActiveJob(active, new AbortController(), Date.now());
    const rejected = [
      { convId: "../unsafe", draft: true },
      { convId: `${Date.now()}-absent`, draft: false },
      { convId: deleted, draft: true },
      { convId: other, draft: true },
      { convId: active, draft: false },
    ];
    for (const [index, command] of rejected.entries()) {
      await handle({} as never, { type: "prewarm_conversation", reqId: `rejected-${index}`, ...command });
    }
    await handle({} as never, { type: "prewarm_conversation", convId: null, draft: true, reqId: "malformed" } as never);
    expect(prewarm).not.toHaveBeenCalled();
    expect(sent).toHaveLength(rejected.length + 1);
    expect(sent.every(event => event.type === "error")).toBe(true);
  });

  test("speculative failures are correlated and never create a conversation", async () => {
    prewarm.mockRejectedValue(new Error("test transport failure"));
    const id = `${Date.now()}-warm02`;
    IDS.push(id);
    const sent: Array<Record<string, unknown>> = [];
    const handle = createHandler({ sendTo: (_client: unknown, event: Record<string, unknown>) => sent.push(event) } as never);
    await handle({} as never, { type: "prewarm_conversation", convId: id, draft: true, reqId: "failed" });
    await Promise.resolve(); // rejection handler follows the acknowledgement chain
    expect(sent).toContainEqual(expect.objectContaining({ type: "error", reqId: "failed", convId: id }));
    expect(getSummary(id)).toBeNull();
  });
});

describe("conversation default IPC", () => {
  beforeEach(clearConversationDefaults);
  afterEach(() => { clearConversationDefaults(); cleanupIds(); });

  function fixture() {
    const sent: Array<Record<string, unknown>> = [];
    const broadcasts: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock((event: Record<string, unknown>) => { broadcasts.push(event); }),
      sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    return { sent, broadcasts, handle: createHandler(server as never) };
  }

  test("mutations persist on the daemon, broadcast snapshots and affect new conversations", async () => {
    const { sent, broadcasts, handle } = fixture();
    const defaults = { provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false } as const;
    await handle({} as never, { type: "set_conversation_defaults", reqId: "set-default", defaults });
    expect(configuredConversationDefaults()).toEqual(defaults);
    expect(broadcasts).toContainEqual({ type: "conversation_defaults", defaults, configured: true });
    expect(sent).toContainEqual({
      type: "conversation_defaults", reqId: "set-default", defaults, configured: true,
      message: "Default model saved",
    });
    sent.length = 0;
    await handle({} as never, { type: "new_conversation", reqId: "use-default" });
    const created = sent.find(event => event.type === "conversation_created")!;
    expect(created).toMatchObject(defaults);
    IDS.push(created.convId as string);
    sent.length = 0;
    await handle({} as never, { type: "ping" });
    expect(sent.find(event => event.type === "tools_available")?.conversationDefaults)
      .toEqual({ configured: true, defaults });
    await handle({} as never, { type: "reset_conversation_defaults", reqId: "reset-default" });
    expect(configuredConversationDefaults()).toBeNull();
    expect(broadcasts).toContainEqual({
      type: "conversation_defaults", defaults: productConversationDefaults(), configured: false,
    });
    expect(sent.at(-1)).toMatchObject({ type: "conversation_defaults", reqId: "reset-default", configured: false });
    // Updating defaults never mutates an existing conversation.
    expect(get(created.convId as string)).toMatchObject(defaults);
  });

  test("malformed or unsupported mutations return errors without broadcasts or writes", async () => {
    const { sent, broadcasts, handle } = fixture();
    for (const defaults of [null, {}, { provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: true }]) {
      await handle({} as never, { type: "set_conversation_defaults", reqId: "invalid-default", defaults } as never);
      expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "invalid-default" });
    }
    expect(broadcasts).toEqual([]);
    expect(configuredConversationDefaults()).toBeNull();
  });
});

describe("user macro IPC", () => {
  afterEach(() => rmSync(userMacrosPath(), { force: true }));

  function fixture() {
    const sent: Array<Record<string, unknown>> = [];
    const broadcasts: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock((event: Record<string, unknown>) => { broadcasts.push(event); }),
      sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    return { sent, broadcasts, handle: createHandler(server as never) };
  }

  test("saves and deletes persist, broadcast the list to every client and confirm to the requester", async () => {
    const { sent, broadcasts, handle } = fixture();
    const macro = { name: "/standup", expansion: "Summarize today's work.", description: "Daily standup" };
    await handle({} as never, { type: "save_user_macro", reqId: "add", macro, create: true });
    expect(broadcasts).toEqual([{ type: "user_macros", macros: [macro] }]);
    expect(sent.at(-1)).toEqual({ type: "user_macros", reqId: "add", macros: [macro], change: { action: "created", macro } });

    const edited = { ...macro, expansion: "Summarize this week's work." };
    await handle({} as never, { type: "save_user_macro", reqId: "edit", macro: edited });
    expect(sent.at(-1)).toMatchObject({ reqId: "edit", change: { action: "updated", macro: edited } });

    sent.length = 0;
    await handle({} as never, { type: "ping" });
    expect(sent.find(event => event.type === "user_macros")).toEqual({ type: "user_macros", macros: [edited] });
    const bootstrap = sent.map(event => event.type);
    expect(bootstrap.indexOf("user_macros")).toBeLessThan(bootstrap.indexOf("conversations_list"));
    expect(bootstrap.indexOf("user_macros")).toBeLessThan(bootstrap.indexOf("queue_updated"));

    await handle({} as never, { type: "delete_user_macro", reqId: "rm", name: "/standup" });
    expect(broadcasts.at(-1)).toEqual({ type: "user_macros", macros: [] });
    expect(sent.at(-1)).toEqual({ type: "user_macros", reqId: "rm", macros: [], change: { action: "deleted", macro: edited } });
    expect(await listUserMacros()).toEqual([]);
  });

  test("rejected changes answer the requester only", async () => {
    const { sent, broadcasts, handle } = fixture();
    await handle({} as never, { type: "save_user_macro", reqId: "bad", macro: { name: "no-slash", expansion: "x" } });
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "bad", message: expect.stringContaining("start with") });
    await handle({} as never, { type: "save_user_macro", reqId: "a", macro: { name: "/a", expansion: "x" }, create: true });
    await handle({} as never, { type: "save_user_macro", reqId: "dup", macro: { name: "/a", expansion: "y" }, create: true });
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "dup", message: expect.stringContaining("already exists") });
    await handle({} as never, { type: "delete_user_macro", reqId: "missing", name: "/nope" });
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "missing", message: "No macro named /nope." });
    expect(broadcasts).toHaveLength(1);
    expect(await listUserMacros()).toEqual([{ name: "/a", expansion: "x" }]);
  });
});

describe("remote file link resolution", () => {
  afterEach(cleanupIds);

  test("returns correlated remote file metadata without file contents", async () => {
    const id = mkId("resolve-file-link");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const path = join(ensureConversationWorkspace(id), "report one.md");
    writeFileSync(path, "remote data");
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };

    await createHandler(server as never)({} as never, {
      type: "resolve_file_link",
      reqId: "resolve-1",
      convId: id,
      target: "report%20one.md",
    });

    expect(sent).toEqual([{
      type: "file_link_resolved",
      reqId: "resolve-1",
      convId: id,
      path: realpathSync(path),
      kind: "file",
      size: 11,
    }]);
  });

  test("validates the conversation before resolving and correlates resolution errors", async () => {
    const id = mkId("resolve-file-link-errors");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "resolve_file_link",
      reqId: "missing-conversation",
      convId: "does-not-exist",
      target: "report.md",
    });
    await handle({} as never, {
      type: "resolve_file_link",
      reqId: "unsafe-target",
      convId: id,
      target: "file://remote/tmp/report.md",
    });

    expect(sent[0]).toEqual({
      type: "error",
      reqId: "missing-conversation",
      convId: "does-not-exist",
      message: "Conversation does-not-exist not found",
    });
    expect(sent[1]).toEqual({
      type: "error",
      reqId: "unsafe-target",
      convId: id,
      message: "Invalid or unsupported local file link",
    });
  });

  test("rejects malformed raw commands without throwing", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "resolve_file_link",
      reqId: "malformed-link",
      convId: 42,
      target: null,
    } as never);
    await handle({} as never, {
      type: "resolve_file_link",
      reqId: 42,
      convId: "conversation",
      target: "notes.md",
    } as never);

    expect(sent).toEqual([
      {
        type: "error",
        reqId: "malformed-link",
        convId: undefined,
        message: "Invalid resolve_file_link command",
      },
      {
        type: "error",
        reqId: undefined,
        convId: "conversation",
        message: "Invalid resolve_file_link command",
      },
    ]);
  });
});

describe("handler shutdown preparation", () => {
  afterEach(cleanupIds);

  test("records the service wrapper's shutdown mode before acknowledging it", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "prepare_shutdown", reqId: "prepare-stop", mode: "stop" });

    expect(getDaemonShutdownMode()).toBe("stop");
    expect(sent).toContainEqual({ type: "ack", reqId: "prepare-stop" });
  });

  test("interrupts running turns for replay in-process and reports them once settled", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const id = mkId("prepare-restart");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const ac = new AbortController();
    setActiveJob(id, ac, Date.now());
    ac.signal.addEventListener("abort", () => setTimeout(() => clearActiveJob(id), 20));

    try {
      await handle({} as never, { type: "prepare_shutdown", reqId: "prepare-restart", mode: "restart", interruptForReplay: true, timeoutMs: 5_000 });

      expect(getDaemonShutdownMode()).toBe("restart");
      expect(ac.signal.reason).toBe("daemon-restart");
      expect(readInterruptedStreamIds()).toEqual([id]);
      expect(hasActiveGoalRestartMarker()).toBe(true);
      expect(sent).toContainEqual({ type: "shutdown_prepared", reqId: "prepare-restart", convIds: [id], stillStreaming: [] });
    } finally {
      clearInterruptedStreamIds();
      clearActiveGoalRestartMarker();
    }
  });

  test("completes a prepared restart itself when the service never restarts it", async () => {
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const requestRestart = mock(() => {});
    const handle = createHandler(server as never, { requestRestart, preparedRestartTimeoutMs: 50 });
    jest.useFakeTimers({ now: Date.now() });
    try {
      // E.g. `exocortexd restart` run from a turn: preparing aborts that turn,
      // its cgroup kills the script, and systemctl restart never runs.
      await handle({} as never, { type: "prepare_shutdown", reqId: "orphaned", mode: "restart", interruptForReplay: true, timeoutMs: 0 });
      jest.advanceTimersByTime(49);
      expect(requestRestart).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(requestRestart).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(70);
      expect(requestRestart).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      clearInterruptedStreamIds();
      clearActiveGoalRestartMarker();
    }
  });

  test("leaves replay preparation to the caller once a stop is already underway", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "prepare_shutdown", reqId: "stop", mode: "stop" });
    await handle({} as never, { type: "prepare_shutdown", reqId: "late-restart", mode: "restart", interruptForReplay: true });

    expect(getDaemonShutdownMode()).toBe("stop");
    expect(hasActiveGoalRestartMarker()).toBe(false);
    expect(sent).toContainEqual({ type: "ack", reqId: "late-restart" });
  });

  test("acknowledges an instance-local restart before invoking its owner", async () => {
    const order: string[] = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => {
        order.push(`send:${event.type}:${event.reqId}`);
      }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const restarted = Promise.withResolvers<void>();
    const handle = createHandler(server as never, {
      requestRestart: () => { order.push("restart"); restarted.resolve(); },
    });

    await handle({} as never, { type: "restart_daemon", reqId: "restart-local" });
    await restarted.promise;

    expect(getDaemonShutdownMode()).toBe("restart");
    expect(order).toEqual(["send:ack:restart-local", "restart"]);
  });
});

describe("handler set_conversation_unread", () => {
  afterEach(cleanupIds);

  test("marks a conversation unread or read and tells every client, once per change", async () => {
    const id = mkId("unread");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const broadcasts: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock((event: Record<string, unknown>) => { broadcasts.push(event); }),
      broadcastSidebarStatePatched: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => true),
    };
    const handle = createHandler(server as never);
    const updates = () => broadcasts.filter(event => event.type === "conversation_updated" && event.summary.id === id);

    await handle({} as never, { type: "set_conversation_unread", convId: id, unread: true });
    expect(isUnread(id)).toBe(true);
    expect(updates().map(event => event.summary.unread)).toEqual([true]);

    await handle({} as never, { type: "set_conversation_unread", convId: id, unread: true });
    expect(updates()).toHaveLength(1);

    await handle({} as never, { type: "set_conversation_unread", convId: id, unread: false });
    expect(isUnread(id)).toBe(false);
    expect(updates().map(event => event.summary.unread)).toEqual([true, false]);

    // Muting hides unread, so a muted conversation stays read.
    mute(id, true);
    await handle({} as never, { type: "set_conversation_unread", convId: id, unread: true });
    expect(isUnread(id)).toBe(false);
    expect(updates()).toHaveLength(2);
  });
});

describe("handler sidebar patches", () => {
  afterEach(cleanupIds);

  test("undo and redo confirm their own sidebar changes only to the caller, after the patch", async () => {
    const id = mkId("undo-reply");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const target = {} as ConnectedClient;
    const events: unknown[] = [];
    const handle = createHandler({
      sendTo(to: ConnectedClient, event: unknown) { expect(to).toBe(target); events.push(event); },
      broadcast(event: unknown) { events.push(event); },
      broadcastSidebarStatePatched() { events.push("patch"); },
    } as never);
    try {
      await handle(target, { type: "pin_conversation", convId: id, pinned: true });
      // The client's first observed patch could equally be another person's pin.
      expect(getSummary(id)?.pinned).toBe(true);
      for (const type of ["undo_delete", "redo_delete"] as const) {
        events.length = 0;
        await handle(target, { type, reqId: type });
        expect(getSummary(id)?.pinned).toBe(type === "redo_delete");
        expect(events).toEqual(["patch", { type: "ack", reqId: type }]);
      }
      events.length = 0;
      await handle(target, { type: "redo_delete", reqId: "empty" });
      expect(events).toEqual([{ type: "error", reqId: "empty", message: "Nothing to redo" }]);
      expect(remove(id)).toBe(true);
      events.length = 0;
      await handle(target, { type: "undo_delete", reqId: "restore" });
      expect(events).toEqual([expect.objectContaining({ type: "conversation_restored", reqId: "restore" }),
        "patch", { type: "ack", reqId: "restore" }]);
    } finally { await handle.stop(); }
  });

  test("sends a one-row authoritative patch to capable clients when pinning", async () => {
    const id = mkId("sidebar-patch");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const patches: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      broadcastSidebarStatePatched: mock((event: Record<string, unknown>) => { patches.push(event); }),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "pin_conversation", convId: id, pinned: true });

    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      type: "sidebar_state_patched",
      conversations: [expect.objectContaining({ id, pinned: true })],
    });
    expect(patches[0].conversations).toHaveLength(1);
    expect(server.broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_moved" }));
  });

  test("patches selected sidebar rows and defers the full list until a legacy client needs it", async () => {
    const store = await import("./conversations");
    const { sidebarStateChanges } = await import("./sidebar-changes");
    const folder = ensureTopLevelFolder("subagents", { mutedOnCreate: true })!;
    const first = mkId("first"), second = mkId("second"), hidden = mkId("hidden");
    const patch = mock((_event: unknown, _legacy: () => unknown) => {});
    const handle = createHandler({
      sendTo: mock(() => {}), broadcast: mock(() => {}), broadcastSidebarStatePatched: patch,
      sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    } as never);
    await registerAppConversation({
      convId: hidden, app: "pin-test", lifetime: "ephemeral", createdAt: Date.now(), lastActivityAt: Date.now(),
      system: { text: "", base: "none" }, builtin: [], appTools: [],
    });
    try {
      for (const id of [first, second, hidden, mkId("unrelated")]) {
        create(id, "openai", "gpt-5.4", id, undefined, false, id === second ? folder.id : null);
      }
      expect(store.pin(hidden, true)).toBe(false);
      store.markUnread(first, 3);
      expect(isUnread(first)).toBe(true);
      store.setFolderInstructions(folder.id, "context inherited by new folders");
      const child = store.createFolder("before", folder.id)!;
      const member = mkId("member");
      create(member, "openai", "gpt-5.4", member, undefined, false, child.id);
      const commands: import("./protocol").Command[] = [
        { type: "pin_conversation", convId: first, pinned: true },
        { type: "pin_folder", folderId: folder.id, pinned: true },
        { type: "pin_sidebar_items", pins: [
          ...[second, hidden, second, "missing"].map(id => ({ item: { type: "conversation" as const, id }, pinned: true })),
          { item: { type: "folder", id: folder.id }, pinned: false },
          { item: { type: "conversation", id: first }, pinned: false },
        ] },
        { type: "move_sidebar_items", parentId: folder.id, preservePinned: true,
          items: [first, "missing", second, first].map(id => ({ type: "conversation" as const, id })) },
        { type: "move_sidebar_items", parentId: null, placement: "bottom",
          items: [{ type: "conversation", id: first }] },
        { type: "create_folder", name: "empty", parentId: folder.id },
        { type: "create_folder", name: "grouped", parentId: folder.id,
          items: [second, "missing", second].map(id => ({ type: "conversation" as const, id })) },
        { type: "move_sidebar_items", parentId: null, items: [{ type: "folder", id: child.id }] },
        { type: "mute_folder", folderId: child.id, muted: true },
        { type: "mute_folder", folderId: child.id, muted: false },
        { type: "move_sidebar_items", parentId: folder.id, items: [{ type: "folder", id: child.id }] },
        { type: "rename_folder", folderId: child.id, name: "renamed" },
        { type: "rename_folder", folderId: child.id, name: " renamed " },
      ];
      for (const cmd of commands) {
        const before = store.listSidebarState();
        const list = spyOn(store, "listSidebarState");
        patch.mockClear();
        try {
          await handle({} as never, cmd);
          expect(list).not.toHaveBeenCalled();
        } finally { list.mockRestore(); }
        const after = store.listSidebarState();
        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch.mock.calls[0]![0]).toEqual(sidebarStateChanges(before, after));
        expect(patch.mock.calls[0]![1]()).toEqual({ type: "conversation_moved", ...after });
      }
      expect(store.getSummary(hidden)?.pinned).toBe(false);
      expect(isUnread(first)).toBe(false);
      const grouped = store.listFolders().find(row => row.id === store.getSummary(second)?.folderId);
      expect(grouped?.parentId).toBe(folder.id);
      expect(grouped?.effectiveInstructions).toContain("context inherited by new folders");
      await handle({} as never, { type: "undo_delete" });
      expect(store.listFolders().find(row => row.id === child.id)?.name).toBe("before");
      await handle({} as never, { type: "redo_delete" });
      expect(store.listFolders().find(row => row.id === child.id)?.name).toBe("renamed");
      expect(store.getSummary(member)?.notificationsMuted).toBe(true);

      // Moving a folder changes the mute status of unselected descendants.
      const nested = store.createFolder("nested", null, [{ type: "conversation", id: first }])!;
      const moves: import("./protocol").Command[] = [
        { type: "move_sidebar_items", parentId: folder.id, items: [{ type: "folder", id: nested.id }] },
        { type: "undo_delete" }, { type: "redo_delete" },
      ];
      for (const cmd of moves) {
        const before = store.listSidebarState();
        patch.mockClear();
        await handle({} as never, cmd);
        const after = store.listSidebarState();
        expect(patch).toHaveBeenCalledTimes(1);
        expect(patch.mock.calls[0]![0]).toEqual(sidebarStateChanges(before, after));
        expect(!!store.getSummary(first)?.notificationsMuted).toBe(cmd.type !== "undo_delete");
      }
      // The parent has child folders, so a patch must reach grandchildren too.
      const before = store.listSidebarState();
      patch.mockClear();
      await handle({} as never, { type: "mute_folder", folderId: folder.id, muted: false });
      expect(patch.mock.calls[0]![0]).toEqual(sidebarStateChanges(before, store.listSidebarState()));
      expect(store.getSummary(member)?.notificationsMuted).toBeUndefined();
    } finally {
      await handle.stop();
      purge(hidden);
      removeAppConversationRecord(hidden);
    }
  });

  test("sidebar moves reject ephemeral app rows before writing undo or changing other rows", async () => {
    const store = await import("./conversations");
    const { popUndoEntry, pushUndoEntry } = await import("./persistence");
    const id = mkId("ephemeral-move"), visible = mkId("visible-move");
    const sent = mock((_client: unknown, _event: unknown) => {});
    const handle = createHandler({ sendTo: sent, broadcast() {}, broadcastSidebarStatePatched() {} } as never);
    await registerAppConversation({
      convId: id, app: "move-test", lifetime: "ephemeral", createdAt: Date.now(), lastActivityAt: Date.now(),
      system: { text: "", base: "none" }, builtin: [], appTools: [],
    });
    try {
      for (const row of [id, visible]) create(row, "openai", "gpt-5.4", row);
      const folder = ensureTopLevelFolder("subagents")!;
      const hidden = { type: "conversation" as const, id };
      const item = { type: "conversation" as const, id: visible };
      await handle({} as never, {
        type: "move_sidebar_items", reqId: "hidden", parentId: folder.id, items: [hidden],
      });
      expect(sent).toHaveBeenCalledWith({}, expect.objectContaining({ type: "conversations_list", reqId: "hidden" }));
      expect(store.moveSidebarItems([item, hidden], folder.id)).toBe(true);
      expect(store.getSummary(visible)?.folderId).toBe(folder.id);
      expect(popUndoEntry()).toMatchObject({ type: "sidebar_items", items: [{ item }] });
      store.createFolder("other", folder.id, [hidden]);
      expect(popUndoEntry()).toMatchObject({ type: "folder_created", movedItems: [] });
      // Previously a failed move left the memory-only ID in the undo stack.
      pushUndoEntry({ type: "sidebar_items", items: [hidden, item].map(item => ({
        item, parentId: null, pinned: true, sortOrder: 1,
      })) });
      expect(await store.undoDeleteAsync()).toMatchObject({ type: "sidebar_state" });
      expect(store.getSummary(visible)?.pinned).toBe(true);
      expect(store.getSummary(id)?.pinned).toBe(false);
      expect(store.getSummary(id)?.folderId ?? null).toBeNull();
    } finally {
      await handle.stop();
      purge(id);
      removeAppConversationRecord(id);
    }
  });

  test("temporary app conversations keep their persisted moves and undo", async () => {
    const store = await import("./conversations");
    const { load } = await import("./persistence");
    const id = mkId("temporary-move");
    await registerAppConversation({
      convId: id, app: "move-test", lifetime: "temporary", createdAt: Date.now(), lastActivityAt: Date.now(),
      system: { text: "", base: "none" }, builtin: [], appTools: [],
    });
    try {
      create(id, "openai", "gpt-5.4", id);
      const folder = ensureTopLevelFolder("subagents")!;
      expect(store.moveSidebarItems([{ type: "conversation", id }], folder.id)).toBe(true);
      expect(load(id)?.folderId).toBe(folder.id);
      expect(await store.undoDeleteAsync()).toMatchObject({ type: "sidebar_state" });
      expect(load(id)?.folderId ?? null).toBeNull();
    } finally {
      purge(id);
      removeAppConversationRecord(id);
    }
  });

  test("rehydrates the requesting client when a sidebar move cannot be applied", async () => {
    const sent: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      broadcastSidebarStatePatched: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    for (const type of ["folder", "conversation"] as const) {
      const reqId = `stale-move-${type}`;
      await handle({} as never, {
        type: "move_sidebar_items",
        reqId,
        items: [{ type, id: `missing-${type}` }],
        parentId: null,
      });
      expect(sent).toContainEqual(expect.objectContaining({
        type: "conversations_list",
        reqId,
        conversations: expect.any(Array),
        folders: expect.any(Array),
      }));
    }
    expect(server.broadcastSidebarStatePatched).not.toHaveBeenCalled();
  });

  test("rehydrates the requesting client when a single-item reorder cannot be applied", async () => {
    const sent: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      broadcastSidebarItemsReordered: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "move_sidebar_item",
      reqId: "stale-reorder",
      item: { type: "folder", id: "missing-folder" },
      direction: "up",
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "conversations_list",
      reqId: "stale-reorder",
      conversations: expect.any(Array),
      folders: expect.any(Array),
    }));
    expect(server.broadcastSidebarItemsReordered).not.toHaveBeenCalled();
  });
});

describe("handler conversation tool policy", () => {
  afterEach(cleanupIds);

  test("rejects retired tool-selection commands without mutating or broadcasting", async () => {
    const id = mkId("tool-policy");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, any>> = [];
    const broadcasted: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock((event: Record<string, unknown>) => { broadcasted.push(event); }), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "get_tool_policy", reqId: "show", convId: id });
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "show", message: "Tool selection is retired." });

    await handle({} as never, {
      type: "set_tool_policy",
      reqId: "disable-bash",
      convId: id,
      mutation: { action: "disable", tools: [{ kind: "internal", name: "bash" }] },
    });
    expect(get(id)?.toolPolicy).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "disable-bash" });
    expect(broadcasted).toEqual([]);

    await handle({} as never, {
      type: "set_tool_policy",
      reqId: "reset",
      convId: id,
      mutation: { action: "reset" },
    });
    expect(get(id)?.toolPolicy).toBeFalsy();
    expect(sent.at(-1)).toMatchObject({ type: "error", reqId: "reset" });
    expect(broadcasted).toEqual([]);
  });

  test("never mutates old stored policies through retired IPC", async () => {
    const id = mkId("tool-policy-exocortex-after-delegation");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const conversation = get(id)!;
    conversation.subagentMaxDepth = 0;
    conversation.toolPolicy = { internal: ["read"], external: [] };
    const sent: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "set_tool_policy",
      reqId: "enable-exocortex",
      convId: id,
      mutation: { action: "enable", tools: [{ kind: "internal", name: "exo" }] },
    });

    expect(get(id)?.toolPolicy).toEqual({ internal: ["read"], external: [] });
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      reqId: "enable-exocortex",
      message: "Tool selection is retired.",
    });
  });

  test("rejects retired draft selections and their use during creation", async () => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
    IDS.push(id);
    const sent: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "set_draft_tool_policy",
      reqId: "draft-disable-read",
      draftId: id,
      mutation: { action: "disable", tools: [{ kind: "internal", name: "read" }] },
    });
    expect(get(id)).toBeUndefined();
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      message: "Tool selection is retired.",
    });

    await handle({} as never, {
      type: "new_conversation",
      reqId: "create-from-draft",
      convId: id,
      draftToolPolicyId: id,
    });
    expect(get(id)).toBeUndefined();
    expect(sent.at(-1)).toMatchObject({ type: "error", convId: id, message: "Tool selection is retired." });
  });
});

describe("direct task-management IPC", () => {
  afterEach(() => { resetConversationActivityForTest(); cleanupIds(); });
  test("lists exact managed records and stops only a matching background task", async () => {
    const convId = mkId("managed-task");
    create(convId, "openai", "gpt-6.1-sol");
    const stop = mock(() => true);
    const events: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { events.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    setBackgroundTaskActive(convId, "exec:exact:nonce", true, {
      title: "test", startedAt: 1, toolName: "exec_command", pid: 1234, backgroundedAt: 1,
      outputPath: "/tmp/task-output", cwd: "/tmp", stop,
    });
    await handle({} as never, { type: "list_tasks", reqId: "task-list", convId });
    expect(events.at(-1)).toMatchObject({ type: "tasks_list", reqId: "task-list", tasks: [{
      id: "exec:exact:nonce", ownerConversationId: convId, status: "running", pid: 1234, outputPath: "/tmp/task-output",
    }] });
    expect(events.at(-1)!.tasks[0]).not.toHaveProperty("stop");
    for (const [owner, taskId] of [["missing", "exec:exact:nonce"], [convId, "1234"]]) {
      await handle({} as never, { type: "stop_task", reqId: "bad-stop", convId: owner, taskId });
      expect(events.at(-1)).toMatchObject({ type: "error", reqId: "bad-stop" });
    }
    expect(stop).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      await handle({} as never, { type: "stop_task", reqId: "exact-stop", convId, taskId: "exec:exact:nonce" });
      expect(events.at(-1)).toMatchObject({ type: "task_stopped", taskId: "exec:exact:nonce", status: "stopping" });
    }
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(true);
    await handle({} as never, { type: "list_tasks", reqId: "missing-owner", convId: "missing" });
    expect(events.at(-1)).toMatchObject({ type: "error", reqId: "missing-owner" });
  });
});

describe("handler daemon-owned queue", () => {
  beforeEach(useQueueClock);
  afterEach(restoreQueueClock);
  afterEach(cleanupIds);

  test("only an explicit OpenAI steer interrupts generation, including on edit", async () => {
    const id = mkId("queue-steer");
    create(id, "openai", "gpt-6.3-astra");
    setActiveJob(id, new AbortController(), Date.now());
    const steer = mock(() => {});
    setActiveSteerHandler(id, steer);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    try {
      await handle({} as never, { type: "queue_message", queueId: "steer-later", convId: id, text: "after this", timing: "message-end" });
      await handle({} as never, { type: "update_queued_message", queueId: "steer-later", text: "at tool", timing: "next-turn" });
      await handle({} as never, { type: "queue_message", queueId: "at-tool", convId: id, text: "at tool", timing: "next-turn" });
      expect(steer).not.toHaveBeenCalled();
      await handle({} as never, { type: "queue_message", queueId: "steer-now", convId: id, text: "change course", timing: "steer" });
      expect(steer).toHaveBeenCalledTimes(1);
      await handle({} as never, { type: "update_queued_message", queueId: "steer-later", text: "after this", timing: "steer" });
      expect(steer).toHaveBeenCalledTimes(2);
    } finally {
      clearActiveSteerHandler(id, steer);
      removeQueuedMessageById("at-tool");
      removeQueuedMessageById("steer-later");
      removeQueuedMessageById("steer-now");
    }
  });

  test("a steer sent to another provider becomes next-turn without interrupting", async () => {
    const id = mkId("queue-steer-provider");
    create(id, "anthropic", "claude-opus-5-5");
    setActiveJob(id, new AbortController(), Date.now());
    const steer = mock(() => {});
    setActiveSteerHandler(id, steer);
    const handle = createHandler({ sendTo() {}, broadcast() {}, sendToSubscribers() {} } as never);
    try {
      await handle({} as never, { type: "queue_message", queueId: "wrong-provider", convId: id, text: "change", timing: "steer" });
      expect(getQueuedMessageById("wrong-provider")?.timing).toBe("next-turn");
      await handle({} as never, { type: "update_queued_message", queueId: "wrong-provider", text: "updated", timing: "steer" });
      expect(getQueuedMessageById("wrong-provider")?.timing).toBe("next-turn");
      expect(steer).not.toHaveBeenCalled();
    } finally {
      clearActiveSteerHandler(id, steer);
      clearActiveJob(id);
      removeQueuedMessageById("wrong-provider");
    }
  });

  test("message-end input stays queued for the turn's end while it sleeps in chrono; next-turn input steers it", async () => {
    const id = mkId("queue-chrono");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(id, new AbortController(), Date.now());
    const steer = mock(() => {});
    setActiveSteerHandler(id, steer);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const bash = { toolName: "bash", background: () => true };
    const sleep = { toolName: "chrono", background: () => true };
    try {
      setActiveToolBackgrounder(id, bash);
      await handle({} as never, { type: "queue_message", queueId: "during-bash", convId: id, text: "after this", timing: "message-end" });
      expect(steer).not.toHaveBeenCalled();
      expect(getQueuedMessageById("during-bash")?.timing).toBe("message-end");

      setActiveToolBackgrounder(id, sleep);
      await handle({} as never, { type: "queue_message", queueId: "during-sleep", convId: id, text: "after the turn", timing: "message-end" });
      expect(getQueuedMessageById("during-sleep")?.timing).toBe("message-end");
      await handle({} as never, { type: "queue_message", queueId: "steer-sleep", convId: id, text: "wake up", timing: "next-turn" });
      expect(steer).toHaveBeenCalled();
      expect(getQueuedMessageById("steer-sleep")?.timing).toBe("next-turn");
    } finally {
      clearActiveToolBackgrounder(id);
      clearActiveSteerHandler(id, steer);
      removeQueuedMessageById("during-bash");
      removeQueuedMessageById("during-sleep");
      removeQueuedMessageById("steer-sleep");
    }
  });

  test("starts an ordinary queued message even when the conversation was already idle", async () => {
    const id = mkId("queue-idle");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;

    await handle({} as never, { type: "queue_message", queueId: "idle-dispatch", convId: id, text: "run me", timing: "message-end" });
    await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);

    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
    const lastCall = orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[];
    expect(lastCall[4]).toBe("run me");
    expect(lastCall[8]).toEqual(expect.objectContaining({ queueEntryId: "idle-dispatch" }));
    removeQueuedMessageById("idle-dispatch");
  });

  test("a suspended turn waits for an earlier message being retimed to wake it", async () => {
    const id = mkId("retiming-suspended");
    create(id, "openai", "gpt-6.3-astra");
    const handle = createHandler({ sendTo() {}, broadcast() {}, sendToSubscribers() {} } as never);
    const queue = await import("./message-queue");
    const gate = Promise.withResolvers<void>();
    const saving = spyOn(await import("./persistence"), "saveQueuedMessages");
    const prompts = () => orchestrateSendMessage.mock.calls.filter(call => call[3] === id).map(call => call[4]);
    try {
      expect(deferChronoSleep({
        conversationId: id, toolCallId: "retiming", startedAt: Date.now(), durationMs: 3_600_000,
      }).error).toBeUndefined();
      const first = await pushQueuedMessage(id, "first", "message-end");
      await pushQueuedMessage(id, "second", "next-turn");
      saving.mockImplementationOnce(() => gate.promise);
      expect(queue.updateQueuedMessage(first.id, "edited", "next-turn")).toBe(true);
      await queuePumps();
      expect(prompts()).toEqual([]);
      gate.resolve();
      await queue.queuedMessageEdit(first.id);
      await queueSettles(() => prompts().length === 2);
      expect(prompts()).toEqual(["edited", "second"]);
    } finally {
      gate.resolve();
      saving.mockRestore();
      chronoInternalsForTest.reset();
      queue.clearQueuedMessages(id);
      await handle.stop();
    }
  });

  test.each(["sleep", "wait"] as const)("a person's message-end input waits out a suspended chrono %s; automated input behind it wakes it", async (operation) => {
    const id = mkId(`queue-suspended-${operation}`);
    create(id, "openai", "gpt-6.3-astra");
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const sentTo = () => orchestrateSendMessage.mock.calls
      .map(call => call as unknown as unknown[])
      .filter(call => call[3] === id)
      .map(call => call[4]);
    try {
      expect(deferChronoSleep({
        conversationId: id, toolCallId: `suspended-${operation}`, startedAt: Date.now(), durationMs: 3_600_000,
        ...(operation === "wait" ? { wait: { taskId: "bash:build", maxWait: "1h" } } : {}),
      }).error).toBeUndefined();
      await handle({} as never, { type: "queue_message", queueId: "held-human", convId: id, text: "after the turn", timing: "message-end" });
      await handle({} as never, { type: "queue_message", queueId: "relayed", convId: id, text: "from a shell", timing: "next-turn", delegation: true });
      await queueSettles(() => sentTo().length > 0);

      expect(sentTo()).toEqual(["from a shell"]);
      expect(getQueuedMessageById("held-human")?.timing).toBe("message-end");

      // Once the sleep has ended (here: stopped), the turn is over and it goes.
      chronoInternalsForTest.reset();
      await queueSettles(() => sentTo().length > 1);
      expect(sentTo()).toEqual(["from a shell", "after the turn"]);
    } finally {
      chronoInternalsForTest.reset();
      removeQueuedMessageById("held-human");
      removeQueuedMessageById("relayed");
    }
  });

  test("global /queue polls active turns and handoffs without scanning unrelated chat IDs", async () => {
    const { beginStreamHandoff, clearStreamHandoff } = await import("./streaming");
    const target = mkId("queue-active"), busy = mkId("queue-handoff"), missing = mkId("queue-missing");
    create(target, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    create(busy, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const handle = createHandler({ sendTo() {}, broadcast() {}, sendToSubscribers() {} } as never);
    const list = spyOn(await import("./conversations"), "listRunningConversationIds");
    try {
      setActiveJob(missing, new AbortController(), Date.now());
      beginStreamHandoff(busy);
      const queued = await pushGlobalIdleQueuedMessage(target, "when idle");
      await queuePumps();
      expect(getQueuedMessageById(queued.id)).toBeDefined();
      clearStreamHandoff(busy);
      await queueSettles(() => !getQueuedMessageById(queued.id));
      expect(list).not.toHaveBeenCalled();
    } finally {
      list.mockRestore();
      clearStreamHandoff(busy);
      clearActiveJob(missing);
      await handle.stop();
    }
  });

  test("global /queue ignores queued input in a hidden app conversation", async () => {
    const target = mkId("queue-visible");
    const hidden = mkId("queue-hidden");
    create(target, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    await registerAppConversation({
      convId: hidden, app: "queue-test", lifetime: "ephemeral", createdAt: Date.now(), lastActivityAt: Date.now(),
      system: { text: "", base: "none" }, builtin: [], appTools: [],
    });
    try {
      create(hidden, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
      setActiveJob(hidden, new AbortController(), Date.now());
      createHandler({ sendTo() {}, broadcast() {}, sendToSubscribers() {} } as never);
      await pushQueuedMessage(hidden, "after app turn", "message-end");
      const visible = await pushGlobalIdleQueuedMessage(target, "when idle");
      await queueSettles(() => !getQueuedMessageById(visible.id));
      expect(orchestrateSendMessage.mock.calls.some(call => call[3] === target)).toBe(true);
      expect(getQueuedMessages(hidden)).toHaveLength(1);
    } finally {
      clearActiveJob(hidden);
      purge(hidden);
      removeAppConversationRecord(hidden);
    }
  });

  test("waits in the daemon for a targeted conversation to become idle", async () => {
    const targetId = mkId("queue-target");
    const dependencyId = mkId("queue-dependency");
    create(targetId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    create(dependencyId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(dependencyId, new AbortController(), Date.now());
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;

    await handle({} as never, {
      type: "queue_message",
      queueId: "targeted-idle",
      convId: targetId,
      text: "after dependency",
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
      waitTarget: { type: "conversation", convId: dependencyId, label: "Dependency" },
    });
    await queuePumps();
    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);

    clearActiveJob(dependencyId);
    await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
    expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("after dependency");
    removeQueuedMessageById("targeted-idle");
  });

  test("a targeted /queue does not wait out a Claude Code turn sleeping inside a long chrono call", async () => {
    const targetId = mkId("queue-target-sleep");
    const dependencyId = mkId("queue-dependency-sleep");
    create(targetId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    create(dependencyId, "anthropic", DEFAULT_MODEL_BY_PROVIDER.anthropic);
    setActiveJob(dependencyId, new AbortController(), Date.now());
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    const startedAt = Date.now();
    setChronoTaskActive(dependencyId, "chrono:sleep:toolu_short", true, {
      title: "Sleeping", startedAt, dueAt: startedAt + 5 * 60_000, chronoMode: "sleep",
    });

    try {
      await handle({} as never, {
        type: "queue_message",
        queueId: "targeted-sleeping",
        convId: targetId,
        text: "after dependency sleeps",
        timing: "message-end",
        source: "global-idle",
        target: "conversation",
        waitTarget: { type: "conversation", convId: dependencyId, label: "Dependency" },
      });
      await queuePumps();
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);

      setChronoTaskActive(dependencyId, "chrono:sleep:toolu_short", false);
      setChronoTaskActive(dependencyId, "chrono:sleep:toolu_long", true, {
        title: "Sleeping", startedAt, dueAt: startedAt + 20 * 60_000, chronoMode: "sleep",
      });
      await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
      expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("after dependency sleeps");
    } finally {
      setChronoTaskActive(dependencyId, "chrono:sleep:toolu_long", false);
      clearActiveJob(dependencyId);
      removeQueuedMessageById("targeted-sleeping");
    }
  });

  test("scheduled queue entries retain reply targets and delegation provenance", async () => {
    const id = mkId("queue-attribution");
    const sender = mkId("queue-sender");
    create(id, "openai", "gpt-6.3-astra");
    create(sender, "openai", "gpt-6.3-astra");
    const handle = createHandler({ sendTo() {}, broadcast() {}, sendToSubscribers() {} } as never);
    const base = {
      type: "queue_message", convId: id, timing: "message-end", source: "global-idle",
      waitTarget: { type: "delay", delayMs: 60_000, label: "1m" },
    } as const;
    await handle({} as never, { ...base, queueId: "delayed-reply", text: "yes", replyTo: "m1" });
    await handle({} as never, { ...base, queueId: "delayed-agent", text: "done", delegation: true, sender });
    expect(getQueuedMessageById("delayed-agent")).toBeDefined();
    expect([getQueuedMessageById("delayed-reply")?.replyTo, getQueuedMessageById("delayed-agent")?.automation])
      .toEqual(["m1", { kind: "exo_send", sourceId: sender }]);
  });

  test("a due /queue entry steers a Claude Code turn sleeping inside a long chrono call", async () => {
    const id = mkId("queue-delay-sleeping");
    create(id, "anthropic", DEFAULT_MODEL_BY_PROVIDER.anthropic);
    setActiveJob(id, new AbortController(), Date.now());
    const steer = mock(() => {});
    setActiveSteerHandler(id, steer);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    const startedAt = Date.now();
    setChronoTaskActive(id, "chrono:sleep:toolu_hour", true, {
      title: "Sleeping", startedAt, dueAt: startedAt + 60 * 60_000, chronoMode: "sleep",
    });
    try {
      for (const [queueId, text] of [["delayed-command", "/replay"], ["delayed-text", "check the build"]]) {
        await handle({} as never, {
          type: "queue_message",
          queueId,
          convId: id,
          text,
          ...(queueId === "delayed-command" ? { command: { name: "/replay" } } : { replyTo: "m2" }),
          timing: "message-end",
          source: "global-idle",
          target: "conversation",
          waitTarget: { type: "delay", delayMs: 50, label: "50ms" },
        });
      }
      await queueSettles(() => steer.mock.calls.length > 0 && getQueuedMessageById("delayed-text")?.timing === "next-turn");
      expect(steer).toHaveBeenCalled();
      expect(getQueuedMessageById("delayed-text")).toEqual(expect.objectContaining({
        convId: id, text: "check the build", timing: "next-turn", source: "daemon", replyTo: "m2",
      }));
      expect(getQueuedMessageById("delayed-text")?.waitTarget).toBeUndefined();
      // A command cannot run inside the sleeping turn; it waits for the turn to end.
      expect(getQueuedMessageById("delayed-command")?.source).toBe("global-idle");
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);
    } finally {
      setChronoTaskActive(id, "chrono:sleep:toolu_hour", false);
      clearActiveSteerHandler(id, steer);
      clearActiveJob(id);
      removeQueuedMessageById("delayed-command");
      removeQueuedMessageById("delayed-text");
    }
  });

  test("an automated next-turn message steers a turn sleeping in chrono", async () => {
    const id = mkId("queue-chrono-automated");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(id, new AbortController(), Date.now());
    const steer = mock(() => {});
    setActiveSteerHandler(id, steer);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const push = (queueId: string) => pushQueuedMessage(id, "subagent done", "next-turn", undefined, null, undefined, queueId,
      undefined, { kind: "subagent_completion", sourceId: "child" });
    try {
      setActiveToolBackgrounder(id, { toolName: "bash", background: () => true });
      push("automated-during-bash");
      expect(steer).not.toHaveBeenCalled();

      setActiveToolBackgrounder(id, { toolName: "chrono", background: () => true });
      push("automated-during-sleep");
      expect(steer).toHaveBeenCalled();
    } finally {
      clearActiveToolBackgrounder(id);
      clearActiveSteerHandler(id, steer);
      clearActiveJob(id);
      removeQueuedMessageById("automated-during-bash");
      removeQueuedMessageById("automated-during-sleep");
    }
  });

  test("sends a timed /queue entry when due without blocking the idle FIFO", async () => {
    const delayedId = mkId("queue-delay");
    const idleId = mkId("queue-delay-idle");
    create(delayedId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    create(idleId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    try {
      const queuedAt = Date.now();
      await handle({} as never, {
        type: "queue_message",
        queueId: "delayed-send",
        convId: delayedId,
        text: "delayed turn",
        timing: "message-end",
        source: "global-idle",
        target: "conversation",
        waitTarget: { type: "delay", delayMs: 250, label: "250ms" },
      });
      expect(getQueuedMessageById("delayed-send")?.createdAt).toBeGreaterThanOrEqual(queuedAt);
      await handle({} as never, {
        type: "queue_message",
        queueId: "idle-after-delayed",
        convId: idleId,
        text: "idle turn",
        timing: "message-end",
        source: "global-idle",
        target: "conversation",
      });

      await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
      expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("idle turn");
      expect(getQueuedMessageById("delayed-send")).not.toBeUndefined();

      jest.advanceTimersByTime(queuedAt + 249 - Date.now());
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
      jest.advanceTimersByTime(1);
      await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore + 1);
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 2);
      expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("delayed turn");
      expect(getQueuedMessageById("delayed-send")).toBeUndefined();
    } finally {
      removeQueuedMessageById("delayed-send");
      removeQueuedMessageById("idle-after-delayed");
    }
  });

  test("holds boot-time queue delivery until startup recovery releases it", async () => {
    const id = mkId("queue-boot-hold");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    try {
      // A queue entry preserved across the restart (e.g. withdrawn from a
      // Claude Code process that boot has not adopted yet).
      pushQueuedMessage(id, "queued before restart", "next-turn", undefined, null, undefined, "boot-held");
      await queuePumps();
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);

      handle.startQueueDelivery();
      await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
      expect(orchestrateSendMessage.mock.calls.length).toBeGreaterThan(callsBefore);
      expect((orchestrateSendMessage.mock.calls[callsBefore] as unknown as unknown[])[4]).toBe("queued before restart");
    } finally {
      removeQueuedMessageById("boot-held");
    }
  });

  test("what starts or changes a turn waits for startup recovery in the order it came; reads and sidebar edits do not", async () => {
    const id = mkId("prompt-boot-hold"), other = mkId("prompt-boot-other"), free = mkId("prompt-boot-free");
    for (const convId of [id, other, free]) create(convId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const start = () => createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    const prompts = () => orchestrateSendMessage.mock.calls.slice(callsBefore).map(call => (call as unknown as unknown[])[4]);
    const client = { capabilities: new Set() } as never;
    const send = (handle: ReturnType<typeof start>, convId: string, text: string) => handle(client, { type: "send_message", reqId: text, convId, text, startedAt: Date.now() });
    try {
      const handle = start();
      const held = [
        send(handle, id, "one"), handle(client, { type: "set_effort", reqId: "effort", convId: id, effort: "low" }), send(handle, id, "two"),
        // Behind a prompt of its chat; the same command for a chat nothing waits on is stored at once.
        handle(client, { type: "queue_message", reqId: "queued", convId: id, queueId: "boot-behind", text: "three", timing: "message-end" }),
        handle(client, { type: "abort", reqId: "stop", convId: other }),
      ];
      await handle(client, { type: "queue_message", reqId: "free", convId: free, queueId: "boot-free", text: "free", timing: "message-end", source: "global-idle", waitTarget: { type: "delay", delayMs: 3_600_000, label: "1h" } });
      await handle(client, { type: "list_conversations", reqId: "list" });
      await handle(client, { type: "rename_conversation", reqId: "rename", convId: id, title: "Renamed" });
      await queuePumps();
      expect(getQueuedMessageById("boot-free")).toBeDefined();
      expect(getQueuedMessageById("boot-behind")).toBeUndefined();
      expect(sent.map(event => event.reqId).filter(Boolean)).toEqual(expect.arrayContaining(["free", "list", "rename"]));
      expect(sent.some(event => ["effort", "queued", "stop"].includes(event.reqId as string))).toBe(false);
      expect(prompts()).toEqual([]);

      handle.startQueueDelivery();
      await Promise.all(held);
      expect(prompts().filter(text => text !== "three")).toEqual(["one", "two"]);
      expect(sent.filter(event => ["effort", "queued", "stop"].includes(event.reqId as string)).map(event => event.reqId).sort()).toEqual(["effort", "queued", "stop"]);
      await handle.stop();

      // Stopped before recovery was done: the prompt goes the way of any that comes while stopping, instead of vanishing.
      const stopped = start();
      const late = send(stopped, id, "late");
      await stopped.stop();
      await late;
      expect(prompts().at(-1)).toBe("late");
    } finally {
      removeQueuedMessageById("boot-behind");
      removeQueuedMessageById("boot-free");
    }
  });

  test("holds a due timed /queue entry until its own conversation is idle", async () => {
    const id = mkId("queue-delay-busy");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(id, new AbortController(), Date.now());
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;

    try {
      await handle({} as never, {
        type: "queue_message",
        queueId: "delayed-busy",
        convId: id,
        text: "after delay and turn",
        timing: "message-end",
        source: "global-idle",
        target: "conversation",
        waitTarget: { type: "delay", delayMs: 50, label: "50ms" },
      });
      // Past the 50 ms delay, then several more pumps.
      await queuePumps(6);
      expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);

      clearActiveJob(id);
      await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
      expect(orchestrateSendMessage.mock.calls.length).toBeGreaterThan(callsBefore);
      expect((orchestrateSendMessage.mock.calls[callsBefore] as unknown as unknown[])[4]).toBe("after delay and turn");
    } finally {
      removeQueuedMessageById("delayed-busy");
    }
  });

  test("rejects malformed timed /queue delays", async () => {
    const id = mkId("queue-delay-invalid");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    for (const delayMs of [0, -5, 1.5, Number.NaN]) {
      await handle({} as never, {
        type: "queue_message",
        queueId: "delayed-invalid",
        convId: id,
        text: "never",
        timing: "message-end",
        source: "global-idle",
        target: "conversation",
        waitTarget: { type: "delay", delayMs, label: "bad" },
      });
      expect(sent).toContainEqual(expect.objectContaining({ type: "error", message: "Invalid queue delay" }));
      expect(getQueuedMessageById("delayed-invalid")).toBeUndefined();
      sent.length = 0;
    }
  });

  test("rejects a stream-relative queue entry without a valid timing", async () => {
    const id = mkId("queue-timing-invalid");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    for (const timing of [undefined, "later"]) {
      await handle({} as never, { type: "queue_message", reqId: "q1", queueId: "timing-invalid", convId: id, text: "never", timing } as never);
      expect(sent).toContainEqual(expect.objectContaining({ type: "error", reqId: "q1", message: "Invalid queue timing" }));
      expect(sent).toContainEqual(expect.objectContaining({ type: "queue_updated", settledQueueIds: ["timing-invalid"] }));
      expect(getQueuedMessageById("timing-invalid")).toBeUndefined();
      sent.length = 0;
    }
  });

  test("dispatches a chained queued replay without adding a user-message send", async () => {
    const id = mkId("queue-replay");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const replayCallsBefore = orchestrateReplayConversation.mock.calls.length;
    const sendCallsBefore = orchestrateSendMessage.mock.calls.length;

    await handle({} as never, {
      type: "queue_message",
      queueId: "queued-replay",
      convId: id,
      text: "/replay",
      command: { name: "/replay" },
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });
    await queueSettles(() => orchestrateReplayConversation.mock.calls.length > replayCallsBefore);

    expect(orchestrateReplayConversation.mock.calls.length).toBe(replayCallsBefore + 1);
    expect(orchestrateSendMessage.mock.calls.length).toBe(sendCallsBefore);
    const lastCall = orchestrateReplayConversation.mock.calls.at(-1) as unknown as unknown[];
    expect(lastCall[3]).toBe(id);
    expect(lastCall[6]).toEqual(expect.objectContaining({ queueEntryId: "queued-replay" }));
    removeQueuedMessageById("queued-replay");
  });

  test("dispatches another registered command through the same durable command queue", async () => {
    const id = mkId("queue-compact");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const compactCallsBefore = orchestrateCompactConversation.mock.calls.length;

    await handle({} as never, {
      type: "queue_message",
      queueId: "queued-compact",
      convId: id,
      text: "/compact",
      command: { name: "/compact" },
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });
    await queueSettles(() => orchestrateCompactConversation.mock.calls.length > compactCallsBefore);

    expect(orchestrateCompactConversation.mock.calls.length).toBe(compactCallsBefore + 1);
    const lastCall = orchestrateCompactConversation.mock.calls.at(-1) as unknown as unknown[];
    expect(lastCall[3]).toBe(id);
    expect(lastCall[6]).toEqual({ queueEntryId: "queued-compact" });
    removeQueuedMessageById("queued-compact");
  });

  test("rejects queued commands outside the global-idle command queue", async () => {
    const id = mkId("queue-replay-invalid");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "queue_message",
      reqId: "invalid-replay",
      queueId: "invalid-replay-id",
      convId: id,
      text: "/replay",
      command: { name: "/replay" },
      timing: "message-end",
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "invalid-replay",
      message: expect.stringContaining("Queued /replay"),
    }));
    expect(getQueuedMessageById("invalid-replay-id")).toBeUndefined();
  });

  test("rejects unregistered queued commands before persisting them", async () => {
    const id = mkId("queue-command-unknown");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "queue_message",
      reqId: "unknown-command",
      queueId: "unknown-command-id",
      convId: id,
      text: "/future-command",
      command: { name: "/future-command" },
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "unknown-command",
      message: "Unsupported queued command: /future-command",
    }));
    expect(getQueuedMessageById("unknown-command-id")).toBeUndefined();
  });

  test("preserves a queued command's registered invocation when edited", async () => {
    const id = mkId("queue-command-edit");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(id, new AbortController(), Date.now());
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "queue_message",
      queueId: "editable-command-id",
      convId: id,
      text: "/compact",
      command: { name: "/compact" },
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });
    await handle({} as never, {
      type: "update_queued_message",
      reqId: "invalid-command-edit",
      queueId: "editable-command-id",
      text: "/compact now",
      timing: "message-end",
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "invalid-command-edit",
      message: "Usage: /compact",
    }));
    expect(getQueuedMessageById("editable-command-id")?.text).toBe("/compact");
    await handle({} as never, {
      type: "update_queued_message",
      reqId: "valid-command-edit",
      queueId: "editable-command-id",
      text: "/compact ",
      timing: "message-end",
    });
    expect(sent.at(-1)).toMatchObject({ type: "ack", reqId: "valid-command-edit" });
    expect(getQueuedMessageById("editable-command-id")).toMatchObject({ text: "/compact ", command: { name: "/compact" } });
    removeQueuedMessageById("editable-command-id");
  });

  test("keeps the global-idle FIFO blocked until the accepted head turn finishes", async () => {
    const firstId = mkId("queue-global-first");
    const secondId = mkId("queue-global-second");
    create(firstId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    create(secondId, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;
    let finishFirst!: (outcome: ReturnType<typeof makeAssistantOutcome>) => void;
    orchestrateSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
      finishFirst = resolve;
    }));

    await handle({} as never, {
      type: "queue_message",
      queueId: "global-fifo-first",
      convId: firstId,
      text: "first global turn",
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });
    await handle({} as never, {
      type: "queue_message",
      queueId: "global-fifo-second",
      convId: secondId,
      text: "second global turn",
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
    });
    await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore);
    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);
    expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("first global turn");

    // Real orchestration removes the durable entry immediately after accepting
    // its user message, while the assistant turn is still in flight.
    removeQueuedMessageById("global-fifo-first");
    await queuePumps();
    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 1);

    finishFirst(makeAssistantOutcome());
    await queueSettles(() => orchestrateSendMessage.mock.calls.length > callsBefore + 1);
    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore + 2);
    expect((orchestrateSendMessage.mock.calls.at(-1) as unknown as unknown[])[4]).toBe("second global turn");
    removeQueuedMessageById("global-fifo-second");
  });

  test("atomically creates queued draft conversations and broadcasts the shared queue", async () => {
    const id = `${Date.now()}-abc123`;
    IDS.push(id);
    const sent: Array<Record<string, unknown>> = [];
    const broadcasts: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock((event: Record<string, unknown>) => { broadcasts.push(event); }),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    const draft = {
      type: "queue_message",
      queueId: "shared-queue-id",
      convId: id,
      text: "start after idle",
      timing: "message-end",
      source: "global-idle",
      target: "new-conversation",
      provider: "openai",
      model: DEFAULT_MODEL_BY_PROVIDER.openai,
      effort: "medium",
      fastMode: false,
      waitTarget: { type: "global" },
    } as const;
    const folder = ensureTopLevelFolder("subagents")!;
    const list = spyOn(await import("./conversations"), "listSidebarState");
    try {
      await handle({} as never, { ...draft, folderId: "missing-folder" });
      expect(sent).toContainEqual(expect.objectContaining({ type: "error", message: "Folder missing-folder not found" }));
      expect(getQueuedMessageById(draft.queueId)).toBeUndefined();
      await handle({} as never, { ...draft, folderId: folder.id });
      expect(list).not.toHaveBeenCalled();
    } finally { list.mockRestore(); }

    expect(get(id)?.folderId).toBe(folder.id);
    expect(getQueuedMessageById("shared-queue-id")).toEqual(expect.objectContaining({
      convId: id,
      text: "start after idle",
      source: "global-idle",
      target: "new-conversation",
    }));
    expect(sent.some(event => event.type === "conversation_created" && event.convId === id)).toBe(true);
    expect(broadcasts.some(event => event.type === "queue_updated"
      && (event.messages as Array<{ id: string }>).some(message => message.id === "shared-queue-id"))).toBe(true);
    removeQueuedMessageById("shared-queue-id");
  });

  test("rejects a queued draft whose id is reserved by conversation trash", async () => {
    const id = `${Date.now()}-a1b2c3`;
    IDS.push(id);
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    expect(remove(id)).toBe(true);
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "queue_message",
      reqId: "reserved-draft-request",
      queueId: "reserved-draft-queue",
      convId: id,
      text: "must not persist",
      timing: "message-end",
      source: "global-idle",
      target: "new-conversation",
      waitTarget: { type: "global" },
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "reserved-draft-request",
      convId: id,
      message: "Invalid or duplicate client-supplied conversation id",
    }));
    expect(getQueuedMessageById("reserved-draft-queue")).toBeUndefined();
  });

  test("reconstructs a draft if the daemon restarts after queue persistence but before conversation creation", async () => {
    const id = `${Date.now()}-def456`;
    IDS.push(id);
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    pushGlobalIdleQueuedMessage(id, "recover draft", undefined, {
      id: "recover-draft-id",
      target: "new-conversation",
      provider: DEFAULT_PROVIDER_ID,
      model: DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID],
      effort: "medium",
      fastMode: false,
    });

    const sends = () => orchestrateSendMessage.mock.calls.map(call => call as unknown as unknown[])
      .filter(call => (call[8] as { queueEntryId?: string } | undefined)?.queueEntryId === "recover-draft-id");
    await queueSettles(() => sends().length > 0);

    expect(get(id)).toEqual(expect.objectContaining({ id, provider: DEFAULT_PROVIDER_ID }));
    // The entry survives recovery and is delivered, once, to the recreated conversation.
    expect(sends()).toHaveLength(1);
    expect(sends()[0][3]).toBe(id);
    expect(sends()[0][4]).toBe("recover draft");
    removeQueuedMessageById("recover-draft-id");
  });

  test("bootstraps another client with the same authoritative queue snapshot", async () => {
    const id = mkId("queue-bootstrap");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    setActiveJob(id, new AbortController(), Date.now());
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "queue_message", queueId: "bootstrap-id", convId: id, text: "later", timing: "next-turn" });
    sent.length = 0;
    await handle({} as never, { type: "list_conversations" });

    const snapshot = sent.find(event => event.type === "queue_updated");
    expect((snapshot?.messages as Array<Record<string, unknown>>).some(message =>
      message.id === "bootstrap-id" && message.convId === id && message.text === "later",
    )).toBe(true);
    expect(listQueuedMessages().some(message => message.id === "bootstrap-id")).toBe(true);
  });
});

describe("handler external notification routing", () => {
  afterEach(() => {
    resetExternalNotificationSoftWakesForTest();
    resetExternalNotificationsForTest();
    cleanupIds();
  });

  test("names a subscription on subscribe and renames it through update", async () => {
    resetExternalNotificationsForTest();
    const id = mkId("external-name");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID], "External target");
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendHistoryUpdatedToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "register_external_notification_source",
      reqId: "source",
      toolName: "discord",
      source: { id: "account:paramount:notifications", label: "Paramount · DMs and @mentions" },
    });
    await handle({} as never, {
      type: "subscribe_external_notification",
      reqId: "subscribe",
      toolName: "discord",
      sourceId: "account:paramount:notifications",
      convId: id,
      name: "Paramount DMs",
    });
    const subscribed = sent.find(event => event.reqId === "subscribe")?.subscription as { id: string; name?: string };
    expect(subscribed.name).toBe("Paramount DMs");

    await handle({} as never, {
      type: "update_external_notification_subscription",
      reqId: "rename",
      subscriptionId: subscribed.id,
      name: "Paramount pings",
    });
    expect(sent.find(event => event.reqId === "rename")).toEqual(expect.objectContaining({
      type: "external_notification_subscription",
      subscription: expect.objectContaining({ id: subscribed.id, name: "Paramount pings" }),
    }));
  });

  test("registers, subscribes, durably queues, and deduplicates wake notifications", async () => {
    resetExternalNotificationsForTest();
    const id = mkId("external-wake");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID], "External target");
    setActiveJob(id, new AbortController(), Date.now());
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendHistoryUpdatedToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "register_external_notification_source",
      reqId: "source",
      toolName: "discord",
      source: { id: "account:paramount:notifications", label: "Paramount · DMs and @mentions" },
    });
    await handle({} as never, {
      type: "subscribe_external_notification",
      reqId: "subscribe",
      toolName: "discord",
      sourceId: "account:paramount:notifications",
      convId: id,
      delivery: "wake",
    });
    await handle({} as never, {
      type: "publish_external_notification",
      reqId: "publish-1",
      toolName: "discord",
      sourceId: "account:paramount:notifications",
      eventId: "discord-message-1",
      text: "DM from Fede: hello",
    });
    await handle({} as never, {
      type: "publish_external_notification",
      reqId: "publish-duplicate",
      toolName: "discord",
      sourceId: "account:paramount:notifications",
      eventId: "discord-message-1",
      text: "DM from Fede: hello",
    });

    const queued = getQueuedMessages(id);
    expect(queued).toHaveLength(1);
    expect(queued[0].text).toBe([
      "[notification] Discord · account:paramount:notifications",
      "DM from Fede: hello",
    ].join("\n"));
    expect(queued[0].automation).toEqual({
      kind: "external_notification",
      sourceId: expect.any(String),
    });
    expect(sent.find(event => event.reqId === "publish-1")).toEqual(expect.objectContaining({
      type: "external_notification_publish_result",
      deliveries: [expect.objectContaining({ status: "queued", convId: id })],
    }));
    expect(sent.find(event => event.reqId === "publish-duplicate")).toEqual(expect.objectContaining({
      deliveries: [expect.objectContaining({ status: "duplicate", convId: id })],
    }));
    removeQueuedMessageById(queued[0].id);
  });

  for (const delivery of ["inbox", "wake"] as const) {
    test(`concurrent publishes of the same event deliver once (${delivery})`, async () => {
      resetExternalNotificationsForTest();
      const id = mkId("external-concurrent");
      create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
      setActiveJob(id, new AbortController(), Date.now());
      const statuses: string[] = [];
      const handle = createHandler({
        sendTo: (_client: unknown, event: { deliveries?: { status: string }[] }) => {
          if (event.deliveries) statuses.push(event.deliveries[0].status);
        },
        broadcast() {}, sendToSubscribers() {}, sendHistoryUpdatedToSubscribers() {},
        sendToSubscribersExcept() {}, subscribe() {}, unsubscribe() {}, hasSubscribers: () => false,
      } as never);
      const source = { toolName: "demo", sourceId: "incoming" };
      await handle({} as never, {
        type: "subscribe_external_notification", ...source, sourceLabel: "Incoming", convId: id, delivery,
      });
      await Promise.all(["one", "two", "three"].map(reqId => handle({} as never, {
        type: "publish_external_notification", ...source, reqId, eventId: "same", text: "hello",
      })));
      expect(delivery === "inbox" ? get(id)?.messages : getQueuedMessages(id)).toHaveLength(1);
      expect(statuses.sort()).toEqual(["duplicate", "duplicate", delivery === "inbox" ? "inbox" : "queued"]);
    });
  }

  test("records inbox notifications without starting a model turn", async () => {
    resetExternalNotificationsForTest();
    const id = mkId("external-inbox");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID], "Inbox target");
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendHistoryUpdatedToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const callsBefore = orchestrateSendMessage.mock.calls.length;

    await handle({} as never, {
      type: "subscribe_external_notification",
      toolName: "whatsapp",
      sourceId: "incoming-messages",
      sourceLabel: "Incoming WhatsApp messages",
      convId: id,
      delivery: "inbox",
    });
    await handle({} as never, {
      type: "publish_external_notification",
      reqId: "inbox-publish",
      toolName: "whatsapp",
      sourceId: "incoming-messages",
      eventId: "wa-message-1",
      text: "Message from Mom: hi",
    });

    expect(orchestrateSendMessage.mock.calls.length).toBe(callsBefore);
    expect(get(id)?.messages.at(-1)).toEqual(expect.objectContaining({
      role: "user",
      content: expect.stringContaining("Message from Mom: hi"),
      metadata: expect.objectContaining({
        system: true,
        kind: "external_notification",
        automation: { kind: "external_notification", sourceId: expect.any(String) },
      }),
    }));
    expect(sent.find(event => event.reqId === "inbox-publish")).toEqual(expect.objectContaining({
      deliveries: [expect.objectContaining({ status: "inbox", convId: id })],
    }));
  });

  test("durably queues structured events for command soft-wake subscriptions", async () => {
    resetExternalNotificationSoftWakesForTest();
    resetExternalNotificationsForTest();
    const id = mkId("external-soft");
    create(id, DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID], "Soft target");
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendHistoryUpdatedToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "subscribe_external_notification",
      reqId: "soft-subscribe",
      toolName: "whatsapp",
      sourceId: "incoming-messages",
      sourceLabel: "Incoming WhatsApp messages",
      convId: id,
      delivery: "soft",
      softWake: {
        command: "cat >/dev/null",
        timeoutMs: 1_000,
        hardWake: { when: "failure", message: "Handle /ai.", includeOutput: true },
      },
    });
    await handle({} as never, {
      type: "publish_external_notification",
      reqId: "soft-publish",
      toolName: "whatsapp",
      sourceId: "incoming-messages",
      eventId: "wa-soft-1",
      text: "Message from Alice: /ai hello",
      data: { senderName: "Alice", body: "   /ai hello" },
    });

    expect(listPendingExternalNotificationSoftWakes()).toEqual([
      expect.objectContaining({
        convId: id,
        event: expect.objectContaining({
          eventId: "wa-soft-1",
          data: { senderName: "Alice", body: "   /ai hello" },
        }),
      }),
    ]);
    expect(sent.find(event => event.reqId === "soft-publish")).toEqual(expect.objectContaining({
      deliveries: [expect.objectContaining({ status: "queued", convId: id })],
    }));

    await handle({} as never, {
      type: "publish_external_notification",
      reqId: "soft-duplicate",
      toolName: "whatsapp",
      sourceId: "incoming-messages",
      eventId: "wa-soft-1",
      text: "Message from Alice: /ai hello",
      data: { senderName: "Alice", body: "   /ai hello" },
    });
    expect(sent.find(event => event.reqId === "soft-duplicate")).toEqual(expect.objectContaining({
      deliveries: [expect.objectContaining({ status: "duplicate", convId: id })],
    }));
  });
});

describe("handler OpenAI reauthentication", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearProviderAuth("openai");
    invalidateCredentialsCache("openai");
    cleanupIds();
  });

  test("allows plain login while an OpenAI conversation is streaming", async () => {
    saveProviderAuth("openai", {
      tokens: {
        accessToken: "valid-access-token",
        refreshToken: "valid-refresh-token",
        expiresAt: Date.now() + 60 * 60_000,
        scopes: [],
        subscriptionType: "pro",
        rateLimitTier: null,
      },
      profile: {
        accountUuid: "acct_one",
        email: "one@example.com",
        displayName: null,
        organizationUuid: null,
        organizationName: null,
        organizationType: null,
        organizationRole: null,
        workspaceRole: null,
      },
      updatedAt: new Date().toISOString(),
      source: "oauth",
      authMode: null,
      accountId: "acct_one",
      idToken: null,
    });
    invalidateCredentialsCache("openai");
    globalThis.fetch = mock(() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;

    const convId = mkId("streaming-reauth");
    create(convId, "openai", "gpt-5.4", "streaming");
    setActiveJob(convId, new AbortController(), Date.now());
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "login", reqId: "req-streaming-login", provider: "openai" });
    for (let attempt = 0; attempt < 50 && !sent.some((event) => event.type === "auth_status" && typeof event.message === "string" && event.message.startsWith("Already authenticated")); attempt++) {
      await Bun.sleep(10);
    }

    expect(sent).toContainEqual({ type: "ack", reqId: "req-streaming-login" });
    expect(sent).toContainEqual(expect.objectContaining({
      type: "auth_status",
      reqId: "req-streaming-login",
      message: "Already authenticated as one@example.com",
    }));
    expect(sent).not.toContainEqual(expect.objectContaining({
      message: "Cannot change OpenAI accounts while an OpenAI conversation is streaming.",
    }));
  });
});

describe("handler new_conversation defaults", () => {
  test("applies the same latest-size and legacy policy to CLI delegation, not ordinary conversations", async () => {
    clearConversationDefaults();
    saveConversationDefaults({ provider: "openai", model: "gpt-5.6-sol", effort: "xhigh", fastMode: false });
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    for (const [request, model] of [
      [{ delegation: true }, "gpt-6.2-sol"],
      [{ subagent: true }, "gpt-6.2-sol"],
      [{ delegation: true, model: "ASTRA" }, "gpt-6.3-astra"],
      [{ delegation: true, model: "gpt-5.6-sol", legacy: true }, "gpt-5.6-sol"],
      [{}, "gpt-5.6-sol"],
    ] as const) {
      sent.length = 0;
      await handle({} as never, { type: "new_conversation", ...request });
      const created = sent.find(event => event.type === "conversation_created");
      expect(created).toMatchObject({ model });
      const convId = created!.convId as string;
      IDS.push(convId);
      if (!("model" in request)) expect(get(convId)?.effort).toBe("xhigh");
    }
    for (const legacy of [undefined, false, "true"]) {
      sent.length = 0;
      await handle({} as never, { type: "new_conversation", delegation: true, model: "gpt-5.6-sol", legacy: legacy as boolean });
      expect(sent.some(event => event.type === "conversation_created")).toBe(false);
      expect(sent.some(event => event.type === "error")).toBe(true);
    }
    const oldId = IDS.at(-1)!;
    for (const command of [
      { type: "send_message" as const, text: "reject", startedAt: Date.now(), detached: true },
      { type: "queue_message" as const, text: "reject", timing: "next-turn" as const },
      { type: "set_model" as const, model: "gpt-5.6-luna" },
    ]) {
      sent.length = 0;
      await handle({} as never, { ...command, convId: oldId, delegation: true });
      expect(sent.find(event => event.type === "error")?.message).toContain("legacy:true");
    }
    expect(getQueuedMessages(oldId)).toHaveLength(0);
    expect(get(oldId)?.model).toBe("gpt-5.6-sol");
    sent.length = 0;
    await handle({} as never, { type: "set_model", convId: oldId, model: "sol", delegation: true });
    expect(sent.some(event => event.type === "ack")).toBe(true);
    expect(get(oldId)?.model).toBe("gpt-6.2-sol");
  });

  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    clearConversationDefaults();
    cleanupIds();
  });
  afterEach(() => {
    clearConversationDefaults();
    cleanupIds();
  });

  test("uses OpenAI GPT-6 Astra low effort when the client omits model settings", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-defaults" });

    const created = sent.find((event) => event.type === "conversation_created");
    expect(created).toMatchObject({
      type: "conversation_created",
      reqId: "req-defaults",
      provider: DEFAULT_PROVIDER_ID,
      model: DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID],
      effort: defaultEffortForModelId(DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]),
      fastMode: false,
    });

    const convId = created?.convId as string | undefined;
    expect(convId).toBeTruthy();
    if (convId) {
      IDS.push(convId);
      expect(get(convId)).toMatchObject({
        provider: DEFAULT_PROVIDER_ID,
        model: DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID],
        effort: defaultEffortForModelId(DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]),
        fastMode: false,
      });
    }
  });

  test("uses configured conversation defaults when the client omits model settings", async () => {
    saveConversationDefaults({ provider: "openai", model: "gpt-5.4", effort: "high", fastMode: true });
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-configured-defaults" });

    const created = sent.find((event) => event.type === "conversation_created");
    expect(created).toMatchObject({
      type: "conversation_created",
      reqId: "req-configured-defaults",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: true,
    });

    const convId = created?.convId as string | undefined;
    expect(convId).toBeTruthy();
    if (convId) {
      IDS.push(convId);
      expect(get(convId)).toMatchObject({
        provider: "openai",
        model: "gpt-5.4",
        effort: "high",
        fastMode: true,
      });
    }
  });

  test("explicit provider/model overrides configured defaults", async () => {
    saveConversationDefaults({ provider: "openai", model: "gpt-5.4", effort: "high", fastMode: true });
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-explicit", provider: "deepseek", model: "deepseek-v4-pro" });

    const created = sent.find((event) => event.type === "conversation_created");
    expect(created).toMatchObject({
      type: "conversation_created",
      reqId: "req-explicit",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      effort: "high",
      fastMode: false,
    });
  });

  test("rejects the retired Daybreak model at the daemon boundary", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "new_conversation",
      reqId: "req-daybreak-fast",
      provider: "openai",
      model: "gpt-daybreak-blue-latest",
      fastMode: true,
    });

    expect(sent.find((event) => event.type === "conversation_created")).toBeUndefined();
    expect(sent.find((event) => event.type === "error")).toMatchObject({
      reqId: "req-daybreak-fast",
      message: "Use /model openai gpt-6-sol-daybreak for Daybreak Blue.",
    });
  });

  test("rejects unadvertised Ultrafast both on creation and through set_fast_mode", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    await handle({} as never, {
      type: "new_conversation", provider: "openai", model: "gpt-6-astra", fastMode: "ultrafast",
    });
    expect(sent.some(event => event.type === "conversation_created")).toBe(false);
    expect(sent.some(event => event.type === "error")).toBe(true);
    sent.length = 0;
    const id = `ultrafast-gate-${Date.now()}`;
    IDS.push(id);
    create(id, "openai", "gpt-6-astra");
    await handle({} as never, { type: "set_fast_mode", convId: id, enabled: "ultrafast" });
    expect(sent.some(event => event.type === "error")).toBe(true);
    expect(get(id)?.fastMode).toBe(false);
    sent.length = 0;
    await handle({} as never, { type: "set_fast_mode", convId: id, enabled: true });
    expect(sent.some(event => event.type === "ack")).toBe(true);
    expect(get(id)?.fastMode).toBe(true);
  });

  test("an explicit OpenAI model infers OpenAI even when the saved default provider differs", async () => {
    saveConversationDefaults({ provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false });
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-model-infer", model: "gpt-5.4" });

    const created = sent.find((event) => event.type === "conversation_created");
    expect(created).toMatchObject({
      type: "conversation_created",
      reqId: "req-model-infer",
      provider: "openai",
      model: "gpt-5.4",
      fastMode: false,
    });
  });

  test("honors a client-supplied conversation id", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const convId = `${Date.now()}-abc123`;
    IDS.push(convId);

    await handle({} as never, { type: "new_conversation", reqId: "req-client-id", convId });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "conversation_created",
      reqId: "req-client-id",
      convId,
    }));
    expect(get(convId)?.id).toBe(convId);
  });

  test("rejects unsafe client-supplied conversation ids", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-bad-id", convId: "../bad" });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "req-bad-id",
      convId: "../bad",
      message: "Invalid or duplicate client-supplied conversation id",
    }));
  });

  test("rejects a client id reserved by a recoverable deleted conversation", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const convId = `${Date.now()}-def456`;
    IDS.push(convId);
    create(convId, "openai", "gpt-5.4", "deleted");
    expect(remove(convId)).toBe(true);

    await handle({} as never, { type: "new_conversation", reqId: "req-deleted-id", convId });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "req-deleted-id",
      convId,
      message: "Invalid or duplicate client-supplied conversation id",
    }));
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "conversation_created", convId }));
  });
});

describe("handler subagent folder placement", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("places newly-created subagent conversations in the subagents folder", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "new_conversation", reqId: "req-new-subagent", subagent: true });

    const created = sent.find((event) => event.type === "conversation_created");
    const convId = created?.convId as string | undefined;
    expect(convId).toBeTruthy();
    if (convId) IDS.push(convId);

    const subagentsFolder = findTopLevelFolderByName("subagents");
    expect(subagentsFolder).toBeTruthy();
    expect(subagentsFolder?.muted).toBe(true);
    expect(convId ? getSummary(convId)?.folderId : null).toBe(subagentsFolder?.id);
    expect(created).toMatchObject({ model: "gpt-6.3-astra", effort: "low" });
    expect(convId ? get(convId)?.subagentPolicy : null).toEqual({
      parentConversationId: null,
      allowEdits: false,
      parentSystemInstructions: "",
    });
    expect(server.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_moved" }));
  });

  test("creating subagents patches only the new rows and defers a legacy client's full list", async () => {
    const other = mkId("unrelated");
    create(other, "openai", "gpt-5.4", "other");
    const patch = mock((_event: unknown, _legacy: () => { conversations: { id: string }[] }) => {});
    const handle = createHandler({
      sendTo: mock(() => {}), broadcast: mock(() => {}), broadcastSidebarStatePatched: patch,
      sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    } as never);
    const list = spyOn(await import("./conversations"), "listSidebarState");
    try {
      for (const tail of ["child1", "child2"]) {
        const convId = `${Date.now()}-${tail}`;
        IDS.push(convId);
        await handle({} as never, { type: "new_conversation", convId, subagent: true });
        const folder = findTopLevelFolderByName("subagents")!;
        expect(patch.mock.calls.at(-1)?.[0]).toEqual({
          type: "sidebar_state_patched",
          conversations: [listSummaries().find(row => row.id === convId)],
          ...(tail === "child1" ? { folders: [expect.objectContaining({ id: folder.id })] } : {}),
        });
      }
      expect(list).not.toHaveBeenCalled();
      const legacy = patch.mock.calls.at(-1)![1]();
      expect(legacy.conversations).toContainEqual(expect.objectContaining({ id: other }));
    } finally {
      list.mockRestore();
    }
  });

  test("does not classify detached parent-notifying sends to regular existing conversations as subagents", async () => {
    const parentId = mkId("parent-notify-target");
    const childId = mkId("existing-detached-child");
    create(parentId, "openai", "gpt-5.4", "parent");
    create(childId, "openai", "gpt-5.4", "existing child");
    const subagentsFolder = ensureTopLevelFolder("subagents");
    expect(subagentsFolder).toBeTruthy();
    expect(getSummary(childId)?.folderId ?? null).toBeNull();
    setActiveJob(parentId, new AbortController(), Date.now());

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    let finishChild!: (outcome: ReturnType<typeof makeAssistantOutcome>) => void;
    orchestrateSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
      finishChild = resolve;
    }));

    await handle({} as never, {
      type: "send_message",
      reqId: "req-existing-detached",
      convId: childId,
      text: "continue this existing conversation",
      startedAt: 123,
      detached: true,
      notifyParent: { convId: parentId },
    });

    expect(sent).toContainEqual(expect.objectContaining({ type: "ack", reqId: "req-existing-detached", convId: childId }));
    expect(getSummary(childId)?.folderId ?? null).toBeNull();
    expect(getSummary(parentId)?.subagentCount).toBe(0);
    expect(getSummary(parentId)?.tasks).toEqual([]);
    expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([
      expect.objectContaining({ parentConvId: parentId, trackAsSubagent: false }),
    ]);
    expect(server.broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_moved" }));

    finishChild(makeAssistantOutcome());
    await Promise.resolve();
    expect(getSummary(parentId)?.subagentCount).toBe(0);
    expect(getSummary(parentId)?.tasks).toEqual([]);
  });

  test("does not notify the parent when a detached subagent is deliberately aborted", async () => {
    const parentId = mkId("aborted-parent");
    const childId = mkId("aborted-child");
    create(parentId, "openai", "gpt-5.4", "parent");
    create(childId, "openai", "gpt-5.4", "child");

    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    let finishChild!: (outcome: ReturnType<typeof makeAssistantOutcome>) => void;
    orchestrateSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
      finishChild = resolve;
    }));

    await handle({} as never, {
      type: "send_message",
      reqId: "req-aborted-child",
      convId: childId,
      text: "cancel this task",
      startedAt: 123,
      detached: true,
      notifyParent: { convId: parentId },
    });
    expect(orchestrateSendMessage).toHaveBeenCalledTimes(1);

    finishChild(makeAssistantOutcome({ ok: false, error: "✗ Interrupted", aborted: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(getSummary(parentId)?.subagentCount).toBe(0);
    expect(orchestrateSendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("exo CLI deliveries are automated, from the conversation that ran the CLI", () => {
  const model = DEFAULT_MODEL_BY_PROVIDER.anthropic;
  const server = () => ({
    sendTo: mock(() => {}),
    broadcast: mock(() => {}),
    sendToSubscribers: mock(() => {}),
    sendToSubscribersExcept: mock(() => {}),
    subscribe: mock(() => {}),
    unsubscribe: mock(() => {}),
    hasSubscribers: mock(() => false),
  });
  const policyOf = (convId: string) => (orchestrateSendMessage.mock.calls as unknown as unknown[][])
    .filter(call => call[3] === convId).map(call => {
      const { onUserMessageCommitted, ...policy } = call[8] as { onUserMessageCommitted?: unknown };
      return policy;
    });

  beforeEach(() => { orchestrateSendMessage.mockClear(); });
  afterEach(cleanupIds);

  test("a foreground `exo send` is an exo_send from its sender, and its reply is not relayed", async () => {
    const senderId = mkId("cli-sender");
    const targetId = mkId("cli-target");
    create(senderId, "anthropic", model, "sender");
    create(targetId, "anthropic", model, "target");
    const handle = createHandler(server() as never);

    await handle({} as never, { type: "send_message", convId: targetId, text: "from a child", startedAt: 1, delegation: true, sender: senderId });
    await handle({} as never, { type: "send_message", convId: targetId, text: "no such sender", startedAt: 2, delegation: true, sender: "missing-conv" });
    await handle({} as never, { type: "send_message", convId: targetId, text: "typed in the TUI", startedAt: 3 });

    expect(policyOf(targetId)).toEqual([
      { subagentMaxDepth: null, automation: { kind: "exo_send", sourceId: senderId }, replyAwaited: true },
      { subagentMaxDepth: null, automation: { kind: "exo_send" }, replyAwaited: true },
      { subagentMaxDepth: null },
    ]);
  });

  test("a detached `exo send` names its sender, else the parent it notifies", async () => {
    const senderId = mkId("cli-detached-sender");
    const parentId = mkId("cli-detached-parent");
    const targetId = mkId("cli-detached-target");
    for (const id of [senderId, parentId, targetId]) create(id, "anthropic", model, id);
    const handle = createHandler(server() as never);

    await handle({} as never, { type: "send_message", convId: targetId, text: "go", startedAt: 1, delegation: true, detached: true, sender: senderId, notifyParent: { convId: parentId } });
    await handle({} as never, { type: "send_message", convId: targetId, text: "go again", startedAt: 2, delegation: true, detached: true, notifyParent: { convId: parentId } });

    expect(policyOf(targetId)).toEqual([
      { subagentMaxDepth: null, automation: { kind: "exo_send", sourceId: senderId } },
      { subagentMaxDepth: null, automation: { kind: "exo_send", sourceId: parentId } },
    ]);
  });

  test("`exo queue` stores an automated entry; a TUI queue entry stays the owner's", async () => {
    const senderId = mkId("cli-queue-sender");
    const targetId = mkId("cli-queue-target");
    create(senderId, "anthropic", model, "sender");
    create(targetId, "anthropic", model, "target");
    setActiveJob(targetId, new AbortController(), Date.now());
    const handle = createHandler(server() as never);
    try {
      await handle({} as never, { type: "queue_message", convId: targetId, text: "[GAP354 → manager] done", timing: "message-end", delegation: true, sender: senderId });
      await handle({} as never, { type: "queue_message", convId: targetId, text: "from a shell", timing: "next-turn", delegation: true });
      await handle({} as never, { type: "queue_message", convId: targetId, text: "owner follow-up", timing: "message-end" });
      expect(getQueuedMessages(targetId).map(entry => [entry.text, entry.automation])).toEqual([
        ["[GAP354 → manager] done", { kind: "exo_send", sourceId: senderId }],
        ["from a shell", { kind: "exo_send" }],
        ["owner follow-up", undefined],
      ]);
    } finally {
      clearActiveJob(targetId);
    }
  });
});

describe("handler subagent completion delivery", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    cleanupIds();
    saveProviderAuth("openai", {
      tokens: {
        accessToken: "valid-access-token",
        refreshToken: "valid-refresh-token",
        expiresAt: Date.now() + 60 * 60_000,
        scopes: [],
        subscriptionType: "pro",
        rateLimitTier: null,
      },
      profile: {
        accountUuid: "acct_one",
        email: "one@example.com",
        displayName: null,
        organizationUuid: null,
        organizationName: null,
        organizationType: null,
        organizationRole: null,
        workspaceRole: null,
      },
      updatedAt: new Date().toISOString(),
      source: "oauth",
      authMode: null,
      accountId: "acct_one",
      idToken: null,
    });
    invalidateCredentialsCache("openai");
  });
  afterEach(() => {
    clearProviderAuth("openai");
    invalidateCredentialsCache("openai");
    cleanupIds();
  });

  test("native exo subagent patches the sidebar instead of broadcasting the full list", async () => {
    const parentId = mkId("exo-subagent-parent");
    create(parentId, "openai", "gpt-6-astra");
    const patched: Array<Record<string, any>> = [];
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
      broadcastSidebarStatePatched: mock((event: Record<string, any>) => { patched.push(event); }),
    };
    createHandler(server as never);
    const runtime = getExocortexToolRuntime(server as never)!;
    const result = await runtime.execute({ subagent: "look into the wire protocol", args: { model: "astra" } }, parentId);
    const childId = JSON.parse(result.output).conversation_id ?? JSON.parse(result.output).conversation;
    if (childId) IDS.push(childId);
    // The patch is synchronous. Let the mocked child turn finish before cleanup.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(server.broadcast).not.toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_moved" }));
    const subagents = findTopLevelFolderByName("subagents")!;
    expect(patched).toEqual([{ type: "sidebar_state_patched", folders: [expect.objectContaining({ id: subagents.id })] }]);
    expect(server.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation_updated", summary: expect.objectContaining({ folderId: subagents.id }) }));
  });

  test("native exo message: a streaming target takes it from the durable queue once idle; an idle one is asked, and silence is reported", async () => {
    const parentId = mkId("exo-message-parent");
    const targetId = mkId("exo-message-target");
    create(parentId, "openai", "gpt-6-astra");
    create(targetId, "openai", "gpt-6-astra");
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const runtime = getExocortexToolRuntime(server as never)!;
    const sendsTo = (convId: string) => orchestrateSendMessage.mock.calls
      .map(call => call as unknown as unknown[]).filter(call => call[3] === convId);
    useQueueClock();
    try {
      setActiveJob(targetId, new AbortController(), Date.now());
      const queued = JSON.parse((await runtime.execute({ message: { conversation: targetId, text: "while busy" } }, parentId)).output);
      expect(queued).toMatchObject({ status: "queued", target_status: "streaming" });
      await queuePumps();
      expect(sendsTo(targetId)).toHaveLength(0);
      const prompt = getQueuedMessageById(queued.queue_id)?.text;
      expect(prompt).toStartWith(`[message from exo:${parentId};`);
      expect(prompt).toEndWith(`use exo message {conversation: "${parentId}"}]\n\nwhile busy`);

      clearActiveJob(targetId);
      await queueSettles(() => sendsTo(targetId).length > 0);
      expect(sendsTo(targetId)).toHaveLength(1);
      expect(sendsTo(targetId)[0][4]).toBe(prompt);
      expect(sendsTo(targetId)[0][8]).toMatchObject({ queueEntryId: queued.queue_id, automation: { kind: "exo_send", sourceId: parentId } });
      expect(getQueuedMessageById(queued.queue_id)).toBeUndefined();

      const delivered = JSON.parse((await runtime.execute({ message: { conversation: targetId, text: "while idle" } }, parentId)).output);
      expect(delivered).toMatchObject({ status: "delivered", target_status: "idle" });
      expect(sendsTo(targetId)).toHaveLength(2);
      expect(sendsTo(targetId)[1][4]).toStartWith(`[message from exo:${parentId}`);
      expect(sendsTo(targetId)[1][4]).toEndWith("\n\nwhile idle");
      expect(sendsTo(targetId)[1][8]).toEqual({ subagentMaxDepth: null, automation: { kind: "exo_send", sourceId: parentId } });
      await queueSettles(() => sendsTo(parentId).length > 0);
      // Its turn ended without answering by message: the caller hears so.
      expect(sendsTo(parentId).at(-1)?.[8]).toMatchObject({ automation: { kind: "subagent_completion", sourceId: targetId } });
      const notice = listPendingSubagentNotifications({ childConvId: targetId })[0]?.text;
      expect(notice).toStartWith(`[notification] Conversation finished without a reply: exo:${targetId}`);
      expect(notice).toContain("Task: while idle");
    } finally {
      restoreQueueClock();
      for (const entry of [...getQueuedMessages(targetId), ...getQueuedMessages(parentId)]) removeQueuedMessageById(entry.id);
    }
  });

  test("native exo message and abort reach a child suspended in a deferred chrono sleep", async () => {
    const parentId = mkId("exo-sleep-parent");
    const childId = mkId("exo-sleep-child");
    const abortedId = mkId("exo-sleep-aborted");
    create(parentId, "openai", "gpt-6-astra");
    create(childId, "openai", "gpt-6-astra");
    create(abortedId, "openai", "gpt-6-astra");
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
      hasLegacyHistorySubscribers: mock(() => false), sendHistoryUpdatedToSubscribers: mock(() => {}),
    };
    createHandler(server as never);
    const runtime = getExocortexToolRuntime(server as never)!;
    try {
      for (const id of [childId, abortedId]) {
        beginPendingSubagentNotification({ convId: parentId }, id, "build, then report", 1_000, 0);
        expect(deferChronoSleep({ conversationId: id, toolCallId: `wait-${id}`, startedAt: Date.now(), durationMs: 3_600_000 }).error).toBeUndefined();
      }

      // A message starts the child's turn now, which ends the sleep early.
      const delivered = JSON.parse((await runtime.execute({ message: { conversation: childId, text: "status?" } }, parentId)).output);
      expect(delivered).toMatchObject({ status: "delivered", target_status: "idle" });
      expect(orchestrateSendMessage.mock.calls.some(call => (call as unknown as unknown[])[3] === childId)).toBe(true);

      // Abort ends the suspended turn: no later wake, no lingering running task.
      const aborted = JSON.parse((await runtime.execute({ abort: abortedId }, parentId)).output);
      expect(aborted.status).toBe("aborted");
      expect(listDeferredChronoSleeps(abortedId)).toEqual([]);
      expect(listPendingSubagentNotifications({ childConvId: abortedId })).toEqual([]);
    } finally {
      chronoInternalsForTest.reset();
      removePendingSubagentNotificationsForConversation(childId);
      removePendingSubagentNotificationsForConversation(abortedId);
    }
  });

  // The orchestrator completes a child's notification when its turn ends, and
  // the turn's starter (exo runtime, detached send, recovery) completes it again.
  // The second completion must not send the parent a duplicate while the first
  // parent turn is still being admitted.
  test("completing the same child twice sends the parent one notification", async () => {
    const parentId = mkId("double-complete-parent");
    const childId = mkId("double-complete-child");
    create(parentId, "openai", "gpt-5.4", "parent");
    create(childId, "openai", "gpt-5.4", "child");
    const pending = beginPendingSubagentNotification({ convId: parentId }, childId, "child task", 111, 0);
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const runtime = getSubagentNotificationRuntime(server)!;
    let finishParent!: (outcome: ReturnType<typeof makeAssistantOutcome>) => void;
    orchestrateSendMessage.mockImplementationOnce(() => new Promise((resolve) => {
      finishParent = resolve;
    }));

    runtime.complete(childId, makeAssistantOutcome());
    runtime.complete(childId, makeAssistantOutcome());

    const parentSends = () => (orchestrateSendMessage.mock.calls as unknown[][])
      .filter(call => call[3] === parentId);
    expect(parentSends()).toHaveLength(1);
    expect(parentSends()[0]?.[8]).toEqual(expect.objectContaining({ subagentNotificationId: pending.id }));
    expect(getQueuedMessages(parentId)).toEqual([]);

    finishParent(makeAssistantOutcome());
    await Promise.resolve();
    await Promise.resolve();
  });

  // A grandchild reports to its own parent. If that child already reported its
  // task, the turn the notification starts is relayed to the child's parent.
  test("a grandchild's late completion wakes its parent; that turn owes nothing, so nothing goes up", async () => {
    const topId = mkId("relay-top");
    const childId = mkId("relay-child");
    const grandchildId = mkId("relay-grandchild");
    const detachedId = mkId("relay-detached");
    const detachedGrandchildId = mkId("relay-detached-grandchild");
    for (const id of [topId, childId, grandchildId, detachedId, detachedGrandchildId]) create(id, "openai", "gpt-5.4", id);
    setSubagentPolicy(childId, { parentConversationId: topId, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    setSubagentPolicy(grandchildId, { parentConversationId: childId, allowEdits: true, parentSystemInstructions: "", depth: 2 });
    setSubagentPolicy(detachedId, { parentConversationId: topId, allowEdits: true, parentSystemInstructions: "", depth: 1, detached: true });
    setSubagentPolicy(detachedGrandchildId, { parentConversationId: detachedId, allowEdits: true, parentSystemInstructions: "", depth: 2 });
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const runtime = getSubagentNotificationRuntime(server)!;
    const sendsTo = (convId: string) => (orchestrateSendMessage.mock.calls as unknown[][]).filter(call => call[3] === convId);
    try {
      beginPendingSubagentNotification({ convId: childId }, grandchildId, "grandchild task", 111, 0);
      runtime.complete(grandchildId, makeAssistantOutcome());
      expect(sendsTo(childId)).toHaveLength(1);
      expect(sendsTo(childId)[0][8]).toMatchObject({ automation: { kind: "subagent_completion", sourceId: grandchildId } });
      expect(sendsTo(topId)).toHaveLength(0);
      // The orchestrator relays at admission, once the child's turn has committed its input.
      runtime.relayFollowUp!(childId, { kind: "subagent_completion", sourceId: grandchildId }, sendsTo(childId)[0][4] as string, sendsTo(childId)[0][5] as number);
      // Admitting that turn acknowledges the grandchild's notice (the mock orchestrator does not).
      for (const record of listPendingSubagentNotifications({ childConvId: grandchildId })) acknowledgeSubagentNotification(record.id);
      const relay = listPendingSubagentNotifications({ childConvId: childId, state: "running" });
      expect(relay).toEqual([expect.objectContaining({ parentConvId: topId, childStartedAt: sendsTo(childId)[0][5], trackAsSubagent: true })]);
      expect(getConversationActivityCounts(topId).subagentCount).toBe(1);

      // The orchestrator completes the child's notifications when its turn ends.
      runtime.complete(childId, makeAssistantOutcome({ blocks: [{ type: "text", text: "merged the grandchild's fix" }] as never }));
      await Promise.resolve();
      expect(sendsTo(topId)).toHaveLength(0);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([]);
      expect(getConversationActivityCounts(topId).subagentCount).toBe(0);

      // A child started with detach:true still hears from its own subagent, but nothing goes up.
      beginPendingSubagentNotification({ convId: detachedId }, detachedGrandchildId, "grandchild task", 222, 0);
      runtime.complete(detachedGrandchildId, makeAssistantOutcome());
      expect(sendsTo(detachedId)).toHaveLength(1);
      runtime.relayFollowUp!(detachedId, { kind: "subagent_completion", sourceId: detachedGrandchildId }, "late result", 333);
      expect(listPendingSubagentNotifications({ childConvId: detachedId })).toEqual([]);
    } finally {
      for (const id of [childId, grandchildId, detachedId, detachedGrandchildId]) removePendingSubagentNotificationsForConversation(id);
      resetConversationActivityForTest();
    }
  });

  test("whatever wakes a child that already reported, its turn is relayed up once", async () => {
    const topId = mkId("relay-msg-top");
    const childId = mkId("relay-msg-child");
    const detachedId = mkId("relay-msg-detached");
    for (const id of [topId, childId, detachedId]) create(id, "openai", "gpt-5.4", id);
    setSubagentPolicy(childId, { parentConversationId: topId, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    setSubagentPolicy(detachedId, { parentConversationId: topId, allowEdits: true, parentSystemInstructions: "", depth: 1, detached: true });
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const runtime = getSubagentNotificationRuntime(server)!;
    const running = (id: string) => listPendingSubagentNotifications({ childConvId: id, state: "running" });
    try {
      const wakes: [UserMessageAutomation, string][] = [
        [{ kind: "exo_send", sourceId: topId }, "your message"],
        [{ kind: "exo_send", sourceId: "sibling" }, "a message from exo:sibling"],
        [{ kind: "subagent_completion", sourceId: "gc" }, "a report from its subagent exo:gc"],
        [{ kind: "background_task_completion", sourceId: "t" }, "one of its background tasks finishing"],
        [{ kind: "chrono_wake", sourceId: "s" }, "a wake it scheduled"],
        [{ kind: "chrono_hard_wake", sourceId: "s" }, "a wake it scheduled"],
        [{ kind: "external_notification", sourceId: "x" }, "an external notification"],
        [{ kind: "goal_continuation" }, "goal continuation"],
      ];
      for (const [index, [automation, trigger]] of wakes.entries()) {
        runtime.relayFollowUp!(childId, automation, `wake ${index}`, 10 + index);
        expect(running(childId)).toEqual([expect.objectContaining({
          parentConvId: topId, childStartedAt: 10 + index, task: `wake ${index}`, trackAsSubagent: true, trigger,
        })]);
        // Already reported by that record: more input joining the same turn adds none.
        runtime.relayFollowUp!(childId, { kind: "exo_send", sourceId: "sibling" }, "more", 100 + index);
        expect(listPendingSubagentNotifications({ childConvId: childId })).toHaveLength(1);
        removePendingSubagentNotificationsForConversation(childId);
      }
      // A restart notice carries on a turn already accounted for; detached children stay quiet.
      runtime.relayFollowUp!(childId, { kind: "daemon_restart" }, "restarted", 201);
      runtime.relayFollowUp!(detachedId, { kind: "goal_continuation" }, "continue", 203);
      runtime.relayFollowUp!(detachedId, { kind: "exo_send", sourceId: "sibling" }, "hi", 202);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([]);
      expect(listPendingSubagentNotifications({ childConvId: detachedId })).toEqual([]);
      // The parent's Tasks panel shows the woken child again.
      runtime.relayFollowUp!(childId, { kind: "background_task_completion", sourceId: "t" }, "[done]", 300);
      expect(getConversationActivityCounts(topId).subagentCount).toBe(1);
      // (Its record is dropped first so this test delivers nothing.)
      removePendingSubagentNotificationsForConversation(childId);
      runtime.complete(childId, { ok: true, blocks: [] });
      expect(getConversationActivityCounts(topId).subagentCount).toBe(0);

      // The owner typing into it shows it working under its parent, timed from their
      // prompt and unreported; its end clears the entry.
      runtime.trackOwnerTurn!(childId, 400);
      expect(getConversationTasks(topId)).toEqual([expect.objectContaining({ id: childId, kind: "subagent", startedAt: 400 })]);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([]);
      // Joining a turn already shown keeps its start time.
      runtime.trackOwnerTurn!(childId, 500);
      expect(getConversationTasks(topId)).toEqual([expect.objectContaining({ startedAt: 400 })]);
      runtime.complete(childId, { ok: true, blocks: [{ type: "text", text: "done" }] });
      expect(getConversationActivityCounts(topId).subagentCount).toBe(0);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([]);
      runtime.trackOwnerTurn!(detachedId, 600);
      expect(getConversationActivityCounts(topId).subagentCount).toBe(0);
    } finally {
      for (const id of [childId, detachedId]) removePendingSubagentNotificationsForConversation(id);
      resetConversationActivityForTest();
    }
  });

  test("a child's notice says what it is still waiting on; a stopped child says it was stopped", async () => {
    const topId = mkId("pending-top");
    const childId = mkId("pending-child");
    for (const id of [topId, childId]) create(id, "openai", "gpt-5.4", id);
    setSubagentPolicy(childId, { parentConversationId: topId, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    createHandler(server as never);
    const runtime = getSubagentNotificationRuntime(server)!;
    const done = { ok: true, blocks: [{ type: "text" as const, text: "Build started." }], tokens: 1, durationMs: 1, endedAt: Date.now() };
    // The parent is busy, so each notice waits in its queue where the test can read it.
    setActiveJob(topId, new AbortController(), Date.now());
    try {
      runtime.begin({ convId: topId }, childId, "task", 1, 0, true);
      setBackgroundTaskActive(childId, "build", true, { title: "make build", startedAt: Date.now() });
      runtime.complete(childId, done);
      const [working] = getQueuedMessages(topId);
      expect(working.text).toStartWith(`[notification] Subagent finished without a report: exo:${childId}`);
      expect(working.text).toContain("(still waiting on: 1 background task (make build))");
      expect(working.automation).toEqual({ kind: "subagent_completion", sourceId: childId });

      // The task's notice went out; the build's completion wakes a turn that owes nothing.
      setBackgroundTaskActive(childId, "build", false);
      runtime.relayFollowUp!(childId, { kind: "background_task_completion", sourceId: "build" }, "[build done]", 2);
      runtime.complete(childId, done);
      expect(getQueuedMessages(topId)).toHaveLength(1);

      runtime.relayFollowUp!(childId, { kind: "exo_send", sourceId: "sibling" }, "please redo it", 3);
      expect(getConversationActivityCounts(topId).subagentCount).toBe(1);
      runtime.complete(childId, { ok: false, aborted: true, blocks: [] });
      const stopped = getQueuedMessages(topId)[1];
      expect(stopped.text).toStartWith(`[notification] Subagent stopped: exo:${childId}`);
      // Stopped, not vanished: the notice replaces its Tasks entry.
      expect(getConversationActivityCounts(topId).subagentCount).toBe(0);

      // A daemon stop ends turns on purpose: nothing is reported.
      runtime.relayFollowUp!(childId, { kind: "exo_send", sourceId: "sibling" }, "one more", 4);
      beginDaemonShutdown("stop");
      runtime.complete(childId, { ok: false, aborted: true, blocks: [] });
      expect(getQueuedMessages(topId)).toHaveLength(2);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toHaveLength(2);
      expect(listPendingSubagentNotifications({ childConvId: childId, state: "running" })).toEqual([]);
    } finally {
      resetDaemonShutdownModeForTest();
      clearActiveJob(topId);
      for (const entry of getQueuedMessages(topId)) removeQueuedMessageById(entry.id);
      for (const id of [topId, childId]) removePendingSubagentNotificationsForConversation(id);
      resetConversationActivityForTest();
    }
  });
});

describe("aside lifecycle", () => {
  afterEach(cleanupIds);
  const client = { subscriptions: new Set<string>() } as ConnectedClient;
  function setup(booting = false) {
    const sent: import("./protocol").Event[] = [];
    const handle = createHandler({
      sendTo: (_client: unknown, event: import("./protocol").Event) => sent.push(event),
      broadcast() {}, sendToSubscribers() {}, hasSubscribers: () => false,
    } as never, { holdQueueDeliveryUntilReady: booting });
    return { handle, sent };
  }

  test("a stopped handler cannot overwrite a newer panel when an old chat is removed", async () => {
    const previous = loadConversationBtwState();
    const convId = mkId("old-aside");
    const panel = { sessionId: "aside", query: "old", provider: "deepseek" as const, model: "deepseek-v4-pro" as const,
      startedAt: 10, endedAt: 20, phase: "complete" as const, text: "answer", status: "Complete" };
    try {
      saveConversationBtwState({ btws: new Map([[convId, panel]]), seenSessionIds: new Map([[convId, new Set(["aside"])]]) });
      const { handle } = setup();
      await handle.stop();
      const next = mkId("new-aside");
      saveConversationBtwState({ btws: new Map([[next, { ...panel, query: "new" }]]), seenSessionIds: new Map() });
      notifyConversationRemoved(convId);
      expect(loadConversationBtwState().btws.get(next)?.query).toBe("new");
    } finally { saveConversationBtwState(previous); }
  });

  test("a close targeting a follow-up cannot overtake it during startup", async () => {
    const previous = loadConversationBtwState();
    const convId = mkId("pending-aside");
    create(convId, "deepseek", "deepseek-v4-pro");
    const panel = { sessionId: "aside", query: "old", provider: "deepseek" as const, model: "deepseek-v4-pro" as const,
      startedAt: 10, endedAt: 20, phase: "complete" as const, text: "answer", status: "Complete" };
    saveConversationBtwState({ btws: new Map([[convId, panel]]), seenSessionIds: new Map([[convId, new Set(["aside"])]]) });
    const { handle, sent } = setup(true);
    try {
      // Empty input is a local usage error and updates the panel without a provider.
      const pending = handle(client, { type: "btw_followup", reqId: "follow", convId, sessionId: "aside", turnId: "next",
        expectedTurnId: "aside", query: "", startedAt: 100 });
      const close = handle(client, { type: "btw_close", reqId: "close", convId, sessionId: "aside", expectedTurnId: "next" });
      handle.startQueueDelivery();
      await Promise.all([pending, close]);
      expect(loadConversationBtwState().btws.has(convId)).toBe(false);
      expect(sent.filter(e => e.type === "btw_mutation_settled").map(e => [e.reqId, e.refusal]))
        .toEqual([["follow", undefined], ["close", undefined]]);
    } finally { await handle.stop(); saveConversationBtwState(previous); }
  });

  for (const booting of [true, false]) test(`a question waiting on ${booting ? "recovery" : "history"} stays replayable at shutdown`, async () => {
    const convId = mkId("aside");
    create(convId, "deepseek", "deepseek-v4-pro");
    const previous = loadConversationBtwState();
    const { handle, sent } = setup(booting);
    try {
      const task = handle(client, { type: "btw_query", reqId: "query", convId, sessionId: "pending", query: "still here?", startedAt: 100 });
      beginDaemonShutdown("restart");
      await handle.stop();
      await task;
      expect(loadConversationBtwState().seenSessionIds.has(convId)).toBe(false);
      expect(sent).toEqual([expect.objectContaining({ type: "error", reqId: "query", convId, reason: "daemon_shutting_down" })]);
    } finally { saveConversationBtwState(previous); }
  });
});

describe("handler background_tool", () => {
  beforeEach(cleanupIds);
  afterEach(cleanupIds);

  function backgroundToolServer() {
    const warnings: string[] = [];
    const replies: { type: string; reqId?: string }[] = [];
    const server = {
      sendTo: (_client: unknown, event: typeof replies[number]) => replies.push(event), broadcast: mock(() => {}),
      sendToSubscribers: mock((_convId: string, event: { type: string; text?: string }) => {
        if (event.type === "system_message" && event.text) warnings.push(event.text);
      }),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    return { handle: createHandler(server as never), warnings, replies };
  }

  /** A Claude Code process whose model is running a command in the foreground, its task registered. */
  async function claudeCodeRunning(convId: string, backgroundTasks: (toolUseId?: string) => Promise<boolean>) {
    let close = () => {};
    const closing = new Promise<void>((resolve) => { close = resolve; });
    let delivered = false;
    const session = openClaudeCodeSession(convId, "key", (input) => ({
      backgroundTasks,
      stopTask: async () => {},
      interrupt: async () => ({}),
      close,
      async *[Symbol.asyncIterator]() {
        void (async () => { for await (const _ of input) { /* sent */ } })();
        yield { type: "assistant", uuid: "a1", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 60" } }] } };
        yield { type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "t1", is_backgrounded: false };
        delivered = true;
        await closing;
      },
    }));
    for (let i = 0; i < 200 && !delivered; i++) await Bun.sleep(1);
    expect(delivered).toBe(true);
    return session;
  }

  const call = (toolCallId: string) => ({ type: "tool_call" as const, toolCallId, toolName: "Bash", input: {}, summary: "" });
  test("rejects a delayed background request for a replaced turn, call or parallel group", async () => {
    const convId = mkId("background-tool-target");
    create(convId, "openai", "gpt-5.4");
    const { handle, replies, warnings } = backgroundToolServer();
    let moves = 0;
    setActiveJob(convId, new AbortController(), 1000);
    initStreamingState(convId);
    setStreamingCommittedBlocks(convId, [call("z"), call("finished")]);
    replaceCurrentStreamingBlocks(convId, [
      { type: "tool_result", toolName: "Bash", toolCallId: "finished", output: "done", isError: false },
      call("a"),
    ]);
    const expectedTurnId = getStreamTurnId(convId)!;
    setActiveToolBackgrounder(convId, { toolName: "exec_command", background: () => { moves++; return true; } });
    try {
      const group = ["z", "a"];
      for (const [n, guard] of [
        { expectedTurnId: "prior", expectedStartedAt: 1000, expectedToolCallIds: group },
        { expectedStartedAt: 999, expectedToolCallIds: group },
        { expectedTurnId, expectedToolCallIds: ["finished"] },
        { expectedTurnId, expectedToolCallIds: ["z"] },
        { expectedTurnId, expectedToolCallIds: [] },
      ].entries()) {
        await handle({} as never, { type: "background_tool", reqId: String(n), convId, ...guard });
      }
      expect(moves).toBe(0);
      expect(replies.map(({ type, reqId }) => [type, reqId])).toEqual(
        ["0", "1", "2", "3", "4"].map(id => ["error", id]),
      );
      await handle({} as never, { type: "background_tool", convId, expectedTurnId, expectedStartedAt: 999, expectedToolCallIds: group });
      expect(moves).toBe(1);
      expect(replies.at(-1)?.type).toBe("ack");
      expect(warnings).toEqual([]);
    } finally {
      clearActiveToolBackgrounder(convId);
      clearCurrentStreamingBlocks(convId);
      clearActiveJob(convId);
    }
  });

  test("does not move a replacement Claude Code call on a stale request", async () => {
    const convId = mkId("background-tool-changed-claude");
    create(convId, "anthropic", "claude-opus-5-5");
    const { handle, replies } = backgroundToolServer();
    const moved: Array<string | undefined> = [];
    const session = await claudeCodeRunning(convId, async id => { moved.push(id); return true; });
    try {
      // The process can see a new call before the queued stream events are rendered.
      replaceCurrentStreamingBlocks(convId, [call("prior")]);
      await handle({} as never, { type: "background_tool", convId, expectedToolCallIds: ["prior"] });
      expect(moved).toEqual([]);
      expect(replies.at(-1)?.type).toBe("error");
      replaceCurrentStreamingBlocks(convId, [call("t1")]);
      await handle({} as never, { type: "background_tool", convId, expectedToolCallIds: ["t1"] });
      expect(moved).toEqual(["t1"]);
    } finally {
      clearCurrentStreamingBlocks(convId);
      session.close("test");
    }
  });

  test("warns when nothing can move, and says nothing when a provider's own tool call moves", async () => {
    const convId = mkId("background-tool");
    create(convId, "openai", "gpt-5.4");
    const { handle, warnings } = backgroundToolServer();

    await handle({} as never, { type: "background_tool", convId });
    expect(warnings).toEqual(["No backgroundable tool call is currently running."]);

    warnings.length = 0;
    const reasons: unknown[] = [];
    setActiveToolBackgrounder(convId, { toolName: "exec_command", background: (reason) => { reasons.push(reason); return true; } });
    try {
      await handle({} as never, { type: "background_tool", convId });
    } finally {
      clearActiveToolBackgrounder(convId);
    }
    expect(reasons).toEqual(["manual"]);
    expect(warnings).toEqual([]);
  });

  test("moves a Claude Code Bash call through its process", async () => {
    const convId = mkId("background-tool-claude");
    create(convId, "anthropic", "claude-opus-5-5");
    const { handle, warnings } = backgroundToolServer();
    const moved: Array<string | undefined> = [];
    const session = await claudeCodeRunning(convId, async (toolUseId) => { moved.push(toolUseId); return true; });

    await handle({} as never, { type: "background_tool", convId });
    expect(moved).toEqual(["t1"]);
    expect(warnings).toEqual([]);
    session.close("test");
  });

  test("reports Claude Code refusing to move a call", async () => {
    const convId = mkId("background-tool-refused");
    create(convId, "anthropic", "claude-opus-5-5");
    const { handle, warnings } = backgroundToolServer();
    const session = await claudeCodeRunning(convId, async () => { throw new Error("background tasks are disabled"); });

    await handle({} as never, { type: "background_tool", convId });
    for (let i = 0; i < 200 && warnings.length === 0; i++) await Bun.sleep(1);
    expect(warnings).toEqual(["Claude Code could not move the tool call to the background: background tasks are disabled"]);
    session.close("test");
  });
});

describe("handler background task notifications", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("queues a completion for the next turn when its conversation is still streaming", async () => {
    const convId = mkId("background-completion");
    create(convId, "openai", "gpt-5.4", "parent");
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "send_message",
      reqId: "req-background-completion",
      convId,
      text: "start work",
      startedAt: 123,
    });
    const callbacks = (orchestrateSendMessage.mock.calls as unknown[][])[0]?.[6] as {
      onBackgroundTaskComplete?: (completion: {
        taskId: string;
        toolName: string;
        title: string;
        startedAt: number;
        endedAt: number;
        exitCode: number | null;
        signal: string | null;
        outputPath?: string;
      }) => void;
    };
    expect(callbacks.onBackgroundTaskComplete).toBeFunction();

    setActiveJob(convId, new AbortController(), Date.now());
    callbacks.onBackgroundTaskComplete?.({
      taskId: "bash:1234",
      toolName: "bash",
      title: "bun test tui",
      startedAt: 1_000,
      endedAt: 2_500,
      exitCode: 0,
      signal: null,
      outputPath: "/tmp/bash-output.tmp",
    });

    expect(orchestrateSendMessage).toHaveBeenCalledTimes(1);
    expect(getQueuedMessages(convId)).toEqual([
      expect.objectContaining({
        timing: "next-turn",
        text: expect.stringContaining("[notification] Background task completed: bash:1234"),
        automation: { kind: "background_task_completion", sourceId: "bash:1234" },
      }),
    ]);
  });

  test.each([true, false])("a repeated completion shares the durable queue acknowledgement (stored=%s)", async stored => {
    const convId = mkId("background-writing");
    create(convId, "openai", "gpt-5.4", "parent");
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const completion = {
      taskId: "bash:5678:writing", toolName: "bash", title: "build", startedAt: 1_000, endedAt: 2_500, exitCode: 0, signal: null,
    };
    const persistence = await import("./persistence");
    const gate = Promise.withResolvers<void>();
    const save = spyOn(persistence, "saveQueuedMessages").mockReturnValueOnce(gate.promise);
    try {
      const answers: boolean[] = [];
      const deliver = async () => answers.push(await handle.backgroundTaskComplete(convId, completion));
      const first = deliver();
      const duplicate = deliver();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(answers).toEqual([]);
      expect(save).toHaveBeenCalledTimes(1);
      if (stored) gate.resolve();
      else gate.reject(new Error("write refused"));
      await Promise.all([first, duplicate]);
      expect(answers).toEqual([stored, stored]);
      expect(getQueuedMessages(convId)).toHaveLength(stored ? 1 : 0);
      expect(await handle.backgroundTaskComplete(convId, completion)).toBe(true);
      expect(getQueuedMessages(convId)).toHaveLength(1);
    } finally {
      gate.resolve();
      save.mockRestore();
    }
  });

  test("deduplicates a repeated completion while the owner's queue delivery is suspended", () => {
    const convId = mkId("background-suspended");
    create(convId, "openai", "gpt-5.4", "parent");
    const server = {
      sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const completion = {
      taskId: "bash:9999:suspended", toolName: "bash", title: "make", startedAt: 1_000, endedAt: 2_500,
      exitCode: 0, signal: null, outputPath: "/tmp/bash-output.tmp",
    };
    handle.backgroundTaskComplete(convId, completion);
    // An unwind gates delivery; a retried completion arrives meanwhile.
    suspendQueuedMessageDelivery(convId);
    try {
      handle.backgroundTaskComplete(convId, completion);
    } finally {
      resumeQueuedMessageDelivery(convId);
    }
    expect(getQueuedMessages(convId)).toHaveLength(1);
  });

  test("durably queues and deduplicates an idle recovered completion before model dispatch", () => {
    const convId = mkId("background-recovered");
    create(convId, "openai", "gpt-5.4", "parent");
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const completion = {
      taskId: "bash:5678:recovered",
      toolName: "bash",
      title: "bun test daemon",
      startedAt: 1_000,
      endedAt: 2_500,
      exitCode: 0,
      signal: null,
      outputPath: "/tmp/bash-output.tmp",
    };

    handle.backgroundTaskComplete(convId, completion);
    handle.backgroundTaskComplete(convId, completion);

    expect(orchestrateSendMessage).toHaveBeenCalledTimes(0);
    expect(getQueuedMessages(convId)).toEqual([
      expect.objectContaining({
        timing: "next-turn",
        automation: { kind: "background_task_completion", sourceId: completion.taskId },
      }),
    ]);
  });
});

describe("handler replay_conversation", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("dispatches replay requests to the replay orchestrator", async () => {
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = {} as never;

    await handle(client, {
      type: "replay_conversation",
      reqId: "req-1",
      convId: "conv-1",
      startedAt: 123_456,
    });

    expect(orchestrateReplayConversation).toHaveBeenCalledTimes(1);
    expect(orchestrateReplayConversation).toHaveBeenCalledWith(
      server,
      client,
      "req-1",
      "conv-1",
      123_456,
      expect.objectContaining({
        onHeaders: expect.any(Function),
        onComplete: expect.any(Function),
      }),
      { subagentMaxDepth: null },
    );
    expect(orchestrateSendMessage).not.toHaveBeenCalled();
  });

  test("manual replay preserves and completes a pre-restart parent notification", async () => {
    const parentId = mkId("manual-replay-parent");
    const childId = mkId("manual-replay-child");
    create(parentId, "openai", "gpt-5.4", "parent");
    create(childId, "openai", "gpt-5.4", "child");
    const childStartedAt = 654_321;
    get(childId)!.messages.push({
      role: "user",
      content: "finish after restart",
      metadata: { startedAt: childStartedAt, endedAt: childStartedAt, model: "gpt-5.4", tokens: 0 },
    });
    const pending = beginPendingSubagentNotification(
      { convId: parentId },
      childId,
      "finish after restart",
      childStartedAt,
      0,
    );
    setActiveJob(parentId, new AbortController(), Date.now());

    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    orchestrateReplayConversation.mockResolvedValueOnce(makeAssistantOutcome());

    await handle({} as never, {
      type: "replay_conversation",
      reqId: "req-manual-subagent-replay",
      convId: childId,
      startedAt: Date.now(),
    });

    expect(orchestrateReplayConversation).toHaveBeenCalledWith(
      server,
      expect.anything(),
      "req-manual-subagent-replay",
      childId,
      expect.any(Number),
      expect.any(Object),
      { subagentMaxDepth: 0 },
    );
    expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([
      expect.objectContaining({ id: pending.id, state: "ready" }),
    ]);
    expect(getQueuedMessages(parentId)).toEqual([
      expect.objectContaining({
        subagentNotificationId: pending.id,
        text: expect.stringContaining(`exo:${childId}`),
        automation: { kind: "subagent_completion", sourceId: childId },
      }),
    ]);
  });

  test("manual replay tags a restored subagent task that had not started before restart", async () => {
    const parentId = mkId("manual-restore-parent");
    const childId = mkId("manual-restore-child");
    create(parentId, "openai", "gpt-5.4", "parent");
    create(childId, "openai", "gpt-5.4", "child");
    const childStartedAt = 765_432;
    beginPendingSubagentNotification(
      { convId: parentId },
      childId,
      "restore after restart",
      childStartedAt,
      1,
    );
    setActiveJob(parentId, new AbortController(), Date.now());

    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "replay_conversation",
      reqId: "req-manual-subagent-restore",
      convId: childId,
      startedAt: Date.now(),
    });

    expect(orchestrateSendMessage).toHaveBeenCalledWith(
      server,
      expect.anything(),
      "req-manual-subagent-restore",
      childId,
      "restore after restart",
      childStartedAt,
      expect.any(Object),
      undefined,
      {
        subagentMaxDepth: 1,
        automation: { kind: "exo_send", sourceId: parentId },
      },
    );
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
  });
});

describe("handler compact_conversation", () => {
  beforeEach(() => {
    orchestrateCompactConversation.mockClear();
  });

  test("dispatches manual compaction requests to the compaction orchestrator", async () => {
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = {} as never;

    const expectedLastUser = { index: 2, startedAt: 123 };
    await handle(client, {
      expectedLastUser,
      type: "compact_conversation",
      reqId: "req-compact",
      convId: "conv-1",
      startedAt: 123_456,
    });

    expect(orchestrateCompactConversation).toHaveBeenCalledTimes(1);
    expect(orchestrateCompactConversation).toHaveBeenCalledWith(
      server,
      client,
      "req-compact",
      "conv-1",
      123_456,
      expect.objectContaining({
        onHeaders: expect.any(Function),
        onComplete: expect.any(Function),
      }),
      { expectedLastUser },
    );
  });
});

describe("handler retired call commands", () => {
  test("answers call commands from older clients with an unknown-command error", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "start_call", reqId: "req-call", convId: "conv" } as never);
    await handle({} as never, { type: "stop_call", reqId: "req-stop", convId: "conv" } as never);

    expect(sent).toEqual([
      { type: "error", reqId: "req-call", message: "Unknown command: start_call" },
      { type: "error", reqId: "req-stop", message: "Unknown command: stop_call" },
    ]);
  });
});

describe("handler set_goal resume", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("resumes a paused goal immediately when the conversation is idle", async () => {
    const convId = mkId("resume-idle");
    create(convId, "openai", "gpt-5.4");
    setGoal(convId, "finish the refactor");
    updateGoalStatus(convId, "paused");

    const subscriberEvents: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock(() => {}),
      broadcast: mock(() => {}),
      sendToSubscribers: mock((_convId: string, event: Record<string, unknown>) => { subscriberEvents.push(event); }),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "set_goal", reqId: "req-resume", convId, action: "resume" });

    expect(get(convId)?.goal).toMatchObject({ objective: "finish the refactor", status: "active" });
    expect(subscriberEvents).toContainEqual(expect.objectContaining({
      type: "goal_updated",
      reqId: "req-resume",
      convId,
      message: "Goal resumed.",
      goal: expect.objectContaining({ status: "active" }),
    }));
    expect(orchestrateGoalCycle).toHaveBeenCalledTimes(1);
    expect(orchestrateGoalCycle).toHaveBeenCalledWith(
      server,
      convId,
      expect.objectContaining({
        onHeaders: expect.any(Function),
        onComplete: expect.any(Function),
      }),
      { subagentMaxDepth: null },
    );
  });

  test("resumes a paused goal while streaming without starting a second stream", async () => {
    const convId = mkId("resume-streaming");
    create(convId, "openai", "gpt-5.4");
    setGoal(convId, "finish the refactor");
    updateGoalStatus(convId, "paused");
    setActiveJob(convId, new AbortController(), Date.now());

    const sent: Array<Record<string, unknown>> = [];
    const subscriberEvents: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock((_convId: string, event: Record<string, unknown>) => { subscriberEvents.push(event); }),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "set_goal", reqId: "req-resume-streaming", convId, action: "resume" });

    expect(sent).not.toContainEqual(expect.objectContaining({ type: "error" }));
    expect(get(convId)?.goal).toMatchObject({ objective: "finish the refactor", status: "active" });
    expect(subscriberEvents).toContainEqual(expect.objectContaining({
      type: "goal_updated",
      reqId: "req-resume-streaming",
      convId,
      message: "Goal resumed.",
      goal: expect.objectContaining({ status: "active" }),
    }));
    expect(consumeGoalContinuationAfterStream(convId)).toBe(true);
    expect(orchestrateGoalCycle).not.toHaveBeenCalled();
  });

  test("sets and replaces goals during streaming without interrupting or starting another turn", async () => {
    const convId = mkId("set-streaming");
    create(convId, "openai", "gpt-5.4");
    const controller = new AbortController();
    setActiveJob(convId, controller, Date.now());
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    for (const objective of ["first objective", "replacement objective"]) {
      await handle({} as never, {
        type: "set_goal", reqId: "req-set-streaming", convId, action: "set", objective, maxTimeMs: 7_200_000,
      });
      expect(get(convId)?.goal).toMatchObject({ objective, status: "active", maxTimeMs: 7_200_000, turns: 0 });
      expect(consumeGoalContinuationAfterStream(convId)).toBe(true);
      expect(controller.signal.aborted).toBe(false);
      expect(orchestrateGoalCycle).not.toHaveBeenCalled();
    }
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "error" }));
  });

  for (const action of ["clear", "complete"] as const) {
    test(`${action} leaves the current turn running and cancels only future goal continuation`, async () => {
      const convId = mkId(`${action}-streaming`);
      create(convId, "openai", "gpt-5.4");
      const controller = new AbortController();
      setActiveJob(convId, controller, Date.now());
      const server = {
        sendTo: mock(() => {}),
        broadcast: mock(() => {}),
        sendToSubscribers: mock(() => {}),
        sendToSubscribersExcept: mock(() => {}),
        subscribe: mock(() => {}),
        unsubscribe: mock(() => {}),
        hasSubscribers: mock(() => false),
      };
      const handle = createHandler(server as never);
      await handle({} as never, {
        type: "set_goal", reqId: "req-set", convId, action: "set", objective: "finish work",
      });
      await handle({} as never, { type: "set_goal", reqId: "req-finish", convId, action });

      expect(controller.signal.aborted).toBe(false);
      expect(consumeGoalContinuationAfterStream(convId)).toBe(false);
      expect(orchestrateGoalCycle).not.toHaveBeenCalled();
      if (action === "clear") expect(get(convId)?.goal).toBeFalsy();
      else expect(get(convId)?.goal?.status).toBe("complete");
    });
  }

  test("completing a goal retains the objective and completion state", async () => {
    const convId = mkId("complete-clears");
    create(convId, "openai", "gpt-5.4");
    setGoal(convId, "finish the refactor");

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "set_goal", reqId: "req-complete", convId, action: "complete" });

    expect(get(convId)?.goal).toMatchObject({ status: "complete", objective: "finish the refactor" });
    expect(sent).toContainEqual(expect.objectContaining({
      type: "goal_updated",
      reqId: "req-complete",
      convId,
      message: "Goal complete.",
      goal: expect.objectContaining({ status: "complete", objective: "finish the refactor" }),
    }));
  });
});

describe("handler abort", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("does not let a delayed interrupt abort a queued successor stream", async () => {
    const convId = mkId("abort-queued-successor");
    create(convId, "openai", "gpt-5.4");
    const queuedSuccessor = new AbortController();
    setActiveJob(convId, queuedSuccessor, 2_000);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "abort",
      reqId: "req-stale-abort",
      convId,
      expectedStartedAt: 1_000,
    });

    expect(queuedSuccessor.signal.aborted).toBe(false);
    expect(sent).toContainEqual(expect.objectContaining({
      type: "ack",
      reqId: "req-stale-abort",
      convId,
    }));
  });

  test("interrupting an active goal pauses it until explicit resume", async () => {
    const convId = mkId("abort-active-goal");
    create(convId, "openai", "gpt-5.4");
    setGoal(convId, "finish the long task");
    const ac = new AbortController();
    setActiveJob(convId, ac, Date.now());

    const subscriberEvents: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock((_convId: string, event: Record<string, unknown>) => { subscriberEvents.push(event); }),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "abort", reqId: "req-abort", convId });

    expect(ac.signal.aborted).toBe(true);
    expect(get(convId)?.goal).toMatchObject({ status: "paused" });
    expect(subscriberEvents).toContainEqual(expect.objectContaining({
      type: "goal_updated",
      convId,
    }));
    expect(sent).toContainEqual(expect.objectContaining({ type: "ack", reqId: "req-abort", convId }));
  });
});

describe("handler OpenAI account mutation safety", () => {
  beforeEach(cleanupIds);
  afterEach(cleanupIds);

  test("rejects an account switch while any OpenAI conversation is streaming", async () => {
    const convId = mkId("account-streaming");
    create(convId, "openai", "gpt-5.6-sol");
    setActiveJob(convId, new AbortController(), Date.now());

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "account",
      reqId: "req-account-streaming",
      provider: "openai",
      target: "other@example.com",
    });

    expect(sent).toContainEqual(expect.objectContaining({
      type: "error",
      reqId: "req-account-streaming",
      message: expect.stringContaining("while an OpenAI conversation is streaming"),
    }));
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "auth_status" }));
  });
});

describe("handler load_conversation late-join streaming snapshots", () => {
  beforeEach(() => {
    orchestrateSendMessage.mockClear();
    orchestrateReplayConversation.mockClear();
    orchestrateGoalCycle.mockClear();
    cleanupIds();
  });
  afterEach(cleanupIds);

  test("conditionally reuses opening and backfill entries while serving canonical changes", async () => {
    const { historyEntryHash } = await import("@exocortex/shared/history-delta");
    const convId = mkId("cached-history");
    create(convId, "openai", "gpt-5.4");
    for (let turn = 0; turn < 7; turn++) {
      appendMessages(convId, [
        { role: "user", content: `user ${turn} `.repeat(200), metadata: null },
        { role: "assistant", content: `assistant ${turn} `.repeat(200), metadata: null },
      ]);
    }
    const sent: Array<any> = [];
    const server = {
      sendTo: mock((_client: unknown, event: unknown) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}),
      unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>() };
    const load = async (command: Parameters<typeof handle>[1]) => {
      sent.length = 0;
      await handle(client as never, command);
      return sent[0];
    };
    const open = { type: "load_conversation" as const, convId, turns: 5 };
    const first = await load(open);
    const hashes = first.entries.map((entry: unknown) => historyEntryHash(JSON.stringify(entry)));
    const warm = await load({ ...open, cachedEntryHashes: hashes });
    expect(warm.entries).toEqual([]);
    expect(warm.entryOrder).toHaveLength(first.entries.length);
    expect(warm.historyStartIndex).toBe(first.historyStartIndex);
    expect(server.subscribe).toHaveBeenCalledWith(client, convId, false, false);

    const history = { type: "load_conversation_history" as const, convId, turns: 10,
      beforeEntryIndex: first.historyStartIndex, requestSource: "initial-backfill" as const };
    const backfill = await load(history);
    const warmBackfill = await load({ ...history,
      cachedEntryHashes: backfill.entries.map((entry: unknown) => historyEntryHash(JSON.stringify(entry))) });
    expect(warmBackfill.entries).toEqual([]);
    expect(warmBackfill.entryOrder).toHaveLength(backfill.entries.length);
    expect(warmBackfill.historyEndIndex).toBe(backfill.historyEndIndex);

    appendMessages(convId, [{ role: "user", content: "new turn ".repeat(200), metadata: null }]);
    const changed = await load({ ...open, cachedEntryHashes: hashes });
    expect(changed.entries).toHaveLength(1);
    const reconstructed = changed.entryOrder.map((index: number) => index < 0
      ? first.entries[-index - 1] : changed.entries[index]);
    const canonical = await load(open);
    expect(reconstructed).toEqual(canonical.entries);
    expect(changed.historyTotalEntries).toBe(canonical.historyTotalEntries);
    expect(canonical.entryOrder).toBeUndefined();
  });

  test("opens with five turns and serves older turns before the returned cursor", async () => {
    const convId = mkId("paged-history");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    for (let turn = 1; turn <= 7; turn++) {
      conv.messages.push({ role: "user", content: `u${turn}`, metadata: null });
      conv.messages.push({ role: "assistant", content: `a${turn}`, metadata: null });
    }

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>() };

    await handle(client as never, { type: "load_conversation", convId, turns: 5 });

    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      historyStartIndex: 4,
      historyStartUserIndex: 2,
      historyTotalEntries: 14,
      hasOlderHistory: true,
    });
    expect((sent[0].entries as Array<{ type: string; text?: string }>)
      .filter((entry) => entry.type === "user").map((entry) => entry.text))
      .toEqual(["u3", "u4", "u5", "u6", "u7"]);

    sent.length = 0;
    await handle(client as never, {
      type: "load_conversation_history",
      convId,
      beforeEntryIndex: 4,
      turns: 2,
      requestSource: "initial-backfill",
    });

    expect(sent[0]).toMatchObject({
      type: "conversation_history_loaded",
      historyStartIndex: 0,
      historyStartUserIndex: 0,
      historyEndIndex: 4,
      historyTotalEntries: 14,
      hasOlderHistory: false,
      requestSource: "initial-backfill",
    });
    expect((sent[0].entries as Array<{ type: string; text?: string }>)
      .filter((entry) => entry.type === "user").map((entry) => entry.text))
      .toEqual(["u1", "u2"]);

    sent.length = 0;
    const legacyClient = { capabilities: new Set<string>() };
    await handle(legacyClient as never, { type: "load_conversation", convId });
    expect((sent[0].entries as Array<{ type: string; text?: string }>)
      .filter((entry) => entry.type === "user")).toHaveLength(7);
    expect(sent[0]).not.toHaveProperty("historyStartIndex");
  });

  test("sends a requested initial backfill right behind the opening page, identical to asking for it", async () => {
    const { historyEntryHash } = await import("@exocortex/shared/history-delta");
    const convId = mkId("pushed-backfill");
    create(convId, "openai", "gpt-5.4");
    for (let turn = 0; turn < 7; turn++) {
      appendMessages(convId, [
        { role: "user", content: `user ${turn} `.repeat(200), metadata: null },
        { role: "assistant", content: `assistant ${turn} `.repeat(200), metadata: null },
      ]);
    }
    const sent: Array<any> = [];
    const server = {
      sendTo: mock((_client: unknown, event: unknown) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}),
      unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>() };
    const run = async (command: Parameters<typeof handle>[1]) => {
      sent.length = 0;
      await handle(client as never, command);
      return [...sent];
    };
    const open = { type: "load_conversation" as const, convId, reqId: "open", turns: 2 };

    const [loaded, pushed, ...rest] = await run({ ...open, initialBackfill: { reqId: "backfill", turns: 2 } });
    expect(loaded).toMatchObject({ type: "conversation_loaded", reqId: "open", initialBackfillReqId: "backfill", hasOlderHistory: true });
    expect(rest.filter(event => event.type === "conversation_history_loaded")).toEqual([]);
    const [asked] = await run({ type: "load_conversation_history", convId, reqId: "backfill", turns: 2,
      beforeEntryIndex: loaded.historyStartIndex, requestSource: "initial-backfill" });
    expect(pushed).toEqual(asked);
    expect(pushed.historyEndIndex).toBe(loaded.historyStartIndex);

    // Cached hashes delta-encode it like a requested page.
    const hashes = pushed.entries.map((entry: unknown) => historyEntryHash(JSON.stringify(entry)));
    const [, warm] = await run({ ...open, initialBackfill: { reqId: "backfill", turns: 2, cachedEntryHashes: hashes } });
    expect(warm.entries).toEqual([]);
    expect(warm.entryOrder).toHaveLength(pushed.entries.length);

    // Older clients, invalid requests and windows with nothing older get no page and no promise.
    for (const command of [open, { ...open, initialBackfill: { reqId: "backfill", turns: 0 } }, { ...open, turns: 100, initialBackfill: { reqId: "backfill", turns: 2 } }]) {
      const events = await run(command as Parameters<typeof handle>[1]);
      expect(events[0].type).toBe("conversation_loaded");
      expect(events[0]).not.toHaveProperty("initialBackfillReqId");
      expect(events.some(event => event.type === "conversation_history_loaded")).toBe(false);
    }
  });

  test("honors a screen-sized opening window and still byte-bounds it", async () => {
    const shortId = mkId("screen-sized-short");
    create(shortId, "openai", "gpt-5.4");
    const short = get(shortId)!;
    for (let turn = 1; turn <= 120; turn++) {
      short.messages.push({ role: "user", content: `u${turn}`, metadata: null });
      short.messages.push({ role: "assistant", content: `a${turn}`, metadata: null });
    }
    const longId = mkId("screen-sized-long");
    create(longId, "openai", "gpt-5.4");
    const long = get(longId)!;
    for (let turn = 1; turn <= 40; turn++) {
      long.messages.push({ role: "user", content: `u${turn}`, metadata: null });
      long.messages.push({ role: "assistant", content: `a${turn} ${"x".repeat(60_000)}`, metadata: null });
    }

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>(["history-block-pagination"]) };
    const users = (event: Record<string, unknown>) =>
      (event.entries as Array<{ type: string }>).filter((entry) => entry.type === "user").length;

    // Tall TUIs ask for up to 100 turns in the opening request.
    await handle(client as never, { type: "load_conversation", convId: shortId, turns: 40 });
    expect(sent[0]).toMatchObject({ type: "conversation_loaded", historyStartUserIndex: 80, hasOlderHistory: true });
    expect(users(sent[0])).toBe(40);

    // Long turns stay within the page byte budget however many turns are asked for.
    sent.length = 0;
    await handle(client as never, { type: "load_conversation", convId: longId, turns: 100 });
    expect(sent[0]).toMatchObject({ type: "conversation_loaded", hasOlderHistory: true });
    expect(users(sent[0])).toBe(2);
    expect(JSON.stringify(sent[0].entries).length).toBeLessThanOrEqual(HISTORY_PAGE_BYTE_BUDGET);

    // A saved prompt blocks presentation: one page reaches back to it,
    // without changing the budget for ordinary scrolling.
    const older = { type: "load_conversation_history" as const, convId: longId, turns: 40, beforeEntryIndex: 80 };
    sent.length = 0;
    await handle(client as never, older);
    expect(users(sent[0])).toBe(2);
    sent.length = 0;
    await handle(client as never, { ...older, turns: 1, throughUserIndex: 10 });
    expect(users(sent[0])).toBe(30);
    expect(sent[0]).toMatchObject({ historyStartUserIndex: 10, historyStartIndex: 20, historyEndIndex: 80, hasOlderHistory: true });
    // Its own larger limit holds: the client asks for the rest.
    sent.length = 0;
    await handle(client as never, { ...older, turns: 1, throughUserIndex: 0 });
    expect(users(sent[0])).toBeLessThan(40);
    expect(JSON.stringify(sent[0].entries).length).toBeLessThanOrEqual(THROUGH_PROMPT_BYTE_BUDGET);

    // The TUI clamps to the limit every daemon version enforces.
    sent.length = 0;
    await handle(client as never, { type: "load_conversation", convId: shortId, turns: 101 });
    expect(sent[0]).toMatchObject({ type: "error", message: "Invalid conversation history turn count" });
  });

  test("sizes the opening window to a sent viewport in rendered rows", async () => {
    const convId = mkId("viewport-sized");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    for (let turn = 1; turn <= 120; turn++) {
      conv.messages.push({ role: "user", content: `u${turn}`, metadata: null });
      conv.messages.push({ role: "assistant", content: `a${turn}`, metadata: null });
    }
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>(["history-block-pagination"]) };
    const rows = (event: Record<string, unknown>) =>
      (event.entries as DisplayEntry[]).reduce((total, entry) => total + estimateEntryRows(entry, 120), 0);

    // Each one-line turn estimates 4 rows, so two 50-row screens need 25 turns
    // however few `turns` the request names.
    await handle(client as never, { type: "load_conversation", convId, turns: 5, viewport: { rows: 50, cols: 120 } });
    expect(sent[0]).toMatchObject({ type: "conversation_loaded", hasOlderHistory: true, historyStartUserIndex: 95 });
    expect(rows(sent[0])).toBeGreaterThanOrEqual(100);

    // A client that pages whole entries keeps its turn-count window.
    sent.length = 0;
    await handle({ capabilities: new Set<string>() } as never, { type: "load_conversation", convId, turns: 5, viewport: { rows: 50, cols: 120 } });
    expect(sent[0]).toMatchObject({ type: "conversation_loaded", historyStartUserIndex: 115 });

    sent.length = 0;
    await handle(client as never, { type: "load_conversation", convId, turns: 5, viewport: { rows: 0, cols: 120 } });
    expect(sent[0]).toMatchObject({ type: "error", message: "Invalid conversation history viewport" });
  });

  test("does not send streaming_started after the final assistant reply is already committed", async () => {
    const convId = mkId("finished-window");
    create(convId, "openai", "gpt-5.4");
    appendMessages(convId, [{ role: "user", content: "hi", metadata: null }]);
    setActiveJob(convId, new AbortController(), 1);
    initStreamingState(convId);
    replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "partial tail" }]);
    appendMessages(convId, [{
      role: "assistant",
      content: [{ type: "text", text: "full final reply" }],
      metadata: { startedAt: 1, endedAt: 2, model: "gpt-5.4", tokens: 7 },
    }]);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    expect(sent.map((event) => event.type)).toEqual(["conversation_loaded"]);
    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "hi" },
        {
          type: "ai",
          blocks: [{ type: "text", text: "full final reply" }],
          metadata: { startedAt: 1, endedAt: 2, model: "gpt-5.4", tokens: 7 },
        },
      ],
    });
    expect(sent[0]).not.toHaveProperty("pendingAI");
  });

  test("omits old image base64 from compact conversation load payloads", async () => {
    const convId = mkId("compact-old-images");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    const oldImageBase64 = "a".repeat(1024);
    conv.messages.push({
      role: "user",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: oldImageBase64 } }],
      metadata: null,
    });
    for (let i = 0; i < 8; i++) conv.messages.push({ role: "assistant", content: `reply ${i}`, metadata: null });

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    const firstEntry = (sent[0] as { entries: Array<{ images?: Array<{ mediaType: string; base64: string; sizeBytes: number; imageId?: string }> }> }).entries[0];
    // The content id survives compaction so the client can fetch a preview.
    expect(firstEntry.images?.[0]).toEqual({ mediaType: "image/png", base64: "", sizeBytes: 768, imageId: "2886dc386b60485cd75eaf1c5459452c76ea567fe6097097f753868f75e93dce" });
  });

  test("keeps recent image base64 in compact conversation load payloads", async () => {
    const convId = mkId("compact-recent-images");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    const recentImageBase64 = "b".repeat(1024);
    conv.messages.push({ role: "assistant", content: "older reply", metadata: null });
    conv.messages.push({
      role: "user",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: recentImageBase64 } }],
      metadata: null,
    });

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    const userEntry = (sent[0] as { entries: Array<{ type: string; images?: Array<{ mediaType: string; base64: string; sizeBytes: number; imageId?: string }> }> }).entries.find(entry => entry.type === "user");
    expect(userEntry?.images?.[0]).toEqual({ mediaType: "image/png", base64: recentImageBase64, sizeBytes: 768, imageId: "6b81cfb62dddd69347058867602926cc8751b3d28e83e778a3951522674bcb0c" });
  });

  test("leaves folded work out of folded pages for clients that can fetch it, and fetches it by reference", async () => {
    const convId = mkId("folded-elision");
    create(convId, "openai", "gpt-5.4");
    const rounds = 40;
    const command = (round: number) => `cat src/file-${round}.ts`.padEnd(2_000, " #");
    appendMessages(convId, [
      { role: "user", content: "Do the big job.", metadata: null },
      ...Array.from({ length: rounds }, (_, round) => [
        { role: "assistant" as const, content: [
          { type: "thinking" as const, thinking: `Round ${round} plan. `.repeat(20), signature: "sig" },
          { type: "tool_use" as const, id: `call-${round}`, name: "bash", input: { command: command(round) } },
        ], metadata: null },
        { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: `call-${round}`, content: "body", is_error: false }], metadata: null },
      ]).flat(),
      { role: "assistant", content: "All done.", metadata: null },
    ]);
    const sent: Array<any> = [];
    const server = {
      sendTo: mock((_client: unknown, event: unknown) => { sent.push(event); }),
      sendWith: mock((_client: unknown, event: object, field: string, items: Uint8Array) => { sent.push({ ...event, [field]: JSON.parse(`[${new TextDecoder().decode(items)}]`) }); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}),
      unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const run = async (client: object, command: Parameters<typeof handle>[1]) => {
      sent.length = 0;
      await handle(client as never, command);
      return [...sent];
    };
    const viewport = { rows: 40, cols: 160, folded: true };
    const open = { type: "load_conversation" as const, convId, reqId: "open", turns: 5, viewport };
    const capable = { capabilities: new Set<string>(["history-block-pagination", "history-folded-elision"]) };
    const older = { capabilities: new Set<string>(["history-block-pagination"]) };
    const blocksOf = (event: any) => event.entries.find((entry: any) => entry.type === "ai").blocks as any[];

    const [legacy] = await run(older, open);
    expect(blocksOf(legacy).some(block => block.elided)).toBe(false);
    const [unfolded] = await run(capable, { ...open, viewport: { rows: 40, cols: 160 } });
    expect(blocksOf(unfolded).some(block => block.elided)).toBe(false);

    const [folded] = await run(capable, open);
    // One folded page holds the whole turn the unelided one had to cut.
    expect(legacy.hasOlderHistory).toBe(true);
    expect(folded).toMatchObject({ historyStartIndex: 0, hasOlderHistory: false });
    const blocks = blocksOf(folded);
    const entry = folded.entries.findIndex((candidate: any) => candidate.type === "ai");
    const firstCall = blocks.findIndex(block => block.type === "tool_call");
    expect(blocks[firstCall]).toEqual({ type: "tool_call", toolCallId: "call-0", toolName: "bash", input: {}, summary: "", elided: { entry, block: firstCall } });
    expect(blocks.findLast(block => block.type === "tool_call")).toMatchObject({ toolCallId: `call-${rounds - 1}`, input: { command: command(rounds - 1) } });
    expect(blocks.at(-1)).toEqual({ type: "text", text: "All done." });

    // In Chat, both open and scrollback use a single reference for all rounds.
    const chat = { capabilities: new Set([...capable.capabilities, "history-chat-ranges"]) };
    const chatViewport = { ...viewport, chat: true };
    const [chatOpen] = await run(chat, { ...open, viewport: chatViewport });
    const [chatOlder] = await run(chat, { type: "load_conversation_history", convId, reqId: "chat", turns: 15,
      beforeEntryIndex: entry + 1, folded: true, viewport: chatViewport });
    const range = { entry, block: 0, end: blocks.length - 1, tool: true };
    expect(blocksOf(chatOpen)).toEqual([{ type: "thinking", text: "", elided: range }, blocks.at(-1)]);
    expect(blocksOf(chatOlder)).toEqual(blocksOf(chatOpen));
    const [messages] = await run(chat, { type: "load_display_blocks", convId, reqId: "messages", folded: true,
      ranges: [{ entry, start: 0, end: range.end }] });
    expect(messages.ranges[0].blocks).toHaveLength(range.end);
    expect(messages.ranges[0].blocks[firstCall]).toEqual(blocks[firstCall]);

    // A folded history page elides the same way; an unfolded one does not.
    const page = { type: "load_conversation_history" as const, convId, reqId: "page", turns: 15, beforeEntryIndex: entry + 1 };
    const [foldedPage] = await run(capable, { ...page, folded: true });
    expect(blocksOf(foldedPage)).toEqual(blocks);
    const [fullPage] = await run(capable, page);
    expect(blocksOf(fullPage).some(block => block.elided)).toBe(false);
    expect(fullPage.historyStartBlockIndex).toBeGreaterThan(0);

    // The references fetch exactly the blocks they stand for.
    const [loaded] = await run(capable, { type: "load_display_blocks", convId, reqId: "blocks", ranges: [{ entry, start: firstCall - 1, end: firstCall + 1 }, { entry: 999, start: 0, end: 1 }] });
    expect(loaded).toMatchObject({ type: "display_blocks_loaded", reqId: "blocks", convId });
    expect(loaded.truncated).toBeUndefined();
    expect(loaded.ranges).toHaveLength(1);
    expect(loaded.ranges[0].start).toBe(firstCall - 1);
    expect(loaded.ranges[0].blocks[0]).toMatchObject({ type: "thinking", text: expect.stringContaining("Round 0 plan.") });
    expect(loaded.ranges[0].blocks[1]).toMatchObject({ type: "tool_call", toolCallId: "call-0", input: { command: command(0) }, summary: expect.stringContaining("cat src/file-0.ts") });

    const [invalid] = await run(capable, { type: "load_display_blocks", convId, reqId: "bad", ranges: [{ entry, start: 2, end: 2 }] });
    expect(invalid).toMatchObject({ type: "error", reqId: "bad" });

    // A byte limit answers ranges in order up to about that size, at least one block, and says it was cut.
    const singles = Array.from({ length: 10 }, (_, round) => ({ entry, start: firstCall + 2 * round, end: firstCall + 2 * round + 1 }));
    const [limited] = await run(capable, { type: "load_display_blocks", convId, reqId: "limited", ranges: singles, maxBytes: 5_000 });
    expect(limited.truncated).toBe(true);
    expect(limited.ranges.length).toBeGreaterThan(0);
    expect(limited.ranges.length).toBeLessThan(10);
    expect(JSON.stringify(limited.ranges).length).toBeLessThan(2 * 5_000);
    expect(limited.ranges[0]).toMatchObject({ start: firstCall, blocks: [{ toolCallId: "call-0" }] });
    const [tiny] = await run(capable, { type: "load_display_blocks", convId, reqId: "tiny", ranges: singles, maxBytes: 1 });
    expect(tiny.ranges).toHaveLength(1);
    const [badLimit] = await run(capable, { type: "load_display_blocks", convId, reqId: "bad-limit", ranges: singles, maxBytes: 0 });
    expect(badLimit).toMatchObject({ type: "error", reqId: "bad-limit" });
  });

  test("defers tool-result bodies until the client explicitly loads them", async () => {
    const convId = mkId("compact-tool-results");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    conv.messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: "call-1", name: "bash", input: { command: "pwd" } }],
      metadata: null,
    }, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call-1", content: "large result body", is_error: false }],
      metadata: null,
    });

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({ capabilities: new Set<string>() } as never, { type: "load_conversation", convId, turns: 5 });

    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      toolOutputsIncluded: false,
      entries: [{
        type: "ai",
        blocks: [
          { type: "tool_call", toolCallId: "call-1" },
          { type: "tool_result", toolCallId: "call-1", output: "" },
        ],
      }],
    });
  });

  test("loads only the tool-result bodies selected by the client", async () => {
    const convId = mkId("selected-tool-results");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    conv.messages.push({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call-1", content: "off-screen body", is_error: false },
        { type: "tool_result", tool_use_id: "call-2", content: "visible body", is_error: false },
      ],
      metadata: null,
    });

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, {
      type: "load_tool_outputs",
      convId,
      toolCallIds: ["call-2"],
    });

    expect(sent).toEqual([{
      type: "tool_outputs_loaded",
      reqId: undefined,
      convId,
      outputs: [{ toolCallId: "call-2", outputRef: "0.1", output: "visible body" }],
    }]);
  });

  test("includes the live assistant snapshot in conversation_loaded and still sends streaming_started for catch-up", async () => {
    const convId = mkId("live-window");
    create(convId, "openai", "gpt-5.4");
    const conv = get(convId)!;
    conv.messages.push({ role: "user", content: "hi", metadata: null });

    setActiveJob(convId, new AbortController(), 1);
    initStreamingState(convId);
    replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "partial tail" }]);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    expect(sent.map((event) => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      pendingAI: {
        blocks: [{ type: "text", text: "partial tail" }],
        metadata: { startedAt: 1, endedAt: null, model: "gpt-5.4", tokens: 0 },
      },
    });
    expect(sent[1]).toMatchObject({
      type: "streaming_started",
      startedAt: 1,
      blocks: [{ type: "text", text: "partial tail" }],
      tokens: 0,
    });
  });

  test("pages durable history while streaming and catches up with only the latest pending tail", async () => {
    const convId = mkId("paged-live-window");
    create(convId, "openai", "gpt-5.4");
    const history = [];
    for (let turn = 1; turn <= 8; turn++) {
      history.push(
        { role: "user" as const, content: `u${turn}`, metadata: null },
        { role: "assistant" as const, content: `a${turn}`, metadata: null },
      );
    }
    history.push({ role: "user" as const, content: "live prompt", metadata: null });
    appendMessages(convId, history);

    setActiveJob(convId, new AbortController(), 100);
    initStreamingState(convId);
    setStreamingCommittedMessageCount(convId, get(convId)!.messages.length);
    replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "initial partial" }]);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => {
        sent.push(event);
        if (event.type === "conversation_loaded") {
          // Simulate a provider chunk arriving between the durable page read and
          // subscription. The follow-up event must contain only this pending tail.
          replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "newer partial" }]);
        }
      }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);
    const client = { capabilities: new Set<string>() };

    await handle(client as never, { type: "load_conversation", convId, turns: 2 });

    expect(sent.map(event => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect((sent[0].entries as Array<{ type: string; text?: string }>)
      .filter(entry => entry.type === "user").map(entry => entry.text))
      .toEqual(["u8", "live prompt"]);
    expect(sent[0]).toMatchObject({
      historyStartIndex: 14,
      historyTotalEntries: 17,
      hasOlderHistory: true,
      pendingAI: { blocks: [{ type: "text", text: "initial partial" }] },
    });
    expect(sent[1]).toMatchObject({
      type: "streaming_started",
      snapshotKind: "catchup",
      blocks: [{ type: "text", text: "newer partial" }],
    });
    expect(sent[1]).not.toHaveProperty("entries");

    const beforeEntryIndex = sent[0].historyStartIndex as number;
    sent.length = 0;
    await handle(client as never, {
      type: "load_conversation_history",
      convId,
      beforeEntryIndex,
      turns: 2,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "conversation_history_loaded",
      historyStartIndex: 10,
      historyEndIndex: 14,
      historyTotalEntries: 17,
      hasOlderHistory: true,
    });
    expect((sent[0].entries as Array<{ type: string; text?: string }>)
      .filter(entry => entry.type === "user").map(entry => entry.text))
      .toEqual(["u6", "u7"]);
  });

  test("late-join snapshots keep completed active-turn rounds canonical before the next tail starts", async () => {
    const convId = mkId("round-boundary");
    create(convId, "openai", "gpt-5.4");
    appendMessages(convId, [
      { role: "user", content: "hi", metadata: null },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "bash", input: { command: "pwd" } }],
        metadata: null,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "/tmp", is_error: false }],
        metadata: null,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "done with the tool round" }],
        metadata: null,
      },
    ]);
    setActiveJob(convId, new AbortController(), 100);
    initStreamingState(convId);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    expect(sent.map((event) => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "hi" },
        {
          type: "ai",
          blocks: [
            { type: "tool_call", toolCallId: "call-1", toolName: "bash", summary: "pwd" },
            { type: "tool_result", toolCallId: "call-1", toolName: "", output: "", isError: false },
            { type: "text", text: "done with the tool round" },
          ],
        },
      ],
      pendingAI: {
        blocks: [],
        metadata: { startedAt: 100, endedAt: null, model: "gpt-5.4", tokens: 0 },
      },
    });
    expect(sent[1]).toMatchObject({
      type: "streaming_started",
      startedAt: 100,
      blocks: [],
      tokens: 0,
    });
  });

  test("late-join snapshots keep text streamed after a tool-round boundary", async () => {
    const convId = mkId("post-round-text");
    create(convId, "openai", "gpt-5.4");
    appendMessages(convId, [
      { role: "user", content: "make a game", metadata: null },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "bash", input: { command: "cc --version" } }],
        metadata: null,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "cc ok", is_error: false }],
        metadata: null,
      },
    ]);
    setActiveJob(convId, new AbortController(), 100);
    initStreamingState(convId);
    // Mirrors orchestrator.onRoundComplete(): the completed tool round is
    // canonical and the next API round starts with fresh pending text.
    clearCurrentStreamingBlocks(convId);
    appendToStreamingBlock(convId, "text", "Planning an ncurses game after the compiler check.");

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "make a game" },
        {
          type: "ai",
          blocks: [
            { type: "tool_call", toolCallId: "call-1", toolName: "bash", summary: "cc --version" },
            { type: "tool_result", toolCallId: "call-1", output: "", isError: false },
          ],
        },
      ],
      pendingAI: {
        blocks: [{ type: "text", text: "Planning an ncurses game after the compiler check." }],
      },
    });
    expect(sent[1]).toMatchObject({
      type: "streaming_started",
      blocks: [{ type: "text", text: "Planning an ncurses game after the compiler check." }],
    });
  });

  test("includes the live replay snapshot even when persisted history already ends in assistant/system messages", async () => {
    const convId = mkId("replay-window");
    create(convId, "openai", "gpt-5.4");
    appendMessages(convId, [
      { role: "user", content: "hi", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "partial old reply" }],
        metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 },
      },
      { role: "system", content: "✗ Interrupted", metadata: null },
    ]);

    setActiveJob(convId, new AbortController(), 100);
    initStreamingState(convId);
    appendMessages(convId, [{
      role: "assistant",
      content: [{ type: "tool_use", id: "call-1", name: "bash", input: { command: "pwd" } }],
      metadata: null,
    }]);
    replaceCurrentStreamingBlocks(convId, [{ type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false }]);

    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    await handle({} as never, { type: "load_conversation", convId });

    expect(sent.map((event) => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect(sent[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "hi" },
        {
          type: "ai",
          blocks: [{ type: "text", text: "partial old reply" }],
          metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 },
        },
        { type: "system", text: "✗ Interrupted", color: "error" },
        {
          type: "ai",
          blocks: [{ type: "tool_call", toolCallId: "call-1", toolName: "bash", summary: "pwd" }],
        },
      ],
      pendingAI: {
        blocks: [{ type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false }],
        metadata: { startedAt: 100, endedAt: null, model: "gpt-5.4", tokens: 0 },
      },
    });
    expect(sent[1]).toMatchObject({
      type: "streaming_started",
      startedAt: 100,
      blocks: [{ type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false }],
      tokens: 0,
    });
  });

  test("repeated replay refocuses keep the latest in-progress assistant tail", async () => {
    const convId = mkId("replay-refocus");
    const otherConvId = mkId("other-conv");
    create(convId, "openai", "gpt-5.4");
    create(otherConvId, "openai", "gpt-5.4");
    appendMessages(convId, [
      { role: "user", content: "hi", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "partial old reply" }],
        metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 },
      },
      { role: "system", content: "✗ Interrupted", metadata: null },
    ]);

    setActiveJob(convId, new AbortController(), 100);
    initStreamingState(convId);
    appendMessages(convId, [{
      role: "assistant",
      content: [{ type: "tool_use", id: "call-1", name: "bash", input: { command: "pwd" } }],
      metadata: null,
    }]);
    replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "hello" }]);

    let sentNow: Array<Record<string, unknown>> = [];
    const server = {
      sendTo(_client: unknown, event: Record<string, unknown>) { sentNow.push(event); },
      broadcast: mock(() => {}),
      sendToSubscribers: mock(() => {}),
      sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}),
      unsubscribe: mock(() => {}),
      hasSubscribers: mock(() => false),
    };
    const handle = createHandler(server as never);

    const sentA1: Array<Record<string, unknown>> = [];
    sentNow = sentA1;
    await handle({} as never, { type: "load_conversation", convId });

    const sentB: Array<Record<string, unknown>> = [];
    sentNow = sentB;
    await handle({} as never, { type: "load_conversation", convId: otherConvId });

    replaceCurrentStreamingBlocks(convId, [{ type: "text", text: "hello world" }]);

    const sentA2: Array<Record<string, unknown>> = [];
    sentNow = sentA2;
    await handle({} as never, { type: "load_conversation", convId });

    expect(sentA1.map((event) => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect(sentA1[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "hi" },
        {
          type: "ai",
          blocks: [{ type: "text", text: "partial old reply" }],
          metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 },
        },
        { type: "system", text: "✗ Interrupted", color: "error" },
        {
          type: "ai",
          blocks: [{ type: "tool_call", toolCallId: "call-1", toolName: "bash", summary: "pwd" }],
        },
      ],
      pendingAI: {
        blocks: [{ type: "text", text: "hello" }],
        metadata: { startedAt: 100, endedAt: null, model: "gpt-5.4", tokens: 0 },
      },
    });

    expect(sentB.map((event) => event.type)).toEqual(["conversation_loaded"]);

    expect(sentA2.map((event) => event.type)).toEqual(["conversation_loaded", "streaming_started"]);
    expect(sentA2[0]).toMatchObject({
      type: "conversation_loaded",
      entries: [
        { type: "user", text: "hi" },
        {
          type: "ai",
          blocks: [{ type: "text", text: "partial old reply" }],
        },
        { type: "system", text: "✗ Interrupted", color: "error" },
        {
          type: "ai",
          blocks: [{ type: "tool_call", toolCallId: "call-1", toolName: "bash", summary: "pwd" }],
        },
      ],
      pendingAI: {
        blocks: [{ type: "text", text: "hello world" }],
        metadata: { startedAt: 100, endedAt: null, model: "gpt-5.4", tokens: 0 },
      },
    });
    expect(sentA2[1]).toMatchObject({
      type: "streaming_started",
      startedAt: 100,
      blocks: [{ type: "text", text: "hello world" }],
      tokens: 0,
    });
  });
});

describe("handler per-conversation command order", () => {
  beforeEach(() => { orchestrateSendMessage.mockClear(); cleanupIds(); });
  afterEach(cleanupIds);

  function fixture() {
    const sent: Array<Record<string, unknown>> = [];
    const server = {
      sendTo: mock((_client: unknown, event: Record<string, unknown>) => { sent.push(event); }),
      broadcast: mock(() => {}), sendToSubscribers: mock(() => {}), sendToSubscribersExcept: mock(() => {}),
      subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
    };
    return { sent, handle: createHandler(server as never) };
  }

  test("an inline model switch takes effect before the message sent right after it", async () => {
    const convId = mkId("ordered-switch");
    create(convId, "openai", "gpt-6.1-sol", "ordered", "low", true);
    let admitted: Record<string, unknown> | undefined;
    orchestrateSendMessage.mockImplementationOnce(async () => {
      const conv = get(convId)!;
      admitted = { provider: conv.provider, model: conv.model, effort: conv.effort, fastMode: conv.fastMode };
      return makeAssistantOutcome();
    });
    const { sent, handle } = fixture();
    // The socket reader dispatches every line of a chunk without awaiting the
    // previous command, exactly like a TUI's inline /model burst over SSH.
    await Promise.all([
      handle({} as never, { type: "set_model", convId, provider: "deepseek", model: "deepseek-v4-pro" }),
      handle({} as never, { type: "set_effort", convId, effort: "max" }),
      handle({} as never, { type: "set_fast_mode", convId, enabled: false }),
      handle({} as never, { type: "send_message", convId, text: "hello", startedAt: Date.now() }),
    ]);
    expect(sent.filter(event => event.type === "error")).toEqual([]);
    expect(admitted).toEqual({ provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false });
  });

  test("a message with no earlier pending command is admitted synchronously", async () => {
    const convId = mkId("ordered-direct");
    create(convId, "openai", "gpt-6.1-sol", "ordered");
    const { handle } = fixture();
    const pending = handle({} as never, { type: "send_message", convId, text: "hello", startedAt: Date.now() });
    expect(orchestrateSendMessage).toHaveBeenCalledTimes(1);
    await pending;
  });
});
