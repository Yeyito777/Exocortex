import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifyAssistantTurnEnded } from "./conversation-lifecycle";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import type { Command, Event } from "./protocol";

// Sessions, reconnect grace, route preferences and the graceful-restart
// handover of the app API (docs/app-api.md). Turns are simulated: the tests
// report their ends as the orchestrator does.
// A send to a conversation in `running` stays running until the test releases it.
const running = new Map<string, () => void>();
mock.module("./orchestrator", () => ({
  orchestrateSendMessage: mock(async (_server: unknown, _client: unknown, _reqId: unknown, convId: string) => {
    if (running.has(convId)) await new Promise<void>(resolve => running.set(convId, resolve));
    return { ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() };
  }),
  orchestrateReplayConversation: mock(async () => ({ ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() })),
  orchestrateCompactConversation: mock(async () => ({ ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() })),
  orchestrateGoalCycle: mock(async () => {}),
}));

const { createHandler } = await import("./handler");
const convStore = await import("./conversations");
const registry = await import("./app-registry");
const appApi = await import("./app-api");
const workspaces = await import("./app-workspaces");
const accountPool = await import("./providers/anthropic/account-pool");
const persistence = await import("./persistence");
const attachments = await import("./attachments");
const { rememberSentImages, resolveImageForPreview } = await import("./image-requests");

interface FakeClient {
  id: string;
  socket: { destroyed: boolean };
  subscriptions: Set<string>;
  capabilities: Set<string>;
  app?: { name: string };
  events: Event[];
}

let scratch: string;
let clientCounter = 0;
const created: string[] = [];
let closeListener: ((client: FakeClient) => void) | null = null;

function fakeClient(): FakeClient {
  return { id: `sc${++clientCounter}`, socket: { destroyed: false }, subscriptions: new Set(), capabilities: new Set(), events: [] };
}

const server = {
  sendTo: (client: FakeClient, event: Event) => { client.events.push(event); return 0; },
  broadcast: () => {},
  broadcastExcept: () => {},
  sendToSubscribers: () => {},
  sendToSubscribersExcept: () => {},
  subscribe: (client: FakeClient, convId: string) => { client.subscriptions.add(convId); },
  unsubscribe: (client: FakeClient, convId: string) => { client.subscriptions.delete(convId); },
  hasSubscribers: () => false,
  setHiddenConversationFilter: () => {},
  onClientClosed: (listener: (client: FakeClient) => void) => { closeListener = listener; return () => { closeListener = null; }; },
  broadcastSidebarStatePatched: () => {},
  broadcastSidebarItemsReordered: () => {},
};
let handle: ReturnType<typeof createHandler>;

async function run(client: FakeClient, command: Record<string, unknown>): Promise<Event[]> {
  const before = client.events.length;
  await handle(client as never, command as unknown as Command);
  return client.events.slice(before);
}

type Welcome = Extract<Event, { type: "app_welcome" }>;

async function asApp(app: Record<string, unknown> = {}, client = fakeClient()): Promise<{ client: FakeClient; welcome: Welcome }> {
  const [welcome] = await run(client, { type: "client_capabilities", reqId: "w", capabilities: [], app: { name: "demo", ...app } });
  expect(welcome).toMatchObject({ type: "app_welcome", reqId: "w" });
  return { client, welcome: welcome as Welcome };
}

async function createApp(client: FakeClient, fields: Record<string, unknown>): Promise<string> {
  const [answer] = await run(client, { type: "new_conversation", reqId: "c", provider: "openai", model: "gpt-5.4", ...fields });
  expect(answer?.type).toBe("conversation_created");
  const convId = (answer as { convId: string }).convId;
  created.push(convId);
  return convId;
}

function disconnect(client: FakeClient): void {
  client.socket.destroyed = true;
  closeListener!(client);
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
}

function endTurn(convId: string, startedAt: number, extra: Record<string, unknown> = {}): void {
  notifyAssistantTurnEnded({ convId, promptStartedAt: startedAt, ok: true, blocks: [{ type: "text", text: "Done." }], tokens: 3, durationMs: 4, manualCompaction: false, ...extra });
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "exocortex-app-sessions-test-"));
  registry.setAppRegistryPathForTests(join(scratch, "app-conversations.json"));
  workspaces.setAppWorkspaceRootsForTests({ ephemeral: join(scratch, "ephemeral"), claudeConfig: join(scratch, "claude") });
  accountPool.setAssignmentsFileForTests(join(scratch, "accounts.json"));
  handle = createHandler(server as never);
});

afterAll(async () => {
  await handle.stop();
  resetDaemonShutdownModeForTest();
  registry.setAppRegistryPathForTests(null);
  workspaces.setAppWorkspaceRootsForTests({ ephemeral: null, claudeConfig: null });
  accountPool.setAssignmentsFileForTests(null);
  rmSync(scratch, { recursive: true, force: true });
});

afterEach(async () => {
  for (const convId of created.splice(0)) {
    if (registry.isAppConversation(convId)) await appApi.endAppConversation(convId, "deleted");
    else if (convStore.hasConversation(convId)) convStore.remove(convId);
  }
});

test("expiry protects an older daemon's edited report before purging its queue", async () => {
  const notices = await import("./subagent-notifications");
  const disk = await import("./disk-queue");
  const { client } = await asApp();
  const convId = await createApp(client, { lifetime: "temporary", idleTtlMs: 60_000 });
  const child = convStore.generateId();
  const report = notices.beginPendingSubagentNotification({ convId }, child, "Task", 1, null);
  notices.settlePendingSubagentNotifications(child, { ok: true, blocks: [{ type: "text", text: "Private work log." }] });
  await notices.pendingSubagentNotificationsStored();
  const entry = await convStore.pushQueuedMessage(convId, "Edited report.", "message-end", undefined, null, report.id);
  registry.getAppRecord(convId)!.lastActivityAt = Date.now() - 120_000;
  const settle = disk.diskSettled;
  const receipt = spyOn(disk, "diskSettled").mockImplementationOnce(async () => { throw new Error("receipt refused"); });
  try {
    expect(await appApi.sweepExpiredAppConversations()).not.toContain(convId);
    expect(convStore.hasConversation(convId)).toBe(true);
    expect(convStore.getQueuedMessageById(entry.id)?.text).toBe("Edited report.");
    let protectedId: string | undefined;
    receipt.mockImplementationOnce(async (...args) => {
      await settle(...args);
      protectedId = notices.listPendingSubagentNotifications({ childConvId: child })[0]?.editedQueueId;
    });
    expect(await appApi.sweepExpiredAppConversations()).toContain(convId);
    expect(protectedId).toBe(entry.id);
    await notices.pendingSubagentNotificationsStored();
    expect(notices.listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
    expect(convStore.getQueuedMessageById(entry.id)).toBeUndefined();
  } finally {
    receipt.mockRestore();
    notices.acknowledgeSubagentNotification(report.id);
  }
});

describe("several clients on one conversation", () => {
  const owner = (convId: string) => appApi.appConversationOwner(convId);

  test("join follows it without taking it, own takes it when the turn starts", async () => {
    const a = await asApp();
    const b = await asApp();
    const convId = await createApp(a.client, { lifetime: "temporary", title: "Shared" });
    expect(owner(convId)).toBe(a.client as never);

    const [joined] = await run(b.client, { type: "attach_app_conversation", reqId: "j", convId, join: true });
    expect(joined).toMatchObject({ type: "app_conversation_attached", reqId: "j", convId });
    expect(owner(convId)).toBe(a.client as never);
    expect(b.client.subscriptions.has(convId)).toBe(true);

    await run(b.client, { type: "send_message", reqId: "s", convId, text: "hi", startedAt: 1000, own: true });
    expect(owner(convId)).toBe(b.client as never);
    // Without own it stays where it is.
    await run(a.client, { type: "send_message", reqId: "s", convId, text: "hi", startedAt: 2000 });
    expect(owner(convId)).toBe(b.client as never);
  });

  test("a send while a turn runs moves nothing: its tool calls stay where they are", async () => {
    const a = await asApp();
    const b = await asApp();
    const convId = await createApp(a.client, { lifetime: "temporary" });
    await run(b.client, { type: "attach_app_conversation", reqId: "j", convId, join: true });
    const admitted = convStore.tryBeginStreamHandoff(convId);
    expect(admitted).toBeDefined();
    try {
      await run(b.client, { type: "send_message", reqId: "s", convId, text: "hi", startedAt: 3000, own: true });
      expect(owner(convId)).toBe(a.client as never);
    } finally {
      convStore.clearStreamHandoff(convId);
    }
  });

  test("another client's prompt in the same millisecond is its own prompt, not a resend", async () => {
    const a = await asApp();
    const b = await asApp();
    const convId = await createApp(a.client, { lifetime: "temporary" });
    await run(b.client, { type: "attach_app_conversation", reqId: "j", convId, join: true });
    await run(a.client, { type: "send_message", reqId: "s1", convId, text: "one", startedAt: 5000, own: true });
    expect(appApi.appTurnSentByAnother(convId, 5000, a.client as never)).toBe(false);
    expect(appApi.appTurnSentByAnother(convId, 5000, b.client as never)).toBe(true);
    expect(appApi.appTurnSentByAnother(convId, 5001, b.client as never)).toBe(false);
  });

  test("everyone who joined hears each turn's result, and only once", async () => {
    const a = await asApp();
    const b = await asApp();
    const c = await asApp();
    const convId = await createApp(a.client, { lifetime: "temporary" });
    await run(b.client, { type: "attach_app_conversation", reqId: "j", convId, join: true });
    await run(a.client, { type: "attach_app_conversation", reqId: "j", convId, join: true }); // the owner too
    const results = (client: FakeClient) => client.events.filter(event => event.type === "turn_result");
    running.set(convId, () => {});
    const send = run(a.client, { type: "send_message", reqId: "s", convId, text: "hi", startedAt: 4000, awaitResult: true, own: true });
    await until(() => running.get(convId) !== undefined && a.client.subscriptions.has(convId));
    endTurn(convId, 4000);
    await until(() => results(b.client).length === 1);
    running.get(convId)!();
    running.delete(convId);
    await send;
    expect(results(a.client)).toHaveLength(1);
    expect(results(a.client)[0]).toMatchObject({ reqId: "s", turnId: "4000" });
    expect(results(b.client)[0]).toMatchObject({ convId, turnId: "4000" });
    expect((results(b.client)[0] as { reqId?: string }).reqId).toBeUndefined();
    expect(results(c.client)).toHaveLength(0);
  });

  test("the app's other connections hear of a new conversation, never of an ephemeral one", async () => {
    const a = await asApp();
    const b = await asApp();
    const other = await asApp({ name: "other" });
    const heard = (client: FakeClient) => client.events.filter(event => event.type === "app_conversation_created");
    const convId = await createApp(a.client, { lifetime: "temporary", cwd: scratch });
    expect(heard(a.client)).toHaveLength(0);
    expect(heard(other.client)).toHaveLength(0);
    expect(heard(b.client)).toHaveLength(1);
    expect(heard(b.client)[0]).toMatchObject({ conversation: { convId, app: "demo", cwd: scratch, lifetime: "temporary" } });
    await createApp(a.client, { lifetime: "ephemeral" });
    expect(heard(b.client)).toHaveLength(1);
  });

  test("the conversation's end reaches who joined", async () => {
    const a = await asApp();
    const b = await asApp();
    const convId = await createApp(a.client, { lifetime: "temporary", idleTtlMs: 60_000 });
    await run(b.client, { type: "attach_app_conversation", reqId: "j", convId, join: true });
    await run(a.client, { type: "delete_conversation", reqId: "d", convId });
    expect(registry.getAppRecord(convId)).toBeUndefined();
    const [refused] = await run(b.client, { type: "attach_app_conversation", reqId: "j2", convId, join: true });
    expect(refused).toMatchObject({ type: "error", reqId: "j2" });
  });
});

describe("sessions", () => {
  test("app_welcome hands out a session; a bad token or grace is refused", async () => {
    const { welcome } = await asApp();
    expect(welcome.session).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(welcome).toMatchObject({ resumed: false, conversations: [], reconnectGraceMs: 120_000 });
    const client = fakeClient();
    expect(await run(client, { type: "client_capabilities", reqId: "b", capabilities: [], app: { name: "demo", session: "short" } }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "b", message: expect.stringMatching(/app.session/) })]);
    expect(await run(client, { type: "client_capabilities", reqId: "g", capabilities: [], app: { name: "demo", reconnectGraceMs: -1 } }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "g", message: expect.stringMatching(/reconnectGraceMs/) })]);
    expect(await run(client, { type: "client_capabilities", reqId: "o", capabilities: [], app: { name: "other", session: welcome.session } }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "o", message: expect.stringMatching(/belongs to app demo/) })]);
  });

  test("a session back within its grace takes its conversations back, with the turn results it missed", async () => {
    const { client, welcome } = await asApp({ reconnectGraceMs: 60_000 });
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const temporary = await createApp(client, { lifetime: "temporary" });
    disconnect(client);
    await Bun.sleep(10);
    expect(registry.isAppConversation(ephemeral)).toBe(true);
    expect(appApi.appConversationOwner(ephemeral)).toBeNull();
    endTurn(ephemeral, 1111);
    const back = fakeClient();
    const { welcome: again } = await asApp({ session: welcome.session, reconnectGraceMs: 60_000 }, back);
    expect(again).toMatchObject({ session: welcome.session, resumed: true });
    expect(again.conversations).toEqual(expect.arrayContaining([ephemeral, temporary]));
    // The missed result follows the welcome.
    expect(back.events.at(-1)).toMatchObject({ type: "turn_result", convId: ephemeral, turnId: "1111", text: "Done." });
    expect(appApi.appConversationOwner(ephemeral)).toBe(back as never);
    expect(back.subscriptions.has(ephemeral) && back.subscriptions.has(temporary)).toBe(true);
    // Attaching again is harmless.
    expect(await run(back, { type: "attach_app_conversation", reqId: "a", convId: ephemeral }))
      .toEqual([expect.objectContaining({ type: "app_conversation_attached", convId: ephemeral, conversation: expect.objectContaining({ ownerConnected: true }) })]);
  });

  test("a reconnect welcomes the new client and replays a pending tool only once across reattach", async () => {
    const { appToolBroker } = await import("./app-tools");
    const { client, welcome } = await asApp();
    const convId = await createApp(client, { lifetime: "ephemeral" });
    const result = appToolBroker.call(convId, "pending", "lookup", {});
    expect(client.events.filter(event => event.type === "app_tool_call")).toHaveLength(1);
    disconnect(client);
    const back = fakeClient();
    await run(back, { type: "client_capabilities", reqId: "resume", capabilities: [], app: { name: "demo", session: welcome.session } });
    await run(back, { type: "attach_app_conversation", reqId: "again", convId });
    expect(back.events.map(event => event.type)).toEqual(["app_welcome", "app_tool_call", "app_conversation_attached"]);
    await run(back, { type: "app_tool_result", convId, callId: "pending", output: "answer" });
    expect(await result).toMatchObject({ output: "answer", isError: false });
  });

  test("an attach still saving tools cannot reclaim pending calls after takeover", async () => {
    const { appToolBroker } = await import("./app-tools");
    const { client, welcome } = await asApp();
    const convId = await createApp(client, { lifetime: "temporary" });
    const result = appToolBroker.call(convId, "pending", "lookup", {});
    const attaching = run(client, { type: "attach_app_conversation", reqId: "saving", convId, tools: { app: [] } });
    const { client: back } = await asApp({ session: welcome.session });
    expect(await attaching).toContainEqual(expect.objectContaining({ type: "error", reqId: "saving" }));
    const calls = (to: FakeClient) => to.events.filter(event => event.type === "app_tool_call").length;
    expect([calls(client), calls(back)]).toEqual([1, 1]);
    expect(appApi.appConversationOwner(convId)).toBe(back as never);
    await run(back, { type: "app_tool_result", convId, callId: "pending", output: "answer" });
    expect(await result).toMatchObject({ output: "answer", isError: false });
  });

  test("a session that does not come back in time loses its ephemeral conversations, not the others", async () => {
    const { client, welcome } = await asApp({ reconnectGraceMs: 30 });
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const temporary = await createApp(client, { lifetime: "temporary" });
    const workspace = registry.getAppRecord(ephemeral)!.ephemeralWorkspace!;
    disconnect(client);
    expect(registry.isAppConversation(ephemeral)).toBe(true);
    await until(() => !registry.isAppConversation(ephemeral));
    expect(existsSync(workspace)).toBe(false);
    expect(registry.isAppConversation(temporary)).toBe(true);
    const { welcome: late } = await asApp({ session: welcome.session });
    expect(late).toMatchObject({ resumed: false, conversations: [] });
  });

  test("end_app_session ends its ephemeral conversations at once", async () => {
    const { client } = await asApp();
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const temporary = await createApp(client, { lifetime: "temporary" });
    const events = await run(client, { type: "end_app_session", reqId: "e" });
    expect(events).toContainEqual({ type: "app_session_ended", reqId: "e", ended: [ephemeral] });
    expect(registry.isAppConversation(ephemeral)).toBe(false);
    expect(registry.isAppConversation(temporary)).toBe(true);
    expect(appApi.appConversationOwner(temporary)).toBeNull();
  });

  test("a second connection on the same session takes it over", async () => {
    const { client, welcome } = await asApp();
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const { client: other } = await asApp({ session: welcome.session });
    expect(appApi.appConversationOwner(ephemeral)).toBe(other as never);
    // The first connection closing later does not disturb the new owner.
    disconnect(client);
    await Bun.sleep(10);
    expect(appApi.appConversationOwner(ephemeral)).toBe(other as never);
  });
});

describe("resending after a reconnect", () => {
  test("a prompt sent again (same startedAt) waits for its turn or gets its result, and never runs twice", async () => {
    const { setActiveJob, clearActiveJob } = await import("./streaming");
    const { client } = await asApp();
    const convId = await createApp(client, { lifetime: "temporary" });
    const prompt = (startedAt: number) => convStore.appendMessages(convId, [{ role: "user", content: "hi", metadata: { startedAt, endedAt: startedAt, model: "gpt-5.4", tokens: 0 } }]);
    prompt(5001);
    endTurn(convId, 5001);
    expect(await run(client, { type: "send_message", reqId: "again", convId, text: "hi", startedAt: 5001, awaitResult: true }))
      .toEqual([expect.objectContaining({ type: "turn_result", reqId: "again", turnId: "5001", text: "Done." })]);
    prompt(5002);
    setActiveJob(convId, new AbortController(), Date.now());
    expect(await run(client, { type: "send_message", reqId: "running", convId, text: "hi", startedAt: 5002, awaitResult: true })).toEqual([]);
    clearActiveJob(convId);
    endTurn(convId, 5002);
    expect(client.events.filter(event => event.type === "turn_result" && (event as { reqId?: string }).reqId === "running")).toHaveLength(1);
    prompt(5003);
    expect(await run(client, { type: "send_message", reqId: "lost", convId, text: "hi", startedAt: 5003, awaitResult: true }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "lost", message: expect.stringMatching(/sent before/) })]);
  });

  test("a temporary conversation does not rerun a prompt when its session token returns after grace", async () => {
    const { client, welcome } = await asApp({ reconnectGraceMs: 0 });
    const convId = await createApp(client, { lifetime: "temporary" });
    const command = { type: "send_message", reqId: "first", convId, text: "Synthetic", startedAt: 6001, awaitResult: true };
    await run(client, command);
    // The prompt is stored but the result arrives after the socket closes.
    convStore.appendMessages(convId, [{ role: "user", content: command.text, metadata: { startedAt: 6001, endedAt: 6001, model: "gpt-5.4", tokens: 0 } }]);
    disconnect(client);
    endTurn(convId, 6001);
    const back = await asApp({ session: welcome.session });
    expect(back.welcome.resumed).toBe(false);
    await run(back.client, { type: "attach_app_conversation", convId });
    const replay = await run(back.client, { ...command, reqId: "replay" });
    const { orchestrateSendMessage } = await import("./orchestrator");
    expect((orchestrateSendMessage as ReturnType<typeof mock>).mock.calls.filter(call => call[3] === convId)).toHaveLength(1);
    expect(replay).toEqual([expect.objectContaining({ type: "turn_result", reqId: "replay", turnId: "6001", text: "Done." })]);
  });

  test.each(["during", "after"] as const)("a replacement replays a temporary app_run %s the original create", async timing => {
    const { orchestrateSendMessage } = await import("./orchestrator");
    const { client, welcome } = await asApp();
    const convId = convStore.generateId();
    created.push(convId);
    const starts = () => (orchestrateSendMessage as ReturnType<typeof mock>).mock.calls.filter(call => call[3] === convId).length;
    const command = { type: "app_run", reqId: "first", convId, prompt: "Synthetic", lifetime: "temporary", startedAt: 6501, provider: "openai", model: "gpt-5.4" };
    const creating = run(client, command);
    expect(registry.isAppConversation(convId)).toBe(true);
    expect(convStore.hasConversation(convId)).toBe(false);
    const back = await asApp({ session: welcome.session });
    if (timing === "after") {
      await creating;
      expect(convStore.hasConversation(convId)).toBe(true);
      expect(starts()).toBe(0);
    } else {
      expect(convStore.hasConversation(convId)).toBe(false);
    }
    const [original, replay] = await Promise.all([creating, run(back.client, command)]);
    expect(starts()).toBe(1);
    expect(original).toContainEqual(expect.objectContaining({ type: "error", reqId: "first" }));
    expect(replay).toContainEqual(expect.objectContaining({ type: "app_conversation_attached", convId }));
    expect(replay.some(event => event.type === "error")).toBe(false);
    expect(appApi.appConversationOwner(convId)).toBe(back.client as never);
  });

  test("an app_run sent again with its own convId carries on with that conversation", async () => {
    const { client } = await asApp();
    const convId = `${Date.now()}-rerun1`;
    created.push(convId);
    const { setActiveJob, clearActiveJob } = await import("./streaming");
    running.set(convId, () => {});
    void run(client, { type: "app_run", reqId: "r1", convId, prompt: "Hi.", startedAt: 7001, provider: "openai", model: "gpt-5.4" });
    await until(() => client.events.some(event => event.type === "conversation_created" && event.convId === convId));
    // As the orchestrator would: the prompt is stored and its turn runs.
    convStore.appendMessages(convId, [{ role: "user", content: "Hi.", metadata: { startedAt: 7001, endedAt: 7001, model: "gpt-5.4", tokens: 0 } }]);
    setActiveJob(convId, new AbortController(), Date.now());
    const again = await run(fakeClient(), { type: "app_run", reqId: "r2", convId, prompt: "Hi.", provider: "openai", model: "gpt-5.4", app: "demo" });
    // Another connection without the session cannot take an ephemeral run.
    expect(again).toEqual([expect.objectContaining({ type: "error", reqId: "r2", message: expect.stringMatching(/ephemeral/) })]);
    const mine = await run(client, { type: "app_run", reqId: "r3", convId, prompt: "Hi.", startedAt: 7001, provider: "openai", model: "gpt-5.4" });
    expect(mine.some(event => event.type === "conversation_created")).toBe(false);
    expect(mine[0]).toMatchObject({ type: "app_conversation_attached", reqId: "r3", convId });
    expect(registry.getAppRecord(convId)?.endAfterTurn).toBe(true);
    // The turn ends: the resent run gets its result, and the conversation goes.
    clearActiveJob(convId);
    endTurn(convId, 7001);
    expect(client.events).toContainEqual(expect.objectContaining({ type: "turn_result", reqId: "r3", turnId: "7001" }));
    running.get(convId)!();
    running.delete(convId);
    await until(() => !registry.isAppConversation(convId));
  });
});

describe("routes", () => {
  test("route preferences are validated, kept, reported and replaceable; ordinary conversations refuse them", async () => {
    const { client } = await asApp();
    const [createdEvent] = await run(client, { type: "new_conversation", reqId: "r", provider: "openai", model: "gpt-5.4", lifetime: "temporary", route: { credits: "never", whenLimited: "error" } });
    const convId = (createdEvent as { convId: string }).convId;
    created.push(convId);
    expect(createdEvent).toMatchObject({ app: { route: { credits: "never", whenLimited: "error" } } });
    expect(registry.conversationAllowsApiCredits(convId)).toBe(false);
    expect(registry.conversationWaitsForUsageLimits(convId)).toBe(false);
    expect(await run(client, { type: "new_conversation", reqId: "x", lifetime: "temporary", route: { credits: "sometimes" } }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "x", message: expect.stringMatching(/route.credits/) })]);
    const tui = fakeClient();
    expect(await run(tui, { type: "new_conversation", reqId: "t", route: { credits: "never" } }))
      .toEqual([expect.objectContaining({ type: "error", reqId: "t", message: expect.stringMatching(/route is only for app conversations/) })]);
    const [attached] = await run(client, { type: "attach_app_conversation", reqId: "a", convId, route: { credits: "allow" } });
    expect((attached as Extract<Event, { type: "app_conversation_attached" }>).conversation.route).toBeUndefined();
    expect(registry.conversationAllowsApiCredits(convId)).toBe(true);
    // Defaults for everything else.
    expect(registry.conversationAllowsApiCredits(undefined)).toBe(true);
    expect(registry.conversationWaitsForUsageLimits("not-an-app")).toBe(true);
  });

  test("turn_result says when a turn ran on API credits or stopped at a usage limit", async () => {
    const { client } = await asApp();
    const convId = await createApp(client, { lifetime: "temporary" });
    endTurn(convId, 2222, { billing: "api-credits" });
    expect(client.events.at(-1)).toMatchObject({ type: "turn_result", turnId: "2222", billing: "api-credits", stopReason: "end_turn" });
    endTurn(convId, 3333, { ok: false, error: "✗ limited", limited: { resetAt: 1_800_000_000_000 } });
    expect(client.events.at(-1)).toMatchObject({ type: "turn_result", turnId: "3333", stopReason: "error", limited: { resetAt: 1_800_000_000_000 } });
  });
});

describe("app commands during startup", () => {
  for (const loss of ["disconnect", "takeover"] as const) {
    test(`a held app_run does not start for a stale client after ${loss}`, async () => {
      await handle.stop();
      handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
      const { client, welcome } = await asApp();
      const convId = convStore.generateId();
      created.push(convId);
      const command = { type: "app_run", reqId: "held", convId, prompt: "Synthetic", startedAt: 7001, provider: "openai", model: "gpt-5.4", keep: true };
      const held = run(client, command);
      if (loss === "disconnect") disconnect(client);
      const { client: back } = await asApp({ session: welcome.session });
      handle.startQueueDelivery();
      await held;
      const { orchestrateSendMessage } = await import("./orchestrator");
      const starts = () => (orchestrateSendMessage as ReturnType<typeof mock>).mock.calls.filter(call => call[3] === convId).length;
      expect(starts()).toBe(0);
      expect(registry.isAppConversation(convId)).toBe(false);
      expect(existsSync(join(workspaces.ephemeralWorkspaceRoot(), convId))).toBe(false);
      await run(back, command);
      expect(starts()).toBe(1);
      expect(appApi.appConversationOwner(convId)).toBe(back as never);
    });
  }

  test("a held app_run cannot migrate to a new session on the same socket", async () => {
    await handle.stop();
    handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const { client } = await asApp();
    const convId = convStore.generateId();
    created.push(convId);
    const held = run(client, { type: "app_run", reqId: "old", convId, prompt: "Synthetic", provider: "openai", model: "gpt-5.4", keep: true });
    await asApp({ name: "second" }, client);
    handle.startQueueDelivery();
    expect(await held).toContainEqual(expect.objectContaining({ type: "error", reqId: "old" }));
    expect(registry.isAppConversation(convId)).toBe(false);
  });

  test("a one-shot app_run naming its app waits before creating a workspace", async () => {
    await handle.stop();
    handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const client = fakeClient();
    const convId = convStore.generateId();
    created.push(convId);
    const held = run(client, { type: "app_run", reqId: "inline", app: "demo", convId, prompt: "Synthetic", startedAt: 7001, provider: "openai", model: "gpt-5.4", keep: true });
    const createdEarly = registry.isAppConversation(convId);
    await appApi.recoverAppConversations();
    handle.startQueueDelivery();
    await held;
    expect(createdEarly).toBe(false);
    expect(existsSync(join(workspaces.ephemeralWorkspaceRoot(), convId))).toBe(true);
    expect(appApi.appConversationOwner(convId)).toBe(client as never);
  });

  test("a disconnect while registering an ephemeral create leaves no ownerless workspace", async () => {
    const { client } = await asApp();
    const convId = convStore.generateId();
    created.push(convId);
    const creating = run(client, { type: "new_conversation", convId, lifetime: "ephemeral", provider: "openai", model: "gpt-5.4" });
    expect(registry.isAppConversation(convId)).toBe(true);
    disconnect(client);
    await creating;
    expect(registry.isAppConversation(convId)).toBe(false);
    expect(convStore.hasConversation(convId)).toBe(false);
    expect(existsSync(join(workspaces.ephemeralWorkspaceRoot(), convId))).toBe(false);
  });
});

test("a failed startup queue check stays handled until main awaits it", async () => {
  const failure = new Error("receipt read failed");
  const check = spyOn(convStore, "dropDeliveredQueueEntries").mockRejectedValueOnce(failure);
  try {
    const { apps, queueChecked } = appApi.startAppAndQueueRecovery();
    await apps;
    // main waits for other services between starting and joining the queue check.
    await new Promise<void>(done => setImmediate(done));
    await expect(queueChecked).rejects.toBe(failure);
  } finally { check.mockRestore(); }
});

test("an enqueue during startup app expiry preserves the old durable queue", async () => {
  const { client } = await asApp();
  const expiring = await createApp(client, { lifetime: "temporary", idleTtlMs: 60_000 });
  const ordinary = convStore.generateId();
  convStore.create(ordinary, "openai", "gpt-6.1-sol", "ordinary");
  created.push(ordinary);
  await convStore.allStored();
  await handle.stop();
  // The new daemon has the old queue only on disk.
  await persistence.saveQueuedMessages([{
    id: "earlier", convId: ordinary, text: "earlier", source: "daemon", timing: "message-end", createdAt: Date.now() - 5000,
  }]);
  registry.getAppRecord(expiring)!.lastActivityAt = Date.now() - 120_000;
  const paused = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const read = convStore.getAsync;
  const block = spyOn(convStore, "getAsync").mockImplementation(async id => {
    if (id === expiring) {
      entered.resolve();
      await paused.promise;
    }
    return read(id);
  });
  handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
  const { apps, queueChecked } = appApi.startAppAndQueueRecovery();
  try {
    await entered.promise;
    const reply = await run(fakeClient(), {
      type: "queue_message", reqId: "join", queueId: "later", convId: ordinary, text: "later", timing: "message-end",
    });
    expect(reply.some(event => event.type === "ack")).toBe(true);
    paused.resolve();
    await Promise.all([apps, queueChecked]);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(["earlier", "later"]);
    expect(convStore.getQueuedMessages(ordinary).map(entry => entry.text)).toEqual(["earlier", "later"]);
  } finally {
    paused.resolve();
    block.mockRestore();
    convStore.clearQueuedMessages(ordinary);
    handle.startQueueDelivery();
  }
});

describe("graceful restarts", () => {
  test("the next daemon takes over sessions and ephemeral conversations; app commands wait for recovery", async () => {
    const { client, welcome } = await asApp({ reconnectGraceMs: 60_000 });
    const ephemeral = await createApp(client, { lifetime: "ephemeral", route: { credits: "never" } });
    const temporary = await createApp(client, { lifetime: "temporary" });
    convStore.appendMessages(ephemeral, [{ role: "user", content: "remember 42", metadata: { startedAt: 5, endedAt: 5, model: "gpt-5.4", tokens: 0 } }]);
    accountPool.touchConversationAccount(ephemeral, "max2", 1234);
    const workspace = registry.getAppRecord(ephemeral)!.ephemeralWorkspace!;

    // The old daemon: a graceful restart.
    beginDaemonShutdown("restart");
    await handle.stop();
    expect(registry.isAppConversation(ephemeral)).toBe(true);
    // A turn that ends while the restart's turns settle is kept for the session.
    endTurn(temporary, 8888);
    expect(appApi.handOffAppConversations()).toBe(1);
    const file = join(workspaces.ephemeralWorkspaceRoot(), "handoff.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // What only lived in the old daemon's memory goes with it.
    convStore.purge(ephemeral);
    registry.removeAppConversationRecord(ephemeral);
    accountPool.forgetConversationAccount(ephemeral);
    resetDaemonShutdownModeForTest();

    // The new daemon: clients can connect before recovery, their commands wait.
    handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    const back = fakeClient();
    await asApp({ session: welcome.session, reconnectGraceMs: 60_000 }, back);
    const attached = run(back, { type: "attach_app_conversation", reqId: "a", convId: ephemeral });
    await appApi.recoverAppConversations();
    expect(existsSync(file)).toBe(false);
    expect(registry.getAppRecord(ephemeral)).toMatchObject({ lifetime: "ephemeral", route: { credits: "never" } });
    expect(convStore.getCached(ephemeral)!.messages.some(message => message.content === "remember 42")).toBe(true);
    expect(existsSync(workspace)).toBe(true);
    expect(accountPool.getConversationAccount(ephemeral)).toEqual({ account: "max2", lastUsedAt: 1234 });
    expect(appApi.appConversationOwner(temporary)).toBe(back as never);
    expect(back.events).toContainEqual(expect.objectContaining({ type: "turn_result", convId: temporary, turnId: "8888" }));
    expect(back.events.some(event => event.type === "app_conversation_attached")).toBe(false);
    handle.startQueueDelivery();
    await attached;
    expect(back.events.at(-1)).toMatchObject({ type: "app_conversation_attached", reqId: "a", convId: ephemeral });
  });

  test("its queued messages and instructions saved mid-turn go with it; the queue file keeps everyone else's", async () => {
    const { client, welcome } = await asApp({ reconnectGraceMs: 60_000 });
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const ordinary = convStore.create(convStore.generateId(), "openai", "gpt-5.4").id;
    created.push(ordinary);
    // Both mid-turn, so the entries wait for their turns' ends.
    const jobs = [ephemeral, ordinary].map(convId => { const job = new AbortController(); convStore.setActiveJob(convId, job, Date.now()); return [convId, job] as const; });
    const handed = await convStore.pushQueuedMessage(ephemeral, "after this turn", "message-end");
    const kept = await convStore.pushQueuedMessage(ordinary, "an ordinary entry", "message-end");
    expect(convStore.setSystemInstructions(ephemeral, "Answer in one word.")).toBe(true);
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).toEqual([kept.id]);
    expect(persistence.loadPendingConversationInstructions().has(ephemeral)).toBe(false);

    beginDaemonShutdown("restart");
    await handle.stop();
    expect(appApi.handOffAppConversations()).toBe(1);
    // The old daemon's memory goes with it.
    for (const [convId, job] of jobs) convStore.clearActiveJob(convId, job);
    // An ephemeral conversation's entries never touch the queue file, which the next daemon takes them over before loading.
    const noQueueWrites = new Error("the queue file was written");
    convStore.setMessageQueuePersistenceFailureForTest(noQueueWrites);
    convStore.purge(ephemeral);
    registry.removeAppConversationRecord(ephemeral);
    resetDaemonShutdownModeForTest();

    handle = createHandler(server as never, { holdQueueDeliveryUntilReady: true });
    await asApp({ session: welcome.session, reconnectGraceMs: 60_000 });
    try {
      const { apps, queueChecked } = appApi.startAppAndQueueRecovery();
      await Promise.all([apps, queueChecked]);
    } finally {
      convStore.setMessageQueuePersistenceFailureForTest(null);
    }
    expect(convStore.listQueuedMessages().map(entry => [entry.id, entry.convId, entry.text]))
      .toEqual([[kept.id, ordinary, "an ordinary entry"], [handed.id, ephemeral, "after this turn"]]);
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).toEqual([kept.id]);
    expect(convStore.getSystemInstructions(ephemeral)).toBe("Answer in one word.");
    expect(persistence.loadPendingConversationInstructions().has(ephemeral)).toBe(false);
    // Delivered as everyone's are once the replays have started.
    const { orchestrateSendMessage } = await import("./orchestrator");
    const delivered = () => (orchestrateSendMessage as ReturnType<typeof mock>).mock.calls.some(call => call[3] === ephemeral && call[4] === "after this turn");
    expect(delivered()).toBe(false);
    handle.startQueueDelivery();
    await until(delivered);
  });

  test("an app_run conversation handed over ends after its replayed turn", async () => {
    const { client } = await asApp();
    const convId = await createApp(client, { lifetime: "ephemeral" });
    registry.getAppRecord(convId)!.endAfterTurn = true;
    endTurn(convId, 4444);
    expect(client.events.at(-1)).toMatchObject({ type: "turn_result", turnId: "4444" });
    await until(() => !registry.isAppConversation(convId));
  });

  test("after a crash nothing is handed over: the session is unknown and ephemeral conversations are gone", async () => {
    const leftover = join(workspaces.ephemeralWorkspaceRoot(), "crashed-conv");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(leftover, { recursive: true });
    await appApi.recoverAppConversations();
    expect(existsSync(leftover)).toBe(false);
    const { welcome } = await asApp({ session: "crashed-session-token-123" });
    expect(welcome).toMatchObject({ session: "crashed-session-token-123", resumed: false, conversations: [] });
  });

  test("a stop ends ephemeral conversations instead of handing them over", async () => {
    const { client } = await asApp();
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    beginDaemonShutdown("stop");
    await appApi.shutdownAppConversations();
    expect(registry.isAppConversation(ephemeral)).toBe(false);
    expect(appApi.handOffAppConversations()).toBe(0);
    resetDaemonShutdownModeForTest();
    handle = createHandler(server as never);
  });
});

describe("what ephemeral conversations never write", () => {
  // A 1×1 PNG.
  const png = (pixel: string) => {
    const base64 = `iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk${pixel}AAAAABJRU5ErkJggg==`;
    return { mediaType: "image/png" as const, base64, sizeBytes: Buffer.from(base64, "base64").length };
  };
  const stored = (image: { base64: string }) => attachments.findStoredImage(attachments.imageIdForBytes(Buffer.from(image.base64, "base64"))) !== null;

  test("images sent, queued or previewed stay out of the image store", async () => {
    const { client } = await asApp();
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const sent = png("YPhfDwAChwGA60e6kg");
    rememberSentImages(ephemeral, [sent]);
    expect(stored(sent)).toBe(false);
    convStore.appendMessages(ephemeral, [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: sent.base64 } }], metadata: { startedAt: 7, endedAt: 7, model: "gpt-5.4", tokens: 0 } }]);
    expect(await resolveImageForPreview(attachments.imageIdForBytes(Buffer.from(sent.base64, "base64")), ephemeral)).not.toBeNull();
    expect(stored(sent)).toBe(false);
    rememberSentImages(convStore.generateId(), [sent]);
    // A preview asked for at once waits for it to be there.
    expect(await resolveImageForPreview(attachments.imageIdForBytes(Buffer.from(sent.base64, "base64")))).not.toBeNull();
    expect(stored(sent)).toBe(true);
  });

  test("a queue snapshot sent to a client holds only what it may see", async () => {
    const { client } = await asApp();
    const ephemeral = await createApp(client, { lifetime: "ephemeral" });
    const ordinary = convStore.create(convStore.generateId(), "openai", "gpt-5.4").id;
    created.push(ordinary);
    const jobs = [ephemeral, ordinary].map(convId => { const job = new AbortController(); convStore.setActiveJob(convId, job, Date.now()); return [convId, job] as const; });
    const own = await convStore.pushQueuedMessage(ephemeral, "the app's", "message-end");
    const other = await convStore.pushQueuedMessage(ordinary, "the user's", "message-end");
    const snapshot = async (asker: FakeClient, convId: string) => {
      const reply = (await run(asker, { type: "queue_message", reqId: "q", convId, text: "x", timing: "sometime" })).find(event => event.type === "queue_updated");
      return (reply as Extract<Event, { type: "queue_updated" }>).messages.map(entry => entry.id);
    };
    expect(await snapshot(client, ephemeral)).toEqual([own.id]);
    expect(await snapshot(fakeClient(), ordinary)).toEqual([other.id]);
    for (const [convId, job] of jobs) convStore.clearActiveJob(convId, job);
  });
});
