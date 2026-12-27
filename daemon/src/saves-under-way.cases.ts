import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonServer, type ConnectedClient } from "./server";
import * as restartMarkers from "./restart-markers";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import { clearInterruptedStreamIds, prepareCatchableShutdownForReplay, prepareCatchableShutdownWithoutReplay, readInterruptedStreamIds } from "./restart-recovery";
import { createHandler } from "./handler";
import * as convStore from "./conversations";
import * as loader from "./conversation-loader";
import * as persistence from "./persistence";
import { sqliteConversationStorePath } from "./persistence";
import * as auth from "./auth";
import * as orchestrator from "./orchestrator";
import { deliveryEpoch, runDirectSendOnce } from "./direct-send";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { getSubagentNotificationRuntime, removePendingSubagentNotificationsForConversation } from "./subagent-notifications";
import type { streamMessage } from "./api";
import type { Command } from "./protocol";
import { isRealUserMessage, userMessageUnwindFingerprints } from "./messages";
import { pagedUserFingerprint } from "./message-fingerprint";
import { LoadedChats, type PreparedChatWrite } from "./chat-writes";
import { queueContentHash } from "@exocortex/shared/history-delta";
import { conversationWorkspaceDir } from "@exocortex/shared/paths";
import { withoutChatId } from "./chat-id-test-helpers";
import { refuseMessages, refuseWrites, slowDisk, stopDisk, storedTexts } from "./slow-disk-test-helper";

// Prompts whose save is slow, refused or overtaken, through the real server,
// handler and orchestrator with a scripted model.

type Json = Record<string, any>;
interface Conn { events: Json[]; send(cmd: Json): void; wait(match: (event: Json) => boolean, label: string): Promise<Json> }

const path = sqliteConversationStorePath();
let dir: string, server: DaemonServer, handle: ReturnType<typeof createHandler>;
let requests: string[][] = [];
let answer: (round: number, onText: (text: string) => void) => ReturnType<typeof streamMessage>;
const sockets: Socket[] = [], ids: string[] = [];
let clock = Date.now();

const text = (message: { content: unknown }) => withoutChatId(typeof message.content === "string" ? message.content
  : (message.content as Array<{ text?: string }>).map(block => block.text ?? "").join(""));
const stored = (id: string) => storedTexts(path, id).map(withoutChatId);
const deleted = (id: string) => {
  const db = new Database(path, { readonly: true });
  try { return db.query<{ gone: number }, [string]>("SELECT deleted_at IS NOT NULL AS gone FROM conversations WHERE id=?").get(id)?.gone === 1; } finally { db.close(); }
};
const reply = (value: string) => Promise.resolve({
  text: value, thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: value }], toolCalls: [], inputTokens: 1, outputTokens: 1,
});
const callbacks: orchestrator.OrchestrationCallbacks = {
  onHeaders() {}, onComplete() {},
  streamMessageFn: ((_provider, messages, _model, { onText }) => {
    requests.push(messages.filter(message => message.role === "user").map(text));
    return answer(requests.length, onText);
  }) as typeof streamMessage,
};

beforeAll(async () => {
  convStore.loadFromDisk();
  dir = mkdtempSync(join(tmpdir(), "exo-saves-"));
  server = new DaemonServer(join(dir, "daemon.sock"), (client: ConnectedClient, cmd: Command) => {
    if (cmd.type !== "send_message" || cmd.acceptAck) return handle(client, cmd);
    // The handler's own path for a direct send, with the scripted model.
    const { reqId, convId, text, startedAt, directSendId } = cmd;
    void runDirectSendOnce(server, client, { reqId, convId, startedAt, directSendId }, false, onUserMessageCommitted =>
      orchestrator.orchestrateSendMessage(server, client, reqId, convId, text, startedAt, callbacks, undefined,
        { subagentMaxDepth: null, directSendId, onUserMessageCommitted }))
      .catch(error => server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: (error as Error).message }));
  });
  handle = createHandler(server);
  await server.start();
});
afterAll(async () => {
  await handle.stop();
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const id of ids.splice(0)) if (convStore.hasConversation(id)) convStore.remove(id);
  requests = [];
});

async function until(done: () => boolean, label: string | (() => string), ms = 10_000): Promise<void> {
  for (let i = 0; i < ms / 5 && !done(); i++) await Bun.sleep(5);
  if (!done()) throw new Error(`Timed out waiting for ${typeof label === "string" ? label : label()}`);
}

async function connect(): Promise<Conn> {
  const socket = netConnect(join(dir, "daemon.sock"));
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const events: Json[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (data: string) => {
    const lines = (buffer + data).split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
  });
  return {
    events,
    send: cmd => { socket.write(JSON.stringify(cmd) + "\n"); },
    wait: (match, label) => new Promise((resolve, reject) => {
      // The parser above runs first on each chunk. Also check events that
      // arrived with the previous reply, before this wait was registered.
      const check = () => {
        const event = events.find(match);
        if (!event) return;
        clearTimeout(timer);
        socket.off("data", check);
        resolve(event);
      };
      const timer = setTimeout(() => {
        socket.off("data", check);
        reject(new Error(`Timed out waiting for ${label}`));
      }, 10_000);
      socket.on("data", check);
      check();
    }),
  };
}

/** A conversation that has had one exchange, open in a client. */
async function opened(): Promise<{ id: string; client: Conn; say(text: string): string }> {
  answer = () => reply("hello");
  const id = `saves-${crypto.randomUUID()}`;
  ids.push(id);
  convStore.create(id, "openai", "gpt-6.1-sol", "saves");
  convStore.flush(id);
  const client = await connect();
  client.send({ type: "subscribe", convId: id });
  const say = (text: string) => {
    const reqId = `${text}-${++clock}`;
    client.send({ type: "send_message", reqId, convId: id, text, startedAt: clock });
    return reqId;
  };
  const first = say("first");
  await client.wait(event => event.type === "ack" && event.reqId === first, "the first ack");
  // Drain the warmup turn on the client before resetting its transcript.
  await client.wait(event => event.type === "streaming_stopped" && event.convId === id, "the first turn to stop");
  await idle(id);
  requests = [];
  client.events.length = 0;
  return { id, client, say };
}
const idle = (id: string) => until(() => !convStore.isStreaming(id) && !convStore.saving(id), "the turn to end");
const prompts = (id: string) => convStore.get(id)!.messages.filter(isRealUserMessage).map(text);
const underWay = (id: string) => until(() => convStore.saving(id), "a save under way");

test("a prompt is acknowledged and sent to the model once it is stored, and nobody else waits", async () => {
  const { id, client, say } = await opened();
  const other = await connect();
  const disk = await stopDisk(path);
  const reqId = say("second");
  await underWay(id);
  const at = performance.now();
  other.send({ type: "list_conversations", reqId: "list" });
  await other.wait(event => event.reqId === "list", "another client's answer");
  expect(performance.now() - at).toBeLessThan(1_000);
  expect(client.events.some(event => event.reqId === reqId || event.type === "user_message")).toBe(false);
  expect(requests).toEqual([]);
  disk.release();
  await client.wait(event => event.type === "ack" && event.reqId === reqId, "the ack");
  expect(stored(id)).toContain("second");
  await idle(id);
  expect(requests).toHaveLength(1);
  expect(stored(id).slice(-2)).toEqual(["second", "hello"]);
});

test.each(["send", "stop", "stop during restart", "refuse"])("an atomic first prompt waits for storage before confirmation (%s)", async mode => {
  const client = await connect(), other = await connect();
  const stopping = mode.startsWith("stop");
  const id = convStore.generateId(), startedAt = ++clock;
  ids.push(id);
  const credentials = spyOn(auth, "hasConfiguredCredentials").mockReturnValue(true);
  const replay = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(async () =>
    ({ ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() }));
  const allow = mode === "refuse" ? refuseMessages(path, "atomic first") : undefined;
  const disk = await stopDisk(path);
  convStore.suspendQueuedMessageDelivery(id);
  try {
    const create = { type: "new_conversation", convId: id, provider: "openai", model: "gpt-6.1-sol", title: "chat",
      initialMessage: { text: "atomic first", startedAt } };
    if (mode === "stop during restart") beginDaemonShutdown("restart");
    client.send({ ...create, reqId: "first" });
    await underWay(id);
    client.send({ type: "queue_message", reqId: "next", convId: id, text: "follow-up", timing: "message-end", deliveryEpoch, queueId: crypto.randomUUID() });
    if (stopping) client.send({ type: "abort", reqId: "stop", convId: id, reason: "user", expectedStartedAt: startedAt });
    if (mode === "send") other.send({ ...create, reqId: "retry" });
    other.send({ type: "get_conversation_info", reqId: "info", convId: id });
    other.send({ type: "list_conversations", reqId: "list" });
    const list = await other.wait(event => event.reqId === "list", "another client's sidebar");
    expect(list.conversations.some((row: Json) => row.id === id)).toBe(false);
    other.send({ type: "get_history_revisions", reqId: "revs", convIds: [id] });
    const revisions = await other.wait(event => event.reqId === "revs", "the history revisions");
    expect(revisions.revs).toEqual({});
    expect(client.events.filter(event => event.reqId)).toEqual([]);
    expect(other.events.some(event => event.reqId === "info")).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    if (stopping) await until(() => !convStore.isStreaming(id), "early cancellation");
    disk.release();
    const reply = await client.wait(event => event.reqId === "first", "the creation result");
    const next = await client.wait(event => event.reqId === "next", "the queued send");
    const info = await other.wait(event => event.reqId === "info", "the reconnect lookup");
    if (mode === "refuse") {
      expect([reply.type, next.type, info.type]).toEqual(["error", "error", "error"]);
      expect(convStore.hasConversation(id)).toBe(false);
      expect(stored(id)).toEqual([]);
      expect(replay).not.toHaveBeenCalled();
    } else {
      expect([reply.type, next.type, info.type]).toEqual(["conversation_created", "ack", "conversation_info"]);
      expect(stored(id)).toContain("atomic first");
      expect(convStore.listQueuedMessages().filter(entry => entry.convId === id).map(entry => entry.text)).toEqual(["follow-up"]);
      if (stopping) {
        const stop = await client.wait(event => event.reqId === "stop", "the Stop receipt");
        expect(stop.type).toBe("ack");
        expect(client.events.indexOf(stop)).toBeGreaterThan(client.events.indexOf(reply));
      } else expect((await other.wait(event => event.reqId === "retry", "the duplicate")).type).toBe("error");
      expect(replay).toHaveBeenCalledTimes(stopping ? 0 : 1);
    }
  } finally {
    disk.release();
    allow?.();
    credentials.mockRestore();
    replay.mockRestore();
    if (mode === "stop during restart") {
      resetDaemonShutdownModeForTest();
      clearInterruptedStreamIds();
    }
    convStore.resumeQueuedMessageDelivery(id);
  }
});

test("a subagent's first prompt and scope commit together", async () => {
  const client = await connect(), id = convStore.generateId();
  ids.push(id);
  const credentials = spyOn(auth, "hasConfiguredCredentials").mockReturnValue(true);
  const replay = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(async () =>
    ({ ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() }));
  const allow = refuseWrites(path, "INSERT ON conversations", `NEW.id='${id}' AND NEW.subagent_policy_json IS NULL`);
  try {
    client.send({ type: "new_conversation", convId: id, subagent: true, model: "ASTRA", reqId: "child",
      initialMessage: { text: "scoped first", startedAt: ++clock } });
    const result = await client.wait(event => event.reqId === "child", "the subagent creation");
    expect(result.type).toBe("conversation_created");
    expect(convStore.getPolicyMetadata(id)?.subagentPolicy).toMatchObject({ parentConversationId: null, allowEdits: false });
    expect(stored(id)).toContain("scoped first");
    expect(replay).toHaveBeenCalledTimes(1);
  } finally {
    allow();
    credentials.mockRestore();
    replay.mockRestore();
  }
});

test.each(["saved", "stop", "late stop", "refused", "marker refused", "daemon stop"])("shutdown during a first prompt's save replays only accepted work (%s)", async mode => {
  const client = await connect(), id = convStore.generateId(), startedAt = ++clock;
  ids.push(id);
  const credentials = spyOn(auth, "hasConfiguredCredentials").mockReturnValue(true);
  const peer = mode === "late stop" ? convStore.generateId() : undefined;
  if (peer) {
    ids.push(peer);
    convStore.create(peer, "openai", "gpt-6.1-sol");
    convStore.setActiveJob(peer, new AbortController(), ++clock, false);
  }
  const allow = mode === "refused" ? refuseMessages(path, "prompt crossing restart") : undefined;
  const marker = mode === "marker refused" ? spyOn(restartMarkers, "writeInterruptedTurns")
    .mockImplementationOnce(() => { throw new Error("restart marker refused"); }) : undefined;
  const disk = await stopDisk(path);
  try {
    client.send({ type: "new_conversation", convId: id, reqId: "create", provider: "openai", model: "gpt-6.1-sol", title: "chat",
      initialMessage: { text: "prompt crossing restart", startedAt } });
    await underWay(id);
    beginDaemonShutdown(mode === "daemon stop" ? "stop" : "restart");
    const prepared = mode === "daemon stop" ? prepareCatchableShutdownWithoutReplay(2000) : prepareCatchableShutdownForReplay(2000);
    if (mode === "stop") {
      client.send({ type: "abort", reqId: "stop", convId: id, reason: "user", expectedStartedAt: startedAt });
      await until(() => !convStore.isStreaming(id), "early cancellation");
    }
    disk.release();
    const reply = await client.wait(event => event.reqId === "create", "the creation result");
    expect(reply.type).toBe(mode === "refused" ? "error" : "conversation_created");
    if (mode === "stop") expect((await client.wait(event => event.reqId === "stop", "Stop")).type).toBe("ack");
    if (peer) {
      const stop = async (expectedStartedAt: number) => {
        const reqId = crypto.randomUUID();
        client.send({ type: "abort", reqId, convId: id, reason: "user", expectedStartedAt });
        expect((await client.wait(event => event.reqId === reqId, "late Stop")).type).toBe("ack");
      };
      await stop(startedAt - 1);
      expect(readInterruptedStreamIds()).toEqual([id]);
      await stop(startedAt);
      convStore.clearActiveJob(peer);
    }
    expect((await prepared).stillStreaming).toEqual([]);
    expect(readInterruptedStreamIds()).toEqual(mode === "saved" ? [id] : []);
    if (mode !== "refused") expect(stored(id)).toContain("prompt crossing restart");
    if (mode === "saved") {
      expect((await prepareCatchableShutdownForReplay(0)).stillStreaming).toEqual([]);
      expect(readInterruptedStreamIds()).toEqual([id]);
      beginDaemonShutdown("stop"); // An explicit service stop can supersede the restart.
      expect((await prepareCatchableShutdownWithoutReplay(0)).stillStreaming).toEqual([]);
      expect(readInterruptedStreamIds()).toEqual([]);
    }
    expect(convStore.isStreaming(id)).toBe(false);
    if (marker) {
      const notice = await client.wait(event => event.convId === id && event.type === "error", "the separate warning");
      expect(notice.reqId).toBeUndefined();
      expect(notice.message).toContain("restart marker refused");
    }
  } finally {
    if (peer) convStore.clearActiveJob(peer);
    marker?.mockRestore();
    disk.release();
    allow?.();
    credentials.mockRestore();
    resetDaemonShutdownModeForTest();
    clearInterruptedStreamIds();
  }
});

test("a turn's end is announced once its answer is stored, and the next prompt is taken at once", async () => {
  const { id, client, say } = await opened();
  let disk!: Awaited<ReturnType<typeof stopDisk>>;
  answer = async () => { disk = await stopDisk(path); return await reply("the answer"); };
  say("second");
  await until(() => requests.length === 1 && convStore.get(id)!.messages.map(text).includes("the answer") && convStore.saving(id), "the answer's save");
  await Bun.sleep(50);
  expect(client.events.filter(event => event.type === "message_complete" || event.type === "streaming_stopped")).toEqual([]);
  answer = () => reply("hello");
  disk.release();
  await client.wait(event => event.type === "message_complete", "the end of the turn");
  expect(stored(id).at(-1)).toBe("the answer");
  const reqId = say("third");
  expect((await client.wait(event => event.reqId === reqId, "the next prompt's answer")).type).toBe("ack");
  await idle(id);
  expect(prompts(id)).toEqual(["first", "second", "third"]);
});

test("a turn cut off by a restart keeps its text, and its save leaves the messages before it alone", async () => {
  const { id, client, say } = await opened();
  answer = async (round, onText) => {
    if (round === 1) return { ...await reply(""), blocks: [], stopReason: "tool_use" as const, toolCalls: [{ id: "tool", name: "read", input: { file_path: "/etc/hosts" } }] };
    onText("half an ans");
    convStore.getActiveJob(id)!.abort("daemon-restart");
    throw new Error("interrupted");
  };
  const saves = spyOn(LoadedChats.prototype, "save");
  say("second");
  await client.wait(event => event.type === "streaming_stopped", "the end of the turn");
  const from = saves.mock.results.map(({ value }) => (value as PreparedChatWrite).write)
    .flatMap(write => write.kind === "save" && write.from !== null ? [[write.from, write.compare]] : []);
  saves.mockRestore();
  expect(from).toEqual([[3, false]]);
  expect(stored(id).slice(-2)).toEqual(["half an ans", "✗ Daemon restarted"]);
  await idle(id);
  const { messages } = convStore.get(id)!;
  expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant", "system"]);
  expect(messages[3]!.metadata!.endedAt).toBeNumber();
  expect(persistence.load(id)!.messages.map(({ metadata }) => metadata)).toEqual(messages.map(({ metadata }) => metadata));
});

test("60 prompts on a slow disk, each sent the moment the last turn's end arrives: none is refused", async () => {
  const { id, client } = await opened();
  // The turn's end leaves something to save after it is announced, as a goal's count does.
  const send = server.sendToSubscribers.bind(server);
  let ends = 0;
  server.sendToSubscribers = (convId, event) => {
    send(convId, event);
    if (event.type !== "message_complete") return;
    convStore.get(id)!.title = `end ${++ends}`;
    convStore.markDirty(id);
  };
  const disk = await slowDisk(path, 5);
  try {
    const socket = sockets.at(-1)!;
    const answers: string[] = [];
    let sent = 0, buffer = "";
    const next = () => { client.send({ type: "send_message", reqId: `row-${++sent}`, convId: id, text: `prompt ${sent}`, startedAt: ++clock }); };
    // Straight from the socket: a poll would give the daemon time.
    socket.on("data", (data: string) => {
      const lines = (buffer + data).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const event = JSON.parse(line) as Json;
        if (String(event.reqId).startsWith("row-")) answers.push(event.type === "ack" ? "ack" : event.message);
        if (event.type === "message_complete" && sent < 60) next();
      }
    });
    next();
    await until(() => ends === 60 || answers.some(answer => answer !== "ack"), "60 turns", 20_000);
    expect(answers.filter(answer => answer !== "ack")).toEqual([]);
    await idle(id);
    expect(answers).toHaveLength(60);
  } finally {
    disk.release();
    server.sendToSubscribers = send;
  }
  const expected = ["first", ...Array.from({ length: 60 }, (_, i) => `prompt ${i + 1}`)];
  expect(prompts(id)).toEqual(expected);
  expect(stored(id).filter(text => text !== "hello")).toEqual(expected);
}, 25_000);

test("Stop while a prompt is being saved keeps the prompt and asks the model nothing", async () => {
  const { id, client, say } = await opened();
  const disk = await stopDisk(path);
  say("second");
  await underWay(id);
  client.send({ type: "abort", reqId: "stop", convId: id });
  await client.wait(event => event.type === "ack" && event.reqId === "stop", "the stop's ack");
  disk.release();
  await client.wait(event => event.type === "streaming_stopped", "the end of the turn");
  await idle(id);
  expect(requests).toEqual([]);
  expect(prompts(id)).toEqual(["first", "second"]);
  expect(stored(id)).toEqual(convStore.get(id)!.messages.map(text));
});

test("deleting a conversation while a prompt is being saved ends its turn, and undo brings the prompt back", async () => {
  const { id, client, say } = await opened();
  const disk = await stopDisk(path, 300);
  const reqId = say("second");
  await underWay(id);
  client.send({ type: "delete_conversation", reqId: "delete", convId: id });
  await client.wait(event => event.type === "conversation_deleted", "the deletion");
  disk.release();
  await client.wait(event => event.reqId === reqId, "an answer to the send");
  expect([requests, convStore.isStreaming(id)]).toEqual([[], false]);
  client.send({ type: "undo_delete", reqId: "undo" });
  await until(() => convStore.hasConversation(id), "the undo");
  await convStore.getAsync(id);
  expect(prompts(id)).toEqual(["first", "second"]);
});

test("rewinding from an older view cannot erase a peer's newer prompt", async () => {
  const { id, client, say } = await opened();
  const seen = clock;
  const peer = await connect();
  const sent = say("peer prompt");
  await client.wait(event => event.type === "ack" && event.reqId === sent, "the peer's ack");
  await idle(id);
  peer.send({
    type: "unwind_conversation", reqId: "stale", operationId: "stale", convId: id,
    userMessageIndex: 0, expectedStartedAt: seen, expectedLastUser: { index: 0, startedAt: seen },
  });
  const result = await peer.wait(event => event.reqId === "stale", "the stale rewind");
  expect([result.type, prompts(id), stored(id).slice(-2)]).toEqual(["error", ["first", "peer prompt"], ["peer prompt", "hello"]]);
  expect(result.message).toContain("changed");
});

test("the last prompt must still match when a rewind removes several exchanges", async () => {
  const { id, client, say } = await opened();
  const seen = clock;
  const sent = say("the last prompt");
  await client.wait(event => event.type === "ack" && event.reqId === sent, "the last ack");
  await idle(id);
  const messages = convStore.get(id)!.messages;
  const last = messages.filter(isRealUserMessage).at(-1)!;
  const guard = { index: 1, startedAt: clock, messageId: last.metadata?.messageId, fingerprint: pagedUserFingerprint(id, 1, last) };
  const rewind = async (operationId: string, expectedLastUser: object) => {
    const reqId = crypto.randomUUID();
    client.send({ type: "unwind_conversation", reqId, operationId, convId: id, userMessageIndex: 0,
      expectedStartedAt: seen, expectedLastUser });
    return client.wait(event => event.reqId === reqId, "the guarded rewind");
  };
  for (const stale of [
    { startedAt: seen }, { messageId: "replaced" }, { fingerprint: pagedUserFingerprint(id, 1, messages.filter(isRealUserMessage)[0]) },
    { fingerprint: userMessageUnwindFingerprints(messages).values().next().value },
  ]) {
    expect((await rewind(crypto.randomUUID(), { ...guard, ...stale })).type).toBe("error");
    expect(prompts(id)).toEqual(["first", "the last prompt"]);
  }
  expect((await rewind("apply", guard)).status).toBe("applied");
  expect(prompts(id)).toEqual([]);
  expect((await rewind("apply", guard)).status).toBe("already_applied");
});

test("undoing a prompt while it is being saved takes it out, and the next one goes through", async () => {
  const { id, client, say } = await opened();
  const disk = await stopDisk(path, 300);
  say("second");
  await underWay(id);
  client.send({ type: "unwind_conversation", reqId: "unwind", operationId: "op-1", convId: id, userMessageIndex: 1, expectedStartedAt: clock });
  await client.wait(event => event.type === "conversation_unwound" || (event.type === "error" && event.reqId === "unwind"), "the unwind");
  disk.release();
  await idle(id);
  expect(client.events.filter(event => event.type === "conversation_unwound")).toHaveLength(1);
  expect([prompts(id), requests]).toEqual([["first"], []]);
  say("third");
  await until(() => requests.length === 1, "the third prompt's request");
  await idle(id);
  expect(prompts(id)).toEqual(["first", "third"]);
  expect(stored(id).slice(-2)).toEqual(["third", "hello"]);
});

test("two clients sending at once: one prompt runs, the other is refused or queued, none is lost or doubled", async () => {
  const { id, client, say } = await opened();
  const other = await connect();
  const disk = await stopDisk(path, 300);
  const reqId = say("from one");
  await underWay(id);
  other.send({ type: "send_message", reqId: "direct", convId: id, text: "from two", startedAt: ++clock });
  other.send({ type: "queue_message", reqId: "queued", convId: id, text: "from two, queued", timing: "next-turn" });
  expect((await other.wait(event => event.reqId === "direct", "the refusal")).message).toBe("Already streaming");
  disk.release();
  await client.wait(event => event.type === "ack" && event.reqId === reqId, "the ack");
  await other.wait(event => event.reqId === "queued", "the queue's answer");
  await until(() => prompts(id).length === 3 && convStore.getQueuedMessages(id).length === 0, "the queued prompt");
  await idle(id);
  expect(prompts(id)).toEqual(["first", "from one", "from two, queued"]);
  expect(stored(id)).toEqual(convStore.get(id)!.messages.map(text));
});

test("conversation opens and info show only the public queue after a write commits", async () => {
  const { id, client } = await opened();
  convStore.beginStreamHandoff(id);
  await convStore.pushQueuedMessage(id, "stored", "next-turn", undefined, 1, "internal", "stable");
  await convStore.pushGlobalIdleQueuedMessage(id, "when idle", undefined, { id: "idle", waitTarget: delayed });
  const entries = convStore.listQueuedMessages().filter(entry => entry.convId === id);
  expect(entries.map(e => e.id)).toEqual(["stable", "idle"]);
  const durable = entries.slice(0, 1); // Legacy chat opens carry only the stream-relative queue.
  const allow = refuseWrites(path, "INSERT ON queued_messages", "NEW.id='refused'");
  const disk = await stopDisk(path);
  const arrival = convStore.pushQueuedMessage(id, "unlucky", "next-turn", undefined, null, undefined, "refused")
    .then(() => null, error => String(error));
  try {
    client.send({ type: "get_conversation_info", reqId: "info", convId: id });
    client.send({ type: "load_conversation", reqId: "whole", convId: id });
    client.send({ type: "load_conversation", reqId: "page", convId: id, turns: 2 });
    const results = await Promise.all(["info", "whole", "page"].map(key => client.wait(e => e.reqId === key, key)));
    expect(convStore.queuedMessageSettled("refused")).toBeDefined();
    disk.release();
    expect(await arrival).toContain("the disk is full");
    expect(results.map(event => event.queuedMessages)).toEqual([durable, durable, durable]);
  } finally {
    disk.release();
    await arrival;
    allow();
    convStore.clearQueuedMessages(id);
    convStore.clearStreamHandoff(id);
  }
});

test.each(["clock", "id"])("reconnecting during a refused prompt write also gets the refusal (%s)", async mode => {
  const { id, client } = await opened();
  const peer = await connect();
  const prompt = {
    type: "send_message", convId: id, text: "unlucky", startedAt: ++clock,
    ...(mode === "id" ? { directSendId: crypto.randomUUID(), deliveryEpoch: "previous" } : {}),
  };
  const allow = refuseMessages(path, "unlucky");
  const disk = await stopDisk(path);
  try {
    client.send({ ...prompt, reqId: "original" });
    await underWay(id);
    // The first send uses the scripted model. Its replay goes through the full handler.
    peer.send({ ...prompt, acceptAck: true, reqId: "duplicate" });
    peer.send({ type: "ping", reqId: "seen" });
    await peer.wait(e => e.reqId === "seen", "the retry to reach the handler");
    expect(peer.events.some(e => e.reqId === "duplicate")).toBe(false);
    disk.release();
    const one = await client.wait(e => e.reqId === "original", "original refusal");
    const two = await peer.wait(e => e.reqId === "duplicate", "duplicate refusal");
    await idle(id);
    expect(one.message).toContain("the disk is full");
    expect([one.type, two.type, prompts(id), stored(id)]).toEqual(["error", "error", ["first"], ["first", "hello"]]);
    expect(two.message).toBe(one.message);
  } finally {
    disk.release();
    allow();
  }
});

test("a prompt that cannot be stored comes back to its sender, and the conversation goes on", async () => {
  const { id, client, say } = await opened();
  const allow = refuseMessages(path, "unlucky");
  const reqId = say("unlucky");
  const error = await client.wait(event => event.type === "error" && event.reqId === reqId, "the error");
  expect(error.message).toContain("the disk is full");
  await idle(id);
  expect([requests, prompts(id), convStore.isStreaming(id)]).toEqual([[], ["first"], false]);
  // Others are stored, and this one too when it is sent again.
  say("lucky");
  await until(() => requests.length === 1, "the next prompt");
  await idle(id);
  allow();
  say("unlucky");
  await until(() => requests.length === 2, "the prompt sent again");
  await idle(id);
  expect(stored(id).filter(value => value !== "hello")).toEqual(["first", "lucky", "unlucky"]);
});

test("a queued prompt that joins a turn and cannot be stored stays queued; the model is not asked past it", async () => {
  const { id, client, say } = await opened();
  let finish!: () => void;
  const tool = new Promise<void>(resolve => { finish = resolve; });
  answer = async round => {
    if (round > 1) return reply("done");
    await tool;
    return { ...await reply("looking"), stopReason: "tool_use" as const, toolCalls: [{ id: "call-1", name: "no_such_tool", input: {} }] };
  };
  say("second");
  await until(() => requests.length === 1, "the first request");
  const allow = refuseMessages(path, "unlucky");
  client.send({ type: "queue_message", reqId: "queued", convId: id, text: "unlucky", timing: "next-turn" });
  await client.wait(event => event.reqId === "queued", "the queue's answer");
  finish();
  await until(() => client.events.some(event => event.type === "streaming_stopped"), "the turn to fail");
  // It has been tried again by itself, too.
  await idle(id);
  expect(requests).toHaveLength(1);
  expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(["unlucky"]);
  expect(prompts(id)).toEqual(["first", "second"]);
  // Once storage recovers the idle queue pump could start "unlucky"
  // before the client socket delivers "third". This case needs the
  // opposite ordering. Resume the real queue before the third turn ends.
  const third = Promise.withResolvers<void>();
  convStore.suspendQueuedMessageDelivery(id);
  try {
    allow();
    answer = async () => { await third.promise; return reply("done"); };
    const reqId = say("third");
    expect((await client.wait(event => event.reqId === reqId, "the third prompt")).type).toBe("ack");
  } finally {
    convStore.resumeQueuedMessageDelivery(id);
    third.resolve();
  }
  await until(() => prompts(id).includes("unlucky") && convStore.getQueuedMessages(id).length === 0,
    () => `the queued prompt: ${JSON.stringify({ prompts: prompts(id), queued: convStore.getQueuedMessages(id), streaming: convStore.isStreaming(id), events: client.events.slice(-8) })}`);
  await idle(id);
  expect(prompts(id)).toEqual(["first", "second", "third", "unlucky"]);
  expect(stored(id)).toEqual(convStore.get(id)!.messages.map(text));
});

/** A conversation whose turn runs until `finish`, so that what is queued for its end stays queued. */
async function busy() {
  const chat = await opened();
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  answer = async () => { await running; return reply("done"); };
  chat.say("second");
  await until(() => requests.length === 1, "the first request");
  await convStore.saved(chat.id);
  chat.client.events.length = 0;
  const queue = (text: string) => chat.client.send({ type: "queue_message", reqId: text, queueId: `${chat.id}:${text}`, convId: chat.id, text, timing: "message-end" });
  return { ...chat, queue, finish: async () => { answer = () => reply("done"); finish(); await idle(chat.id); } };
}
const queued = () => new Set(persistence.loadQueuedMessages().map(entry => entry.text));

const delayed = { type: "delay", delayMs: 60_000, label: "later" } as const;

test("rewind removes only the queued follow-ups the client reviewed", async () => {
  const { id, client } = await opened();
  const seen = clock;
  const later = await convStore.pushGlobalIdleQueuedMessage(id, "peer", undefined, { waitTarget: delayed });
  const queuedGuard = { id: later.id, timing: later.timing, content: queueContentHash(later) };
  const unwind = async (expectedQueue: object[]) => {
    const reqId = crypto.randomUUID();
    client.send({ type: "unwind_conversation", convId: id, reqId, operationId: reqId, userMessageIndex: 0,
      expectedStartedAt: seen, expectedQueue });
    return client.wait(event => event.reqId === reqId, "the queued rewind");
  };
  for (const unseen of [[], [{ ...queuedGuard, timing: "steer" }], [{ ...queuedGuard, content: queueContentHash({ ...later, text: "older" }) }]]) {
    expect((await unwind(unseen)).type).toBe("error");
    expect([...queued()]).toEqual(["peer"]);
    expect(prompts(id)).toEqual(["first"]);
  }
  await convStore.pushGlobalIdleQueuedMessage(id, "notice", undefined, { waitTarget: delayed, automation: { kind: "chrono_wake" } });
  expect((await unwind([queuedGuard])).status).toBe("applied");
  await convStore.queuedChangesStored();
  expect([...queued()]).toEqual(["notice"]);
  expect(prompts(id)).toEqual([]);
});

test("a queued correction being stored cannot be cut by a rewind of the previously visible row", async () => {
  const { id, client } = await opened();
  const before = await convStore.pushGlobalIdleQueuedMessage(id, "original", undefined, { waitTarget: delayed });
  const disk = await stopDisk(path, 500);
  try {
    expect(convStore.updateQueuedMessage(before.id, "corrected", before.timing)).toBe(true);
    const changed = convStore.queuedMessageEdit(before.id);
    client.send({ type: "unwind_conversation", convId: id, reqId: "cut", operationId: "cut", userMessageIndex: 0, expectedStartedAt: clock,
      expectedQueue: [{ id: before.id, timing: before.timing, content: queueContentHash(before) }] });
    const result = await client.wait(event => event.reqId === "cut", "the guarded rewind");
    disk.release();
    await changed;
    expect(result.type).toBe("error");
    expect([...queued()]).toEqual(["corrected"]);
    expect(prompts(id)).toEqual(["first"]);
  } finally { disk.release(); }
});

test("a new queue arrival during the interrupt survives an older rewind", async () => {
  const { id, client } = await opened();
  const seen = clock;
  const job = new AbortController();
  convStore.setActiveJob(id, job, ++clock);
  client.send({ type: "unwind_conversation", convId: id, reqId: "cut", operationId: "cut", userMessageIndex: 0,
    expectedStartedAt: seen, expectedQueue: [] });
  try {
    await until(() => job.signal.aborted, "the interrupt");
    await convStore.pushGlobalIdleQueuedMessage(id, "peer", undefined, { waitTarget: delayed });
  } finally { convStore.clearActiveJob(id); }
  const result = await client.wait(event => event.reqId === "cut", "the interrupted rewind");
  expect([result.type, [...queued()], prompts(id)]).toEqual(["error", ["peer"], ["first"]]);
});

test("an unwind refused during queue admission leaves the acknowledged message for the next turn", async () => {
  const { id, client, say } = await opened();
  const send = orchestrator.orchestrateSendMessage;
  const dispatch = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation((...args) => {
    args[6] = callbacks;
    return send(...args);
  });
  // While the queue pump loads the chat, another client unwinds to a stale prompt.
  // The unwind gates admission before it can verify the target and decide to keep the queue.
  let unwind: ReturnType<typeof convStore.unwindTo> | undefined;
  const preparing = convStore.isHistoryPreparationPending;
  const check = spyOn(convStore, "isHistoryPreparationPending").mockImplementationOnce(convId => {
    unwind = convStore.unwindTo(convId, 0, "stale", -1);
    return preparing(convId);
  });
  try {
    client.send({ type: "queue_message", reqId: "queued", convId: id, text: "keep me", timing: "message-end" });
    expect((await client.wait(event => event.reqId === "queued", "queue admission")).type).toBe("ack");
    await until(() => !!unwind, "the colliding unwind");
    expect(await unwind).toBeNull();
    await idle(id);
    await convStore.queuedChangesStored();
    expect([...queued()]).toEqual(["keep me"]);
    expect(requests).toEqual([]);
    say("next");
    await until(() => prompts(id).includes("keep me") && convStore.getQueuedMessages(id).length === 0, "delivery after unwind");
    await idle(id);
    expect(stored(id).filter(text => text === "keep me")).toHaveLength(1);
  } finally {
    check.mockRestore();
    dispatch.mockRestore();
  }
});

test("a queued message is confirmed, and shown to clients, once it is stored", async () => {
  const { id, client, queue, finish } = await busy();
  const disk = await stopDisk(path);
  queue("later");
  await until(() => convStore.getQueuedMessages(id).length === 1, "the message");
  // The same command again, as after a reconnect.
  queue("later");
  await Bun.sleep(30);
  expect(client.events.filter(event => event.type === "ack" || event.type === "queue_updated")).toEqual([]);
  expect(convStore.listQueuedMessages()).toEqual([]);
  disk.release();
  await until(() => client.events.filter(event => event.type === "ack").length === 2, "the acks");
  expect([...queued()]).toEqual(["later"]);
  expect(client.events.find(event => event.type === "queue_updated")!.messages.map((entry: Json) => entry.text)).toEqual(["later"]);
  await finish();
  await until(() => prompts(id).includes("later") && convStore.getQueuedMessages(id).length === 0, "the queued prompt");
  await idle(id);
  expect(stored(id).filter(value => value === "later")).toHaveLength(1);
});

test("a queued message that cannot be stored goes back to its sender; one taken back at once is gone", async () => {
  const { id, client, queue, finish } = await busy();
  const allow = refuseWrites(path, "INSERT ON queued_messages", "instr(NEW.payload_json, 'unlucky')");
  queue("unlucky");
  queue("lucky");
  const error = await client.wait(event => event.type === "error" && event.reqId === "unlucky", "the error");
  expect(error.message).toContain("the disk is full");
  await until(() => client.events.some(event => event.reqId === "lucky"), "the other's answer");
  allow();
  const disk = await stopDisk(path);
  queue("changed my mind");
  client.send({ type: "unqueue_message", reqId: "unqueue", queueId: `${id}:changed my mind`, convId: id });
  await until(() => convStore.getQueuedMessages(id).some(entry => entry.text === "changed my mind"), "the message");
  disk.release();
  await client.wait(event => event.reqId === "unqueue", "the unqueue's answer");
  // One refused with it is told so too, and never lost without a word.
  const left = client.events.some(event => event.type === "error" && event.reqId === "lucky") ? [] : ["lucky"];
  expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(left);
  persistence.loadQueuedMessages(); // a read waits for the writes before it
  expect([...queued()]).toEqual(left);
  await finish();
});


for (const what of ["undone", "deleted"] as const) {
  test(`a rename that is ${what} at once, on a slow disk`, async () => {
    const { id, client } = await opened();
    const disk = await stopDisk(path, 200);
    client.send({ type: "rename_conversation", reqId: "rename", convId: id, title: "new" });
    client.send(what === "undone" ? { type: "undo_delete", reqId: "next" } : { type: "delete_conversation", reqId: "next", convId: id });
    await until(() => what === "undone" ? convStore.getSummary(id)?.title === "saves" : !convStore.hasConversation(id), "it");
    disk.release();
    await convStore.saved(id);
    if (what === "deleted") {
      // Undo brings it back, renamed; the rename is the next step.
      convStore.undoDelete();
      expect([convStore.getSummary(id)!.title, persistence.load(id)!.title]).toEqual(["new", "new"]);
      convStore.undoDelete();
      await convStore.saved(id);
    }
    expect([convStore.getSummary(id)!.title, persistence.load(id)!.title]).toEqual(["saves", "saves"]);
    expect(stored(id)).toEqual(["first", "hello"]);
  });
}

test("a deleted conversation is gone at once; its files go when that is stored, and undo brings both back", async () => {
  const { id, client } = await opened();
  const file = join(conversationWorkspaceDir(id), "notes.txt");
  mkdirSync(conversationWorkspaceDir(id), { recursive: true });
  writeFileSync(file, "kept");
  const allow = refuseWrites(path, "UPDATE ON conversations", "NEW.deleted_at IS NOT NULL");
  const disk = await stopDisk(path);
  const at = performance.now();
  client.send({ type: "delete_conversation", reqId: "delete", convId: id });
  await client.wait(event => event.type === "conversation_deleted", "the event");
  expect(performance.now() - at).toBeLessThan(1_000);
  expect([convStore.hasConversation(id), existsSync(file)]).toEqual([false, true]);
  disk.release();
  await convStore.allStored();
  // Refused: a crash now would bring it back, with its files.
  expect([deleted(id), existsSync(file)]).toEqual([false, true]);
  allow();
  await until(() => deleted(id), "it to be made again");
  await until(() => !existsSync(file), "its files to go");
  client.send({ type: "undo_delete", reqId: "undo" });
  await until(() => convStore.hasConversation(id), "it to come back");
  expect([deleted(id), readFileSync(file, "utf8"), stored(id)]).toEqual([false, "kept", ["first", "hello"]]);
});

test("deleting and undoing at once, on a slow disk, keeps the files", async () => {
  const { id, client } = await opened();
  const file = join(conversationWorkspaceDir(id), "notes.txt");
  mkdirSync(conversationWorkspaceDir(id), { recursive: true });
  writeFileSync(file, "kept");
  const disk = await stopDisk(path, 200);
  client.send({ type: "delete_conversation", reqId: "delete", convId: id });
  client.send({ type: "undo_delete", reqId: "undo" });
  await until(() => client.events.some(event => event.type === "conversation_restored"), "it to come back");
  disk.release();
  await convStore.allStored();
  expect([convStore.hasConversation(id), deleted(id), readFileSync(file, "utf8")]).toEqual([true, false, "kept"]);
});

test("a new chat starts without a read on the main thread, and an id that is in the trash is refused", async () => {
  const client = await connect();
  const [old, id, prompted] = [convStore.generateId(), convStore.generateId(), convStore.generateId()];
  ids.push(old, id, prompted);
  convStore.create(old, "openai", "gpt-6.1-sol", "saves");
  client.send({ type: "delete_conversation", reqId: "delete", convId: old });
  await until(() => deleted(old), "the delete");
  await convStore.allStored();
  const queries = spyOn(Database.prototype, "query"), disk = await stopDisk(path);
  try {
    const at = performance.now();
    client.send({ type: "prewarm_conversation", reqId: "prewarm", convId: old, draft: true });
    await client.wait(event => event.type === "error" && event.reqId === "prewarm", "the refusal");
    for (const convId of [old, id]) client.send({ type: "new_conversation", reqId: convId, convId, provider: "openai", model: "gpt-6.1-sol" });
    await client.wait(event => event.type === "conversation_created" && event.convId === id, "the new chat");
    expect(client.events.some(event => event.type === "conversation_created" && event.convId === old)).toBe(false);
    convStore.createWithInitialUserMessage(prompted, "openai", "gpt-6.1-sol", "saves", undefined, false, { text: "first", startedAt: ++clock });
    expect(performance.now() - at).toBeLessThan(1_000);
    expect(queries.mock.calls.map(([sql]) => sql)).toEqual([]);
    // Made for the first turn, not here.
    expect(existsSync(conversationWorkspaceDir(id))).toBe(false);
  } finally {
    queries.mockRestore();
    disk.release();
  }
  await convStore.allStored();
  expect(stored(prompted)).toEqual(["first"]);
  client.send({ type: "undo_delete", reqId: "undo" });
  await until(() => convStore.hasConversation(old), "it to come back");
});

test("a clone holds nobody else up, and says so when it cannot be made", async () => {
  const { id, client } = await opened();
  const other = await connect();
  const disk = await stopDisk(path);
  client.send({ type: "clone_conversation", reqId: "clone", convId: id });
  const at = performance.now();
  other.send({ type: "list_conversations", reqId: "list" });
  await other.wait(event => event.reqId === "list", "another client's answer");
  expect(performance.now() - at).toBeLessThan(1_000);
  expect(client.events.some(event => event.type === "conversation_restored")).toBe(false);
  disk.release();
  const { summary } = await client.wait(event => event.type === "conversation_restored" && event.reqId === "clone", "the clone");
  ids.push(summary.id);
  expect([summary.title, stored(summary.id)]).toEqual(["saves 📋", ["first", "hello"]]);

  const allow = refuseWrites(path, "INSERT ON conversations", "1");
  client.send({ type: "clone_conversation", reqId: "refused", convId: id });
  expect((await client.wait(event => event.type === "error" && event.reqId === "refused", "the error")).message).toContain("the disk is full");
  allow();
});

test("while a large chat is copied, prompts elsewhere are stored and answered; the copy shows when it is whole", async () => {
  const { id, client } = await opened();
  const { client: other, say } = await opened();
  answer = () => reply("hello");
  const conv = convStore.get(id)!;
  for (let i = 0; i < 3_000; i++) conv.messages.push({ role: "assistant", content: `answer ${i}`, metadata: null });
  convStore.markDirty(id);
  convStore.flush(id);
  await convStore.allStored();
  client.send({ type: "clone_conversation", reqId: "clone", convId: id });
  const answered: string[] = [];
  const copied = () => client.events.some(event => event.type === "conversation_restored");
  for (let i = 0; i < 100 && !copied(); i++) {
    const reqId = say(`prompt ${i}`);
    await other.wait(event => event.type === "ack" && event.reqId === reqId, "the prompt's ack");
    if (!copied()) answered.push(reqId);
    await idle(ids.at(-1)!);
  }
  expect(answered.length).toBeGreaterThan(1);
  const { summary } = await client.wait(event => event.type === "conversation_restored" && event.reqId === "clone", "the clone");
  ids.push(summary.id);
  expect(client.events.some(event => event.type === "error")).toBe(false);
  expect(stored(summary.id)).toHaveLength(3_002);
  client.send({ type: "undo_delete", reqId: "undo" });
  await until(() => !convStore.hasConversation(summary.id), "the copy to be taken back");
  expect(convStore.hasConversation(id)).toBe(true);
});

test("queue edits, moves and repeated cancellation only settle once stored", async () => {
  const { id, client, queue, finish } = await busy();
  for (const text of ["a", "b", "c", "d"]) queue(text);
  await until(() => client.events.filter(e => e.type === "ack").length === 4, "initial queue");
  client.events.length = 0;
  const disk = await stopDisk(path);
  let early: Json[] = [];
  try {
    client.send({ type: "unqueue_message", reqId: "cancel", queueId: id + ":a" });
    client.send({ type: "unqueue_message", reqId: "retry", queueId: id + ":a" });
    client.send({ type: "update_queued_message", reqId: "edit", queueId: id + ":b", text: "edited", timing: "message-end" });
    client.send({ type: "move_queued_message", reqId: "move", queueId: id + ":d", direction: "up" });
    await until(() => !!convStore.queuedMessageEdit(id + ":b") && !!convStore.queuedMessageEdit(id + ":d"), "the pending move and edit");
    expect(convStore.listQueuedMessages().filter(entry => entry.convId === id).map(entry => entry.text)).toEqual(["b", "c", "d"]);
    expect(convStore.getQueuedMessages(id, { forDelivery: true })).toEqual([]);
    client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await client.wait(e => e.reqId === "barrier", "an unrelated answer");
    early = client.events.filter(e => e.type === "ack" || e.settledQueueIds?.includes(id + ":a"));
  } finally {
    disk.release();
  }
  await until(() => client.events.filter(e => e.type === "ack").length === 4, "durable acknowledgements");
  expect([...queued()]).toEqual(["edited", "d", "c"]);
  await finish();
  expect(early.map(e => e.reqId ?? e.type)).toEqual([]);
});

test.each(["saved", "refused", "later snapshot", "removed", "failed neighbour removal"])("only a stored edit can reach the model (%s)", async mode => {
  const { id, client } = await opened();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  await convStore.pushQueuedMessage(id, "other", "message-end", undefined, null, undefined, "neighbour");
  await convStore.pushQueuedMessage(id, "original", "next-turn", undefined, null, undefined, "editing");
  const refused = mode === "refused" || mode === "later snapshot";
  // In the later snapshot the neighbour is gone, so it could save the refused edit.
  const allow = refused ? refuseWrites(path, "INSERT ON queued_messages",
    "instr(NEW.payload_json, 'corrected') AND EXISTS (SELECT 1 FROM queued_messages WHERE id = 'neighbour')") : undefined;
  const offered: string[] = [];
  const stop = convStore.observeQueuedMessages(() => {
    offered.push(...convStore.getQueuedMessages(id, { forDelivery: true }).filter(entry => entry.id === "editing").map(entry => entry.text));
  });
  const disk = await stopDisk(path);
  try {
    client.send({ type: "update_queued_message", queueId: "editing", reqId: "change", text: "corrected", timing: "next-turn" });
    client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await client.wait(event => event.reqId === "barrier", "an unrelated answer");
    expect(convStore.queuedMessageEdit("editing")).toBeDefined();
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(["other", "original"]);
    if (mode === "failed neighbour removal") {
      convStore.setMessageQueuePersistenceFailureForTest(new Error("refused removal"));
      try { expect(() => convStore.removeQueuedMessageById("neighbour")).toThrow("refused removal"); }
      finally { convStore.setMessageQueuePersistenceFailureForTest(null); }
    }
    if (mode === "later snapshot") convStore.removeQueuedMessageById("neighbour");
    if (mode === "removed") convStore.removeQueuedMessageById("editing");
    expect(offered).toEqual([]);
    disk.release();
    const response = await client.wait(event => event.reqId === "change", "the edit");
    expect(response.type).toBe(refused ? "error" : "ack");
    await convStore.allStored();
    const expected = mode === "removed" ? [] : [refused ? "original" : "corrected"];
    expect(offered).toEqual(expected);
    expect(convStore.getQueuedMessages(id).filter(entry => entry.id === "editing").map(entry => entry.text)).toEqual(expected);
    expect(persistence.loadQueuedMessages().filter(entry => entry.id === "editing").map(entry => entry.text)).toEqual(expected);
    expect(queued().has("other")).toBe(mode !== "later snapshot");
  } finally {
    disk.release();
    allow?.();
    stop();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test.each(["pullback", "edit", "move"])("writer retry cannot restore a refused %s after an error", async mode => {
  const { id, client } = await opened();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  const keys = ["draft", "next"];
  for (const key of keys) await convStore.pushQueuedMessage(id, key, "next-turn", undefined, null, undefined, key);
  let allow: (() => void) | undefined = refuseWrites(path, "INSERT ON queued_messages", "instr(NEW.payload_json, 'replacement') OR (NEW.id='next' AND NEW.position=0)");
  try {
    const change = mode === "pullback" ? { type: "unqueue_message", requirePresent: true }
      : mode === "edit" ? { type: "update_queued_message", text: "replacement", timing: "message-end" }
      : { type: "move_queued_message", direction: "down" };
    client.send({ ...change, queueId: "draft", reqId: "refused" });
    expect((await client.wait(event => event.reqId === "refused", "a refused write")).type).toBe("error");
    allow();
    allow = undefined;
    // The writer retries refused snapshots before its next blocking write.
    persistence.removeConversationUnwindReceipt(id);
    await convStore.allStored();
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(keys);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(keys);
  } finally {
    allow?.();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test.each(["saved", "refused"])("retrying a refused draft removal respects another pending chat edit (%s)", async mode => {
  const { id, client } = await opened();
  const peer = convStore.generateId();
  ids.push(peer);
  convStore.create(peer, "openai", "gpt-6.1-sol", "peer");
  for (const chat of [id, peer]) convStore.setActiveJob(chat, new AbortController(), ++clock);
  await convStore.pushQueuedMessage(peer, "original", "next-turn", undefined, null, undefined, "peer");
  for (const key of ["draft", "next"]) await convStore.pushQueuedMessage(id, key, "next-turn", undefined, null, undefined, key);
  // The second snapshot includes both proposals. In one case changing
  // the peer's row allows this snapshot through before the rollback.
  const when = "NEW.id='next' AND NEW.position=1" + (mode === "saved"
    ? " AND EXISTS (SELECT 1 FROM queued_messages WHERE id='peer' AND instr(payload_json, 'original'))" : "");
  let allow: (() => void) | undefined = refuseWrites(path, "INSERT ON queued_messages", when);
  const disk = await stopDisk(path);
  try {
    client.send({ type: "unqueue_message", requirePresent: true, queueId: "draft", reqId: "pull" });
    await until(() => !!convStore.queuedMessageEdit("draft"), "the pending pullback");
    client.send({ type: "update_queued_message", queueId: "peer", text: "revision", timing: "next-turn", reqId: "edit" });
    await until(() => !!convStore.queuedMessageEdit("peer"), "the concurrent edit");
    disk.release();
    expect((await client.wait(event => event.reqId === "pull", "the refused pullback")).type).toBe("error");
    expect((await client.wait(event => event.reqId === "edit", "the other edit")).type).toBe(mode === "saved" ? "ack" : "error");
    allow();
    allow = undefined;
    persistence.removeConversationUnwindReceipt(id);
    const expected = [mode === "saved" ? "revision" : "original", "draft", "next"];
    expect(convStore.listQueuedMessages().map(entry => entry.text)).toEqual(expected);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(expected);
  } finally {
    disk.release();
    allow?.();
    for (const chat of [id, peer]) {
      convStore.clearQueuedMessages(chat);
      convStore.clearActiveJob(chat);
    }
  }
});

test.each(["edit", "pullback"])("a second %s during an edit waits only on that entry", async action => {
  const { id, client } = await opened();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  const queueId = "editing";
  await convStore.pushQueuedMessage(id, "original", "next-turn", undefined, null, undefined, queueId);
  const disk = await stopDisk(path);
  try {
    client.send({ type: "update_queued_message", queueId, reqId: "first", text: "first edit", timing: "next-turn" });
    if (action === "edit") client.send({ type: "update_queued_message", queueId, reqId: "second", text: "second edit", timing: "message-end" });
    else client.send({ type: "unqueue_message", queueId, reqId: "second", requirePresent: true });
    client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await client.wait(event => event.reqId === "barrier", "an unrelated answer");
    expect(client.events.some(event => event.reqId === "first" || event.reqId === "second")).toBe(false);
    disk.release();
    for (const key of ["first", "second"]) expect((await client.wait(event => event.reqId === key, "the queue change")).type).toBe("ack");
    const expected = action === "edit" ? ["second edit"] : [];
    expect([...queued()]).toEqual(expected);
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(expected);
  } finally {
    disk.release();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

for (const operation of ["edit", "pull"] as const) {
  test.each(["text", "timing", "image"])(`a stale ${operation} leaves the peer's %s change queued`, async field => {
    const { id, client, queue, finish } = await busy();
    const queueId = id + ":draft";
    try {
      queue("draft");
      await client.wait(e => e.reqId === "draft" && e.type === "ack", "the queue save");
      const before = convStore.getQueuedMessageById(queueId)!;
      const peer = {
        text: field === "text" ? "peer edit" : "draft",
        timing: field === "timing" ? "next-turn" : "message-end",
        ...(field === "image" ? { images: [{ mediaType: "image/png", base64: "cGhvdG8=" }] } : {}),
      };
      client.send({ type: "update_queued_message", reqId: "peer", queueId, ...peer });
      expect((await client.wait(e => e.reqId === "peer", "a peer edit")).type).toBe("ack");
      const change = { queueId, ...(operation === "pull" ? { type: "unqueue_message", requirePresent: true }
        : { type: "update_queued_message", text: "mine", timing: "message-end" }) };
      client.send({ ...change, reqId: "stale", expectedContent: queueContentHash(before), expectedTiming: before.timing });
      expect((await client.wait(e => e.reqId === "stale", "the stale request")).type).toBe("error");
      const current = convStore.getQueuedMessageById(queueId)!;
      expect(current).toMatchObject(peer);
      expect(persistence.loadQueuedMessages().find(e => e.id === queueId)).toMatchObject(peer);
      client.send({ ...change, reqId: "current", expectedContent: queueContentHash(current), expectedTiming: current.timing });
      expect(await client.wait(e => e.reqId === "current", "the new request")).toMatchObject({
        type: "ack", ...(operation === "pull" ? { removedQueueId: queueId } : {}),
      });
      expect([...queued()]).toEqual(operation === "pull" ? [] : ["mine"]);
    } finally {
      await finish();
    }
  });
}

test("only the client that removed an entry can pull it back into a draft", async () => {
  const { id, client, queue, finish } = await busy();
  const peer = await connect();
  const queueId = id + ":draft";
  try {
    queue("draft");
    await client.wait(e => e.reqId === "draft" && e.type === "ack", "the queue save");
    const pull = { type: "unqueue_message", queueId, requirePresent: true };
    client.send({ ...pull, reqId: "first" });
    expect((await client.wait(e => e.reqId === "first", "the first pull")).type).toBe("ack");
    peer.events.length = 0;
    peer.send({ ...pull, reqId: "stale" });
    expect((await peer.wait(e => e.reqId === "stale", "the stale pull")).type).toBe("error");
    const fresh = await peer.wait(e => e.type === "queue_updated", "the fresh queue");
    expect(fresh.messages.some((row: Json) => row.id === queueId)).toBe(false);
    expect(fresh.settledQueueIds ?? []).not.toContain(queueId);
    peer.send({ type: "unqueue_message", queueId, reqId: "legacy" });
    expect((await peer.wait(e => e.reqId === "legacy", "an idempotent removal")).type).toBe("ack");
  } finally {
    await finish();
  }
});

test.each(["success", "refusal", "later snapshot", "other client"])("a strict pullback keeps the draft until its save settles (%s)", async mode => {
  const { id, client } = await opened();
  const peer = await connect();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  for (const key of ["draft", "next"]) await convStore.pushQueuedMessage(id, key, "next-turn", undefined, null, undefined, key);
  const refused = mode === "refusal" || mode === "later snapshot";
  let allow = refused ? refuseWrites(path, "INSERT ON queued_messages", "NEW.id='next' AND NEW.position=0") : undefined;
  const pull = { type: "unqueue_message", requirePresent: true, queueId: "draft" };
  const disk = await stopDisk(path);
  try {
    client.send({ ...pull, reqId: "pull" });
    await until(() => !!convStore.queuedMessageEdit("draft"), "the pullback to start");
    if (mode === "later snapshot") convStore.removeQueuedMessageById("next");
    if (mode === "other client") peer.send({ ...pull, reqId: "other" });
    peer.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await peer.wait(event => event.reqId === "barrier", "the unrelated command");
    expect(client.events.some(event => event.reqId === "pull")).toBe(false);
    expect(peer.events.some(event => event.reqId === "other")).toBe(false);
    expect(convStore.listQueuedMessages()[0].text).toBe("draft");
    expect(convStore.getQueuedMessages(id, { forDelivery: true }).some(entry => entry.id === "draft")).toBe(false);
    disk.release();
    expect((await client.wait(event => event.reqId === "pull", "the strict removal")).type).toBe(refused ? "error" : "ack");
    if (mode === "other client") expect((await peer.wait(event => event.reqId === "other", "the second pullback")).type).toBe("error");
    allow?.();
    allow = undefined;
    const kept = mode === "later snapshot" ? [] : ["next"];
    const expected = refused ? ["draft", ...kept] : kept;
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(expected);
    expect([...queued()]).toEqual(expected);
    if (refused) {
      await convStore.pushQueuedMessage(id, "later", "next-turn");
      expect([...queued()]).toEqual([...expected, "later"]);
      client.send({ ...pull, reqId: "retry" });
      expect((await client.wait(event => event.reqId === "retry", "the retry")).type).toBe("ack");
      expect([...queued()]).toEqual([...kept, "later"]);
    }
  } finally {
    allow?.();
    disk.release();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test.each(["saved", "refused"])("replay admission waits for a strict pullback (%s)", async mode => {
  const { id, client } = await opened();
  convStore.suspendQueuedMessageDelivery(id); // Start the command explicitly below.
  const { id: queueId } = await convStore.pushGlobalIdleQueuedMessage(id, "/replay", undefined, { command: { name: "/replay" } });
  const gate = Promise.withResolvers<void>();
  const save = persistence.saveQueuedMessages;
  const blocked = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
    await gate.promise;
    if (mode === "refused") throw new Error("refused removal");
    await save(entries);
  });
  const pending = spyOn(convStore, "queuedMessageEdit");
  try {
    client.send({ type: "unqueue_message", reqId: "pull", queueId, requirePresent: true });
    await until(() => !!convStore.queuedMessageEdit(queueId), "the command pullback to start");
    pending.mockClear();
    const turn = orchestrator.orchestrateReplayConversation(server, null, undefined, id, ++clock, callbacks, { queueEntryId: queueId });
    await until(() => pending.mock.calls.some(([key]) => key === queueId) || requests.length > 0, "replay preflight");
    gate.resolve();
    const result = await turn;
    expect((await client.wait(event => event.reqId === "pull", "the command pullback")).type).toBe(mode === "saved" ? "ack" : "error");
    if (mode === "saved") expect(result.queueWithdrawn).toBe(true);
    else expect(result.ok).toBe(true);
    expect(requests).toHaveLength(mode === "saved" ? 0 : 1);
    expect(convStore.getQueuedMessageById(queueId)).toBeUndefined();
  } finally {
    gate.resolve();
    pending.mockRestore();
    blocked.mockRestore();
    convStore.clearQueuedMessages(id);
    convStore.resumeQueuedMessageDelivery(id);
  }
});

test("a refused boot cleanup retires only unwind receipts whose old queue rows are gone", async () => {
  const { id } = await opened();
  const { id: peer } = await opened();
  const old = crypto.randomUUID(), gone = crypto.randomUUID();
  const fresh = crypto.randomUUID(), other = crypto.randomUUID();
  try {
    for (const [chat, queueId] of [[id, old], [peer, gone]]) {
      convStore.suspendQueuedMessageDelivery(chat);
      await convStore.pushQueuedMessage(chat, "discard", "next-turn", undefined, null, undefined, queueId);
      convStore.setMessageQueuePersistenceFailureForTest(new Error("queue cleanup refused"));
      try { expect(await convStore.unwindTo(chat, 0, "cut-" + chat)).toMatchObject({ status: "applied" }); }
      finally { convStore.setMessageQueuePersistenceFailureForTest(null); }
      convStore.setActiveJob(chat, new AbortController(), ++clock);
    }
    // A stale snapshot from the prior daemon still has one of the two
    // superseded IDs. New entries can already be present for both chats.
    await convStore.pushQueuedMessage(id, "discard", "next-turn", undefined, null, undefined, old);
    await convStore.pushQueuedMessage(id, "fresh", "next-turn", undefined, null, undefined, fresh);
    await convStore.pushQueuedMessage(peer, "other", "next-turn", undefined, null, undefined, other);
    expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set([old, gone]));
    const allow = refuseWrites(path, "DELETE ON queued_messages", "OLD.id='" + old + "'");
    try {
      convStore.loadQueuedMessagesFromDisk();
      expect(convStore.getQueuedMessageById(old)).toBeUndefined();
      expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set([old]));
      // A late receipt for the live cut must not retire this ID either.
      persistence.acknowledgeUnwindQueueCleanup(id, "cut-" + id);
      expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set([old]));
      convStore.loadQueuedMessagesFromDisk();
      expect(convStore.getQueuedMessageById(old)).toBeUndefined();
    } finally { allow(); }
    convStore.loadQueuedMessagesFromDisk();
    expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set());
    expect(convStore.listInternalQueuedMessages().map(entry => entry.id)).toEqual([fresh, other]);
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).toEqual([fresh, other]);
  } finally {
    for (const chat of [id, peer]) {
      convStore.resumeQueuedMessageDelivery(chat);
      convStore.clearQueuedMessages(chat);
      convStore.clearActiveJob(chat);
    }
  }
});

test.each(["delete and undo", "another rewind"])("%s cannot erase the protection of a refused unwind cleanup", async mode => {
  const { id, client, say } = await opened();
  const second = say("second");
  await client.wait(event => event.type === "ack" && event.reqId === second, "second prompt");
  await idle(id);
  const old = crypto.randomUUID(), newer = crypto.randomUUID();
  convStore.suspendQueuedMessageDelivery(id);
  await convStore.pushQueuedMessage(id, "discard", "next-turn", undefined, null, undefined, old);
  const stale = persistence.loadQueuedMessages();
  convStore.setMessageQueuePersistenceFailureForTest(new Error("cleanup failed"));
  try { expect(await convStore.unwindTo(id, 1, "cut-" + id)).toMatchObject({ status: "applied" }); }
  finally { convStore.setMessageQueuePersistenceFailureForTest(null); }
  // Boot with a previous snapshot whose cleanup is still failing.
  if (mode === "another rewind") stale.push({ ...stale.find(entry => entry.id === old)!, id: newer, text: "later" });
  await persistence.saveQueuedMessages(stale);
  const allow = refuseWrites(path, "DELETE ON queued_messages", `OLD.id='${old}'`);
  try {
    convStore.loadQueuedMessagesFromDisk();
    convStore.suspendQueuedMessageDelivery(id);
    expect(convStore.getQueuedMessageById(old)).toBeUndefined();
    expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set([old]));
    if (mode === "delete and undo") {
      expect(convStore.remove(id)).toBe(true);
      expect(await convStore.undoDeleteAsync()).not.toBeNull();
    } else {
      expect(convStore.getQueuedMessageById(newer)?.text).toBe("later");
      expect(await convStore.unwindTo(id, 0, "next-" + id)).toMatchObject({ status: "applied" });
      expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set([old, newer]));
      expect(persistence.loadQueuedMessages().map(entry => entry.id)).not.toContain(newer);
    }
    convStore.setActiveJob(id, new AbortController(), ++clock);
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).toContain(old);
    convStore.loadQueuedMessagesFromDisk();
    expect(convStore.getQueuedMessageById(old)).toBeUndefined();
  } finally {
    allow();
    convStore.clearActiveJob(id);
  }
  convStore.loadQueuedMessagesFromDisk();
  expect(persistence.loadQueuedMessages().map(entry => entry.id)).not.toContain(old);
  expect(persistence.loadUnwindQueueTombstones()).toEqual(new Set());
  expect(convStore.remove(id)).toBe(true);
  expect(persistence.hasConversationUnwindReceipt(id)).toBe(false);
});

test("a lost enqueue acknowledgement cannot resurrect a follow-up superseded by an unwind", async () => {
  const { id } = await opened();
  const queueId = crypto.randomUUID();
  const enqueue = { type: "queue_message", reqId: "enqueue", convId: id, text: "original", timing: "next-turn", queueId, createdAt: ++clock };
  // The client disconnects before the original acknowledgement. A peer
  // rewinds this chat before the reconnect can replay that enqueue.
  convStore.suspendQueuedMessageDelivery(id);
  try {
    const sender = await connect();
    const disk = await stopDisk(path);
    try {
      sender.send(enqueue);
      await until(() => !!convStore.getQueuedMessageById(queueId), "the pending enqueue");
      sockets.at(-1)!.destroy();
    } finally { disk.release(); }
    await convStore.queuedMessageSettled(queueId);
    expect(await convStore.unwindTo(id, 0)).toMatchObject({ status: "applied" });
    expect(convStore.getQueuedMessageById(queueId)).toBeUndefined();
    convStore.setActiveJob(id, new AbortController(), ++clock);
    const reconnect = await connect();
    reconnect.send(enqueue);
    expect((await reconnect.wait(event => event.reqId === enqueue.reqId, "the old enqueue")).type).toBe("ack");
    const next = crypto.randomUUID();
    reconnect.send({ ...enqueue, queueId: next, reqId: "fresh" });
    expect((await reconnect.wait(event => event.reqId === "fresh", "a fresh enqueue")).type).toBe("ack");
    expect(convStore.getQueuedMessages(id).map(entry => entry.id)).toEqual([next]);
    expect(persistence.loadQueuedMessages().filter(entry => entry.convId === id).map(entry => entry.id)).toEqual([next]);
  } finally {
    convStore.resumeQueuedMessageDelivery(id);
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test.each(["in flight", "after ACK", "enqueue in flight", "enqueue after ACK"])("a reconnect cannot turn one strict withdrawal into two drafts (%s)", async mode => {
  const { id, client } = await opened();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  const queueId = crypto.randomUUID();
  const enqueue = { type: "queue_message", reqId: "enqueue", convId: id, text: "original", timing: "next-turn", queueId, createdAt: ++clock };
  const pull = { type: "unqueue_message", queueId, requirePresent: true, reqId: "exact-operation" };
  // Simulate a sender missing the original enqueue acknowledgement.
  const sender = await connect();
  const joining = await stopDisk(path);
  try {
    sender.send(enqueue);
    await until(() => !!convStore.getQueuedMessageById(queueId), "the enqueue saving");
    sockets.at(-1)!.destroy();
  } finally { joining.release(); }
  await convStore.queuedMessageSettled(queueId);
  const first = await connect();
  const socket = sockets.at(-1)!;
  const disk = await stopDisk(path);
  try {
    first.send(pull);
    await until(() => !!convStore.queuedMessageEdit(queueId), "the first pullback saving");
    socket.destroy(); // The client missed the definitive reply.
    if (mode.endsWith("after ACK")) {
      disk.release();
      await until(() => !convStore.getQueuedMessageById(queueId), "the first successful pullback");
    }
    const reconnect = await connect();
    if (mode.startsWith("enqueue")) reconnect.send(enqueue);
    else reconnect.send(pull);
    reconnect.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await reconnect.wait(event => event.reqId === "barrier", "the unrelated command");
    disk.release();
    if (mode.startsWith("enqueue")) {
      expect((await reconnect.wait(event => event.reqId === enqueue.reqId, "the original enqueue's retry")).type).toBe("ack");
      reconnect.send(pull);
    }
    expect((await reconnect.wait(event => event.reqId === pull.reqId, "the pullback's retry")).type).toBe("error");
    expect(convStore.getQueuedMessageById(queueId)).toBeUndefined();
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).not.toContain(queueId);
    // Submitting the text again intentionally gets a new ID.
    const next = crypto.randomUUID();
    client.send({ ...enqueue, queueId: next, reqId: "fresh" });
    expect((await client.wait(event => event.reqId === "fresh", "a fresh enqueue")).type).toBe("ack");
    expect(convStore.getQueuedMessages(id).map(entry => entry.id)).toEqual([next]);
  } finally {
    disk.release();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test("a refused cancellation is not acknowledged on retry just because the prompt left memory", async () => {
  const { id, client, queue, finish } = await busy();
  queue("cancel");
  await client.wait(e => e.reqId === "cancel", "the queue save");
  const cancel = (reqId: string) => {
    client.send({ type: "unqueue_message", reqId, queueId: id + ":cancel" });
    return client.wait(e => e.reqId === reqId, "the cancellation result");
  };
  const allow = refuseWrites(path, "DELETE ON queued_messages", "1");
  try {
    expect((await cancel("first cancel")).type).toBe("error");
    expect((await cancel("retry")).type).toBe("error");
  } finally {
    allow();
  }
  expect((await cancel("retry after recovery")).type).toBe("ack");
  expect([...queued()]).toEqual([]);
  await finish();
});

test.each(["timing", "photos", "removed", "last", "cross-chat", "pending swap", "unrelated"])(
  "a guarded move swaps only the reviewed pair (%s)", async mode => {
    const { id, client } = await opened();
    convStore.setActiveJob(id, new AbortController(), ++clock);
    const other = convStore.generateId();
    ids.push(other);
    convStore.create(other, "openai", "gpt-6.1-sol", "other");
    const global = mode === "cross-chat";
    const photos = ["YQ==", "Yg=="].map(base64 => ({ mediaType: "image/png" as const, base64, sizeBytes: 1 }));
    const add = (key: string, images?: typeof photos) => global
      ? convStore.pushGlobalIdleQueuedMessage(key === "b" ? other : id, key, images, { id: key, waitTarget: delayed })
      : convStore.pushQueuedMessage(id, key, "next-turn", images, null, undefined, key);
    const a = await add("a"), b = await add("b", photos);
    if (mode !== "last") await add("c");
    const expectedPair = [a, b].map(entry => ({ id: entry.id, timing: entry.timing, content: queueContentHash(entry) }));
    const disk = await stopDisk(path);
    try {
      if (mode === "removed" || mode === "last") convStore.removeQueuedMessageById("b");
      if (mode === "timing") convStore.updateQueuedMessage("a", "a", "message-end");
      if (mode === "photos" || global) convStore.updateQueuedMessage("b", "b", b.timing, photos.toReversed());
      if (mode === "unrelated") convStore.updateQueuedMessage("c", "new", "next-turn");
      const prior = mode === "pending swap" ? convStore.moveQueuedMessage("b", "down") : undefined;
      client.send({ type: "move_queued_message", reqId: "move", queueId: "a", direction: "down", expectedPair });
      client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
      await client.wait(event => event.reqId === "barrier", "the move to arrive");
      disk.release();
      if (prior) expect(await prior).toBe(true);
      const outcome = await client.wait(event => event.reqId === "move", "the guarded move");
      await convStore.queuedChangesStored();
      const expected = mode === "unrelated" ? ["b", "a", "new"] : mode === "pending swap" ? ["a", "c", "b"]
        : mode === "removed" ? ["a", "c"] : mode === "last" ? ["a"] : ["a", "b", "c"];
      expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(expected);
      expect(convStore.listQueuedMessages().map(entry => entry.text)).toEqual(expected);
      expect(outcome).toMatchObject(mode === "unrelated" ? { type: "ack" }
        : { type: "error", message: expect.stringContaining("queue changed") });
      if (global) {
        const fresh = convStore.listQueuedMessages().slice(0, 2).map(entry => ({
          id: entry.id, timing: entry.timing, content: queueContentHash(entry),
        }));
        client.send({ type: "move_queued_message", reqId: "retry", queueId: "a", direction: "down", expectedPair: fresh });
        expect((await client.wait(event => event.reqId === "retry", "the reviewed cross-chat move")).type).toBe("ack");
        expect([...queued()]).toEqual(["b", "a", "c"]);
      }
    } finally {
      disk.release();
      for (const chat of [id, other]) convStore.clearQueuedMessages(chat);
      convStore.clearActiveJob(id);
    }
  },
);

test.each(["up", "down", "refused", "later snapshot", "same pair", "next pair", "removed", "already offered"])("a move changes only a stored pair (%s)", async mode => {
  const { id, client } = await opened();
  convStore.setActiveJob(id, new AbortController(), ++clock);
  for (const key of ["a", "b", "c"]) await convStore.pushQueuedMessage(id, key, "next-turn", undefined, null, undefined, key);
  const refused = mode === "refused" || mode === "later snapshot";
  const allow = refused ? refuseWrites(path, "INSERT ON queued_messages",
    "NEW.id='c' AND EXISTS (SELECT 1 FROM queued_messages WHERE id='b' AND position=0)") : undefined;
  const stop = mode === "already offered" ? convStore.observeQueuedMessages(() => {}, id, { has: key => key === "a" }) : undefined;
  const disk = await stopDisk(path);
  try {
    const move = (reqId: string, queueId: string, direction = "up") => client.send({ type: "move_queued_message", reqId, queueId, direction });
    if (mode === "down") move("first", "a", "down");
    else move("first", "b");
    if (mode === "same pair") move("second", "a");
    if (mode === "next pair") move("second", "c");
    client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
    await client.wait(event => event.reqId === "barrier", "an unrelated answer");
    expect(client.events.some(event => event.reqId === "first" || event.reqId === "second")).toBe(false);
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(["a", "b", "c"]);
    // The third message must not jump over the two being moved.
    expect(convStore.getQueuedMessages(id, { forDelivery: true }).map(entry => entry.id)).toEqual(stop ? ["a"] : []);
    if (mode === "later snapshot") convStore.removeQueuedMessageById("c");
    if (mode === "removed") convStore.removeQueuedMessageById("a");
    disk.release();
    expect((await client.wait(event => event.reqId === "first", "the move")).type).toBe(refused ? "error" : "ack");
    if (mode.endsWith("pair")) expect((await client.wait(event => event.reqId === "second", "the second move")).type).toBe("ack");
    const expected = mode === "later snapshot" ? ["a", "b"] : mode === "removed" ? ["b", "c"]
      : mode === "next pair" ? ["b", "c", "a"] : refused || mode === "same pair" ? ["a", "b", "c"] : ["b", "a", "c"];
    expect(convStore.getQueuedMessages(id, { forDelivery: true }).map(entry => entry.text)).toEqual(expected);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(expected);
  } finally {
    disk.release();
    allow?.();
    stop?.();
    convStore.clearQueuedMessages(id);
    convStore.clearActiveJob(id);
  }
});

test.each(["selected", "neighbour", "batch", "refused batch"])("a move during admission cannot be acknowledged and ignored (%s)", async mode => {
  const { id, client } = await opened();
  const batch = mode.endsWith("batch");
  // An idle queue pump can take the first entry between setup writes.
  // Give the whole queue to the scripted turn that owns the handoff.
  answer = async round => {
    if (round === 1) {
      for (const key of ["a", "b", "c"]) {
        await convStore.pushQueuedMessage(id, key, !batch || key === "a" ? "message-end" : "next-turn", undefined, null, undefined, key);
      }
    }
    return reply("done");
  };
  const allow = mode === "refused batch" ? refuseWrites(path, "INSERT ON queued_messages", "NEW.id='c' AND NEW.position=0") : undefined;
  let moved: Json | undefined;
  const real = loader.prepareArchiveHashes;
  const prepare = spyOn(loader, "prepareArchiveHashes").mockImplementation(async messages => {
    // During the first prompt's preflight, or after it was stored when the
    // other two are still preparing their rewind checkpoints as one batch.
    if (!moved && (batch ? messages.at(-1)?.metadata?.queueEntryId === "a" : requests.length === 1)) {
      client.send({ type: "move_queued_message", reqId: "move", queueId: batch ? "c" : mode === "selected" ? "a" : "b",
        direction: mode === "selected" ? "down" : "up" });
      moved = await client.wait(event => event.reqId === "move", "the queue move");
    }
    return real(messages);
  });
  try {
    expect((await orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, callbacks)).ok).toBe(true);
    expect(moved?.type).toBe(mode === "batch" ? "ack" : "error");
    const order = mode === "batch" ? ["a", "c", "b"] : ["a", "b", "c"];
    expect(stored(id).filter(value => order.includes(value))).toEqual(order);
    expect(requests.at(-1)!.slice(-3)).toEqual(order);
    expect(convStore.getQueuedMessages(id)).toEqual([]);
  } finally {
    prepare.mockRestore();
    allow?.();
  }
});

test.each(["saved", "refused"])("a handoff waits for an earlier queue move (%s)", async mode => {
  const { id, client } = await opened();
  const allow = mode === "refused" ? refuseWrites(path, "INSERT ON queued_messages", "NEW.id='b' AND NEW.position=0") : undefined;
  const gate = Promise.withResolvers<void>();
  const save = persistence.saveQueuedMessages;
  const blocked = spyOn(persistence, "saveQueuedMessages");
  answer = async round => {
    if (round === 1) {
      for (const key of ["a", "b"]) await convStore.pushQueuedMessage(id, key, "message-end", undefined, null, undefined, key);
      blocked.mockImplementationOnce(async entries => {
        await gate.promise;
        await save(entries);
      });
      client.send({ type: "move_queued_message", queueId: "b", reqId: "move", direction: "up" });
      await until(() => !!convStore.queuedMessageEdit("b"), "the blocked swap");
    }
    return reply("done");
  };
  try {
    const running = orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, callbacks);
    await until(() => convStore.isStreamHandoffActive(id) && !!convStore.queuedMessageEdit("b"), "the pending handoff");
    gate.resolve();
    expect((await running).ok).toBe(true);
    expect((await client.wait(event => event.reqId === "move", "the move")).type).toBe(mode === "saved" ? "ack" : "error");
    expect(stored(id).filter(value => value === "a" || value === "b")).toEqual(mode === "saved" ? ["b", "a"] : ["a", "b"]);
    expect(convStore.getQueuedMessages(id)).toEqual([]);
  } finally {
    gate.resolve();
    blocked.mockRestore();
    allow?.();
  }
});

test("refused preflight leaves a selected queue entry movable", async () => {
  const { id, client } = await opened();
  convStore.suspendQueuedMessageDelivery(id);
  const prepare = spyOn(loader, "prepareArchiveHashes").mockRejectedValueOnce(new Error("archive temporarily unavailable"));
  try {
    for (const key of ["a", "b"]) await convStore.pushQueuedMessage(id, key, "message-end", undefined, null, undefined, key);
    const result = await orchestrator.orchestrateSendMessage(server, null, undefined, id, "a", ++clock, callbacks, undefined, { queueEntryId: "a" });
    expect(result.error).toContain("archive temporarily unavailable");
    client.send({ type: "move_queued_message", reqId: "move", queueId: "a", direction: "down" });
    expect((await client.wait(event => event.reqId === "move", "the new move")).type).toBe("ack");
    expect(persistence.loadQueuedMessages().map(entry => entry.id)).toEqual(["b", "a"]);
    expect(requests).toEqual([]);
  } finally {
    prepare.mockRestore();
    convStore.clearQueuedMessages(id);
    convStore.resumeQueuedMessageDelivery(id);
  }
});

test("a refused global move retains both chats' queue positions", async () => {
  const { id, client } = await opened();
  const other = convStore.generateId();
  ids.push(other);
  convStore.create(other, "openai", "gpt-6.1-sol", "other");
  convStore.setActiveJob(id, new AbortController(), ++clock);
  await convStore.pushGlobalIdleQueuedMessage(id, "first", undefined, { id: "first" });
  await convStore.pushGlobalIdleQueuedMessage(other, "second", undefined, { id: "second" });
  const allow = refuseWrites(path, "INSERT ON queued_messages", "NEW.id = 'second' AND NEW.position = 0");
  try {
    client.send({ type: "move_queued_message", reqId: "move", queueId: "first", direction: "down" });
    expect((await client.wait(event => event.reqId === "move", "the refused move")).type).toBe("error");
    expect(convStore.listQueuedMessages().map(entry => entry.id)).toEqual(["first", "second"]);
    expect([...queued()]).toEqual(["first", "second"]);
  } finally {
    allow();
    for (const chat of [id, other]) convStore.clearQueuedMessages(chat);
    convStore.clearActiveJob(id);
  }
});

test("a move immediately following queue admission waits for the new entry", async () => {
  const { id, client, queue, finish } = await busy();
  try {
    queue("earlier");
    await client.wait(e => e.reqId === "earlier", "the first entry");
    queue("later");
    client.send({ type: "move_queued_message", reqId: "move", queueId: id + ":later", direction: "up" });
    const move = await client.wait(e => e.reqId === "move", "the move");
    await client.wait(e => e.reqId === "later", "the second entry");
    expect(move.type).toBe("ack");
    expect([...queued()]).toEqual(["later", "earlier"]);
  } finally {
    await finish();
  }
});

test.each(["reparent", "withdraw"])("%s while a parent is storing its queued notice leaves exactly one delivery", async action => {
  const { id, client } = await opened();
  const child = convStore.generateId(), manager = convStore.generateId();
  ids.push(child, manager);
  for (const chat of [child, manager]) convStore.create(chat, "openai", "gpt-6.1-sol", "saves");
  for (const chat of [id, manager]) convStore.setActiveJob(chat, new AbortController(), ++clock);
  const runtime = getSubagentNotificationRuntime(server)!;
  const notice = runtime.begin({ convId: id }, child, "report", ++clock, 1);
  runtime.complete(child, { ok: true, blocks: [{ type: "text", text: "finished" }] });
  await convStore.queuedChangesStored();
  const [entry] = convStore.getQueuedMessages(id);
  expect(entry.subagentNotificationId).toBe(notice.id);
  const disk = await stopDisk(path);
  convStore.clearActiveJob(id);
  const turn = orchestrator.orchestrateSendMessage(server, null, undefined, id, entry.text, ++clock, callbacks, undefined,
    { queueEntryId: entry.id, subagentNotificationId: notice.id, automation: entry.automation });
  try {
    await until(() => prompts(id).includes(entry.text) && convStore.saving(id), "the notice to enter the old parent's transcript");
    if (action === "reparent") expect(runtime.retarget!(child, id, manager, 1)).toBe(0);
    else {
      client.send({ type: "unqueue_message", reqId: "withdraw", queueId: entry.id });
      client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
      await client.wait(event => event.reqId === "barrier", "the unrelated answer");
      expect(client.events.some(event => event.reqId === "withdraw")).toBe(false);
      expect(convStore.getQueuedMessageById(entry.id)).toBeDefined();
    }
  } finally {
    disk.release();
    await turn;
    convStore.clearActiveJob(manager);
    removePendingSubagentNotificationsForConversation(child);
  }
  if (action === "withdraw") await client.wait(event => event.reqId === "withdraw" && event.type === "ack", "the late cancellation");
  expect(stored(id).filter(value => value === entry.text)).toHaveLength(1);
  expect(convStore.getQueuedMessages(manager)).toEqual([]);
});

test.each(["edit", "pullback", "refused edit", "refused pullback"])(
  "a queued prompt starts writing between lookup and %s", async mode => {
    const { id } = await opened();
    const refused = mode.startsWith("refused");
    const edit = mode.endsWith("edit");
    const queueId = crypto.randomUUID();
    // Admit it explicitly below. Keep the idle pump away during setup and
    // after a refused prompt until the waiting change is settled.
    convStore.suspendQueuedMessageDelivery(id);
    await convStore.pushQueuedMessage(id, "original", "next-turn", undefined, null, undefined, queueId);
    await convStore.allStored();
    const allow = refused ? refuseMessages(path, "original") : undefined;
    const target = { subscriptions: new Set([id]) } as ConnectedClient;
    const replies: Json[] = [];
    const sendTo = server.sendTo.bind(server);
    const send = spyOn(server, "sendTo").mockImplementation((client, event, measureBytes) => {
      if (client !== target) return sendTo(client, event, measureBytes);
      replies.push(event);
      return 0;
    });
    let change: Promise<void> | undefined;
    // Let the command look up the entry before it is reserved. The
    // prompt then starts saving while the command resumes from its lookup.
    const hold = convStore.holdQueuedInputs;
    const read = spyOn(convStore, "holdQueuedInputs").mockImplementationOnce(inputs => {
      expect(inputs).toEqual([{ id: queueId }]);
      change = handle(target, edit
        ? { type: "update_queued_message", reqId: "change", queueId, text: "correction", timing: "next-turn" }
        : { type: "unqueue_message", reqId: "change", queueId, requirePresent: true });
      return hold(inputs);
    });
    try {
      const turn = orchestrator.orchestrateSendMessage(server, null, undefined, id, "original", ++clock, callbacks, undefined, { queueEntryId: queueId });
      if (refused) await expect(turn).rejects.toThrow("Could not save the message");
      else expect((await turn).ok).toBe(true);
      await change;
      expect(replies.find(event => event.reqId === "change")?.type).toBe(refused ? "ack" : "error");
      expect(stored(id).filter(text => text === "original")).toHaveLength(refused ? 0 : 1);
      expect(convStore.getQueuedMessageById(queueId)?.text).toBe(refused && edit ? "correction" : undefined);
    } finally {
      read.mockRestore();
      send.mockRestore();
      allow?.();
      convStore.clearQueuedMessages(id);
      convStore.resumeQueuedMessageDelivery(id);
    }
  });

test("input joining an ordinary queued successor holds its entry only through the prompt save", async () => {
  const { id } = await opened();
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  answer = async round => {
    if (round === 1) {
      await convStore.pushQueuedMessage(id, "first queued", "message-end", undefined, null, undefined, first);
      await convStore.pushQueuedMessage(id, "next queued", "next-turn", undefined, null, undefined, second);
    }
    return reply("done");
  };
  const captured: string[] = [];
  const append = convStore.appendMessages;
  const record = spyOn(convStore, "appendMessages").mockImplementation((chat, messages, options) => {
    for (const message of messages) {
      const key = message.metadata?.queueEntryId;
      if (key && convStore.storingTakenMessage(key)) captured.push(key);
    }
    return append(chat, messages, options);
  });
  try {
    expect((await orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, callbacks)).ok).toBe(true);
    expect(captured).toEqual([first, second]);
    expect(convStore.storingTakenMessage(first)).toBeUndefined();
    expect(convStore.storingTakenMessage(second)).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1].slice(-2)).toEqual(["first queued", "next queued"]);
  } finally { record.mockRestore(); }
});

test.each(["edit", "pullback", "legacy", "confirmed edit", "confirmed pullback"])(
  "a pending provider offer cannot silently discard a queue change (%s)", async action => {
    const { id, client } = await opened();
    const queueId = crypto.randomUUID();
    let response: Json | undefined;
    const confirmed = action.startsWith("confirmed");
    const editing = action.endsWith("edit");
    const scripted: orchestrator.OrchestrationCallbacks = {
      ...callbacks,
      streamMessageFn: async (_provider, _messages, _model, stream, options) => {
        const source = options!.queuedInput!;
        const unsubscribe = source.subscribe(() => {}, {
          has: offered => offered === queueId,
          withdraw: confirmed ? async (_id, change) => change() : undefined,
        });
        try {
          await convStore.pushQueuedMessage(id, "original", "next-turn", undefined, null, undefined, queueId);
          const offered = source.pending();
          if (editing) client.send({ type: "update_queued_message", reqId: "change", queueId, text: "corrected", timing: "next-turn" });
          else client.send({ type: "unqueue_message", reqId: "change", queueId, ...(action !== "legacy" ? { requirePresent: true } : {}) });
          response = await client.wait(event => event.reqId === "change", "the queue change");
          // Already in transit to the provider. Only a confirmed withdrawal
          // can stop this version from showing up in a late receipt.
          if (!confirmed || editing) await stream.onQueuedInput!(confirmed ? source.pending() : offered);
        } finally {
          unsubscribe();
        }
        return reply("done");
      },
    };
    const outcome = await orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, scripted);
    expect(outcome.ok).toBe(true);
    expect(response?.type).toBe(confirmed || action === "legacy" ? "ack" : "error");
    const delivered = stored(id).filter(value => value === "original" || value === "corrected");
    expect(delivered).toEqual(!confirmed ? ["original"] : editing ? ["corrected"] : []);
    expect(convStore.getQueuedMessages(id)).toEqual([]);
  });

test("a pending withdrawal affects only its own entry and cannot change the queue after Stop", async () => {
  const { id, client } = await opened();
  const other = convStore.generateId();
  ids.push(other);
  convStore.create(other, "openai", "gpt-6.1-sol", "other");
  const release = Promise.withResolvers<void>();
  let started = false;
  const unsubscribe = convStore.observeQueuedMessages(() => {}, id, {
    has: entry => entry !== "second",
    withdraw: async (_entry, change) => {
      started = true;
      await release.promise;
      return change();
    },
  });
  for (const chat of [id, other]) convStore.setActiveJob(chat, new AbortController(), ++clock);
  try {
    for (const key of ["offered", "second", "other"]) {
      await convStore.pushQueuedMessage(key === "other" ? other : id, key, "next-turn", undefined, null, undefined, key);
      client.send({ type: "update_queued_message", queueId: key, reqId: key, text: "edited", timing: "next-turn" });
      if (key === "offered") {
        await until(() => started || client.events.some(event => event.reqId === key), "the withdrawal request");
        expect(started).toBe(true);
      } else expect((await client.wait(event => event.reqId === key, "the unrelated edit")).type).toBe("ack");
    }
    unsubscribe();
    release.resolve();
    expect((await client.wait(event => event.reqId === "offered", "the stale edit")).type).toBe("error");
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(["offered", "edited"]);
    expect(convStore.getQueuedMessages(other).map(entry => entry.text)).toEqual(["edited"]);
  } finally {
    release.resolve();
    unsubscribe();
    for (const chat of [id, other]) {
      convStore.clearQueuedMessages(chat);
      convStore.clearActiveJob(chat);
    }
  }
});

test.each(["no receipt", "refused prompt", "rejected before move"])("a report offered during reparent is delivered once (%s)", async mode => {
  const { id } = await opened();
  const child = convStore.generateId(), manager = convStore.generateId();
  ids.push(child, manager);
  for (const chat of [child, manager]) convStore.create(chat, "openai", "gpt-6.1-sol", "saves");
  for (const chat of [id, manager]) convStore.setActiveJob(chat, new AbortController(), ++clock);
  const runtime = getSubagentNotificationRuntime(server)!;
  runtime.begin({ convId: id }, child, "report", ++clock, 1);
  runtime.complete(child, { ok: true, blocks: [{ type: "text", text: "finished" }] });
  await convStore.queuedChangesStored();
  const [entry] = convStore.getQueuedMessages(id);
  const rejected = mode === "rejected before move";
  const unsubscribe = convStore.observeQueuedMessages(() => {}, id, { has: key => key === entry.id && !rejected });
  try {
    expect(runtime.retarget!(child, id, manager, 1)).toBe(rejected ? 1 : 0);
    unsubscribe();
    const recipient = rejected ? manager : id;
    const [pending] = convStore.getQueuedMessages(recipient);
    expect(pending.subagentNotificationId).toBe(entry.subagentNotificationId);
    expect(convStore.getQueuedMessages(rejected ? id : manager)).toEqual([]);
    convStore.clearActiveJob(recipient);
    const deliver = () => orchestrator.orchestrateSendMessage(server, null, undefined, recipient, pending.text, ++clock, callbacks, undefined,
      { queueEntryId: pending.id, subagentNotificationId: pending.subagentNotificationId, automation: pending.automation });
    if (mode === "refused prompt") {
      const allow = refuseMessages(path, "finished");
      try { await expect(deliver()).rejects.toThrow("Could not save the message"); } finally { allow(); }
      expect(convStore.getQueuedMessages(recipient)).toHaveLength(1);
    }
    expect((await deliver()).ok).toBe(true);
    runtime.deliverReady(child);
    await convStore.queuedChangesStored();
    expect([...stored(id), ...stored(manager)].filter(value => value === entry.text)).toHaveLength(1);
    expect([...convStore.getQueuedMessages(id), ...convStore.getQueuedMessages(manager)]).toEqual([]);
  } finally {
    unsubscribe();
    removePendingSubagentNotificationsForConversation(child);
    for (const chat of [id, manager]) {
      convStore.clearQueuedMessages(chat);
      convStore.clearActiveJob(chat);
    }
  }
});

test.each(["edit", "reparent", "withdraw by text", "pull back"])("%s after a provider took a queued report but before the prompt save starts", async action => {
  const { id, client } = await opened();
  const child = convStore.generateId(), manager = convStore.generateId();
  ids.push(child, manager);
  for (const chat of [child, manager]) convStore.create(chat, "openai", "gpt-6.1-sol", "saves");
  convStore.setActiveJob(manager, new AbortController(), ++clock);
  const runtime = getSubagentNotificationRuntime(server)!;
  let moved: number | undefined, response: Json | undefined, original: string | undefined, remained = false;
  const scripted: orchestrator.OrchestrationCallbacks = {
    ...callbacks,
    streamMessageFn: async (_provider, _messages, _model, stream, options) => {
      runtime.begin({ convId: id }, child, "report", ++clock, 1);
      runtime.complete(child, { ok: true, blocks: [{ type: "text", text: "finished" }] });
      await convStore.queuedChangesStored();
      const inputs = options!.queuedInput!.pending();
      original = inputs[0].text;
      // A cold archive hash lookup separates the provider's receipt from the first disk save.
      const gate = Promise.withResolvers<void>();
      const prepare = spyOn(loader, "prepareArchiveHashes").mockImplementationOnce(() => gate.promise);
      const claimed = stream.onQueuedInput!(inputs);
      try {
        if (action === "reparent") moved = runtime.retarget!(child, id, manager, 1);
        else {
          if (action === "edit") client.send({ type: "update_queued_message", reqId: "change", queueId: inputs[0].id, text: "edited", timing: "next-turn" });
          else if (action === "pull back") client.send({ type: "unqueue_message", reqId: "change", queueId: inputs[0].id, requirePresent: true });
          else client.send({ type: "unqueue_message", reqId: "change", convId: id, text: original });
          client.send({ type: "get_history_revisions", reqId: "barrier", convIds: [] });
          await client.wait(event => event.reqId === "barrier", "the unrelated answer");
          remained = convStore.getQueuedMessageById(inputs[0].id)?.text === original;
        }
      } finally {
        gate.resolve();
        prepare.mockRestore();
        await claimed;
      }
      if (action !== "reparent") response = await client.wait(event => event.reqId === "change", "the late queue change");
      return reply("read the report");
    },
  };
  try {
    const outcome = await orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, scripted);
    expect(outcome.ok).toBe(true);
    expect(stored(id).filter(value => value === original)).toHaveLength(1);
    if (action === "reparent") expect(moved).toBe(0);
    else {
      expect(remained).toBe(true);
      expect(response?.type).toBe(action === "withdraw by text" ? "ack" : "error");
    }
    expect(convStore.getQueuedMessages(manager)).toEqual([]);
  } finally {
    convStore.clearActiveJob(manager);
    removePendingSubagentNotificationsForConversation(child);
  }
});

test("a queue insert refused after provider receipt does not reject the prompt that reached history", async () => {
  const { id } = await opened();
  const allow = refuseWrites(path, "INSERT ON queued_messages", "instr(NEW.payload_json, 'taken first')");
  let accepted: boolean | undefined, refused = false;
  const scripted: orchestrator.OrchestrationCallbacks = {
    ...callbacks,
    streamMessageFn: async (_provider, _messages, _model, stream, options) => {
      const delivery = convStore.pushQueuedMessage(id, "taken first", "next-turn").then(() => true, () => false);
      const save = convStore.queuedChangesStored();
      const gate = Promise.withResolvers<void>();
      const prepare = spyOn(loader, "prepareArchiveHashes").mockImplementationOnce(() => gate.promise);
      const claimed = stream.onQueuedInput!(options!.queuedInput!.pending());
      try {
        await save?.catch(() => { refused = true; });
        await persistence.saved(id);
      } finally {
        gate.resolve();
        prepare.mockRestore();
        await claimed;
      }
      accepted = await delivery;
      return reply("read it");
    },
  };
  try {
    const outcome = await orchestrator.orchestrateSendMessage(server, null, undefined, id, "second", ++clock, scripted);
    expect(outcome.ok).toBe(true);
    expect(refused).toBe(true);
    expect(stored(id).filter(value => value === "taken first")).toHaveLength(1);
    expect(accepted).toBe(true);
    expect(convStore.getQueuedMessages(id)).toEqual([]);
  } finally {
    allow();
  }
});

test.each(["another task", "another question", "no change", "refused"])("a report being queued only answers its own request on success (%s)", async change => {
  const { id } = await opened();
  const child = convStore.generateId();
  ids.push(child);
  convStore.create(child, "openai", "gpt-6.1-sol", "child");
  convStore.setSubagentPolicy(child, { parentConversationId: id, allowEdits: true, parentSystemInstructions: "", depth: 1 });
  await convStore.allStored();
  const exo = getExocortexToolRuntime(server)!;
  const runtime = getSubagentNotificationRuntime(server)!;
  runtime.begin({ convId: id }, child, "first question", ++clock, 1, true, "your message", true);
  const allow = change === "refused" ? refuseWrites(path, "INSERT ON queued_messages", "instr(NEW.payload_json, 'first answer')") : undefined;
  for (const chat of [id, child]) convStore.setActiveJob(chat, new AbortController(), ++clock);
  try {
    const disk = await stopDisk(path);
    const report = exo.execute({ message: { conversation: "parent", text: "first answer" } }, child);
    let stopping: ReturnType<typeof exo.execute> | undefined;
    try {
      await until(() => convStore.getQueuedMessages(id).length === 1, "the report waiting for storage");
      if (change === "another task") {
        stopping = exo.execute({ abort: child }, id);
        await until(() => convStore.getActiveJob(child)?.signal.aborted === true, "stop of the first task");
        convStore.clearActiveJob(child);
        runtime.begin({ convId: id }, child, "replacement", ++clock, 1);
        convStore.setActiveJob(child, new AbortController(), ++clock);
      } else if (change === "another question") {
        runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: id }, "and the tests?", ++clock);
      }
    } finally {
      disk.release();
    }
    if (stopping) expect((await stopping).isError).toBe(false);
    expect((await report).isError).toBe(change === "refused");
    convStore.clearActiveJob(child);
    runtime.complete(child, { ok: true, blocks: [{ type: "text", text: "later answer" }] });
    await convStore.queuedChangesStored();
    const messages = convStore.getQueuedMessages(id);
    expect(messages).toHaveLength(change === "no change" || change === "refused" ? 1 : 2);
    if (change !== "refused") expect(messages[0].text).toEndWith("first answer");
    if (change !== "no change") expect(messages.at(-1)?.text).toContain("later answer");
  } finally {
    allow?.();
    for (const chat of [id, child]) convStore.clearActiveJob(chat);
    removePendingSubagentNotificationsForConversation(child);
  }
});
