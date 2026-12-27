import { describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonServer, broadcastUsageUpdate, type ConnectedClient } from "./server";
import type { Command, HistoryUpdatedEvent, TokenStatsSnapshot } from "./protocol";
import { LineSplitter } from "./line-splitter";

function client(): ConnectedClient {
  return {
    id: "test", lines: new LineSplitter(), capabilities: new Set(), subscriptions: new Set(),
    socket: { destroyed: false, write: () => true } as unknown as Socket,
  };
}

describe("subscription lifetime", () => {
  test("deleting an open conversation releases all views before undo can restore it", () => {
    const server = new DaemonServer("unused", () => {});
    const viewer = client();
    (server as any).clients.set(viewer.id, viewer);
    const changes: boolean[] = [];
    server.onSubscriptionChanged((_, id, subscribed) => {
      if (id === "gone") changes.push(subscribed);
    });
    server.subscribe(viewer, "kept", true, true);
    server.subscribe(viewer, "gone", true, true);
    server.broadcast({ type: "conversation_deleted", convId: "gone" });

    expect(server.hasSubscribers("gone")).toBe(false);
    expect([...viewer.foldedSubscriptions!]).toEqual(["kept"]);
    expect([...viewer.chatSubscriptions!]).toEqual(["kept"]);
    server.unsubscribe(viewer, "gone"); // A client can also leave explicitly.
    server.subscribe(viewer, "gone");
    expect(changes).toEqual([true, false, true]);
  });

  test("a hidden deletion reaches subscribers once and releases even the separately answered requester", () => {
    const server = new DaemonServer("unused", () => {});
    server.setHiddenConversationFilter(() => true);
    const received: string[] = [];
    function add(id: string) {
      const connection = client();
      connection.id = id;
      connection.socket.write = () => { received.push(id); return true; };
      (server as any).clients.set(id, connection);
      return connection;
    }
    const owner = add("owner");
    owner.app = { name: "demo" };
    server.subscribe(owner, "hidden");
    server.subscribe(add("watcher"), "hidden");
    add("other");
    const event = { type: "conversation_deleted", convId: "hidden" } as const;
    server.sendTo(owner, { ...event, reqId: "request" });
    server.broadcastExcept(event, owner);
    expect(received).toEqual(["owner", "watcher"]);
    expect(server.hasSubscribers("hidden")).toBe(false);
  });

  test("commands completing after disconnect cannot restart a watch or release it twice", () => {
    const server = new DaemonServer("unused", () => {});
    const socket = new EventEmitter();
    (server as any).onConnection(socket);
    const viewer = server.clientList()[0]!;
    const changes: string[] = [];
    server.onSubscriptionChanged((_, id, subscribed) => changes.push((subscribed ? "+" : "-") + id));
    server.subscribe(viewer, "open", true, true);
    socket.emit("close");
    server.unsubscribe(viewer, "open");
    server.subscribe(viewer, "late", true, true);
    expect(changes).toEqual(["+open", "-open"]);
    expect(viewer.subscriptions.size).toBe(0);
    expect(viewer.foldedSubscriptions?.size).toBe(0);
    expect(viewer.chatSubscriptions?.size).toBe(0);
  });
});

describe("shared event encoding", () => {
  function viewers() {
    const server = new DaemonServer("unused", () => {});
    const deliveries: string[][] = [];
    const clients = Array.from({ length: 4 }, (_, i) => {
      const peer = client();
      peer.hasState = true;
      peer.id = String(i);
      const rows: string[] = [];
      deliveries.push(rows);
      peer.socket.write = chunk => { rows.push(String(chunk)); return true; };
      (server as any).clients.set(peer.id, peer);
      server.subscribe(peer, "one");
      return peer;
    });
    return { server, clients, deliveries };
  }

  test("one encoding per send, with fresh bytes on the next broadcast", () => {
    const { server, clients, deliveries } = viewers();
    let reads = 0, text = "first";
    const event = { type: "system_message" as const, convId: "one", get text() { reads++; return text; } };
    server.sendToSubscribers("other", event);
    expect(reads).toBe(0);
    server.sendToSubscribers("one", event);
    expect(reads).toBe(1);
    text = "second";
    server.broadcastExcept(event, clients[0]);
    expect(reads).toBe(2);
    expect(deliveries.map(rows => rows.map(line => JSON.parse(line).text))).toEqual([
      ["first"], ["first", "second"], ["first", "second"], ["first", "second"],
    ]);
  });

  test("one encoding for each sidebar format", () => {
    const { server, clients, deliveries } = viewers();
    for (const peer of clients.slice(0, 2)) peer.capabilities.add("sidebar-state-patch");
    let old = 0, modern = 0;
    server.broadcastSidebarStatePatched({ type: "sidebar_state_patched", get folders() { modern++; return []; } },
      () => ({ type: "conversation_moved", conversations: [], get folders() { old++; return []; } }));
    expect([old, modern]).toEqual([1, 1]);
    expect(deliveries.map(rows => JSON.parse(rows[0]).type)).toEqual([
      "sidebar_state_patched", "sidebar_state_patched", "conversation_moved", "conversation_moved",
    ]);
  });

  test("one peer's cached queue images never replace bytes for a new peer", () => {
    const { server, clients, deliveries } = viewers();
    for (const peer of clients.slice(0, 3)) peer.capabilities.add("queue-image-reuse");
    const image = { base64: "A".repeat(64 * 1024), mediaType: "image/png" as const, sizeBytes: 49152 };
    const event = { type: "queue_updated" as const, messages: [
      { id: "q", convId: "one", timing: "next-turn" as const, source: "daemon" as const, text: "my photo", createdAt: 1, images: [image] },
    ] };
    server.sendTo(clients[0], event);
    server.sendTo(clients[2], event);
    server.broadcast(event);
    expect(deliveries.map(rows => JSON.parse(rows.at(-1)!).messages[0].images[0].base64.length)).toEqual([0, 65536, 0, 65536]);
  });
});

test("refresh elision follows the subscription on each client, including a same-chat reload", () => {
  const server = new DaemonServer("unused", () => {});
  const event: HistoryUpdatedEvent = {
    type: "history_updated", convId: "c", historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: 1,
    hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false, entries: [
      { type: "ai", metadata: null, blocks: [
        { type: "thinking", text: "long plan" },
        { type: "tool_call", toolName: "bash", toolCallId: "t", input: {}, summary: "echo" },
      ] },
    ],
  };
  function watch(id: string, folded: boolean, capable: boolean) {
    const connection = client();
    connection.capabilities.add("history-pagination");
    connection.capabilities.add("history-block-pagination");
    if (capable) connection.capabilities.add("history-folded-elision");
    const received: HistoryUpdatedEvent[] = [];
    connection.socket = { write: (line: string) => received.push(JSON.parse(line)) } as unknown as Socket;
    (server as any).clients.set(id, connection);
    server.subscribe(connection, "c", folded);
    return { connection, received };
  }
  const chat = watch("a", true, true), work = watch("b", false, true), old = watch("c", true, false);
  const compact = watch("d", true, true);
  compact.connection.capabilities.add("history-chat-ranges");
  server.subscribe(compact.connection, "c", true, true);
  server.sendHistoryUpdatedToSubscribers("c", event, event);
  // A result can arrive beyond a notice or page boundary. The unfinished
  // tool retains only its identity and a reference to its hidden details.
  expect(compact.received[0]?.entries[0]).toMatchObject({
    blocks: [
      { type: "thinking", text: "", elided: { entry: 0, block: 0, end: 1 } },
      { type: "tool_call", toolCallId: "t", toolName: "bash", input: {}, summary: "", elided: { entry: 0, block: 1 } },
    ],
  });
  const first = chat.received[0]?.entries[0];
  if (first?.type !== "ai") throw new Error("missing folded turn");
  expect(first.blocks[0]).toEqual({ type: "thinking", text: "", elided: { entry: 0, block: 0 } });
  expect(chat.received[0]?.hasOlderHistory).toBe(false);
  expect(work.received[0]).toEqual(event);
  expect(old.received[0]).toEqual(event);
  server.subscribe(compact.connection, "c", true, false);
  server.subscribe(chat.connection, "c", false);
  server.sendHistoryUpdatedToSubscribers("c", event, event);
  expect(chat.received[1]).toEqual(event);
  expect(compact.received[1]).toEqual(chat.received[0]);
  // Once the result is in the same entry, Chat folds the entire run again.
  server.subscribe(compact.connection, "c", true, true);
  const turn = event.entries[0]!;
  if (turn.type !== "ai") throw new Error("missing tool call");
  turn.blocks.push({ type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false });
  server.sendHistoryUpdatedToSubscribers("c", event, event);
  expect(compact.received[2]?.entries[0]).toMatchObject({
    blocks: [{ type: "thinking", text: "", elided: { entry: 0, block: 0, end: 3, tool: true } }],
  });
  server.unsubscribe(old.connection, "c");
  expect(old.connection.foldedSubscriptions?.has("c")).toBe(false);
});

test("queue images travel once per socket, again on change or re-add, and always for legacy clients", () => {
  const server = new DaemonServer("unused", () => {});
  const connection = client(), legacy = client(), reconnect = client();
  connection.capabilities.add("queue-image-reuse");
  reconnect.capabilities.add("queue-image-reuse");
  const image = { base64: "A".repeat(1024 * 1024), mediaType: "image/png" as const, sizeBytes: 786432 };
  const message = { id: "q1", convId: "one", timing: "next-turn" as const, source: "daemon" as const, text: "hello", createdAt: 1, images: [image] };
  const event = { type: "queue_updated" as const, messages: [message] };
  const send = (to: ConnectedClient) => server.sendTo(to, event, true);
  expect(send(connection)).toBeGreaterThan(image.base64.length);
  message.text = "edited";
  expect(send(connection)).toBeLessThan(512);
  expect(send(legacy)).toBeGreaterThan(image.base64.length);
  expect(send(reconnect)).toBeGreaterThan(image.base64.length);
  message.images = [{ ...image, base64: "B".repeat(image.base64.length) }];
  expect(send(connection)).toBeGreaterThan(image.base64.length);
  expect(send(connection)).toBeLessThan(512);
  server.sendTo(connection, { type: "queue_updated", messages: [] });
  expect(connection.queueImages).toBeUndefined();
  expect(send(connection)).toBeGreaterThan(image.base64.length);
});

describe("daemon replies during disconnect", () => {
  const event = { type: "tool_outputs_loaded" as const, reqId: "a", convId: "c", outputs: [] };

  test.skipIf(process.platform === "win32")("a late event cannot truncate a queued reply after peer FIN", async () => {
    const root = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "exo-fin-"));
    const endpoint = join(root, "s.sock");
    const joined = Promise.withResolvers<ConnectedClient>();
    const server = new DaemonServer(endpoint, connection => joined.resolve(connection));
    let peer: Socket | undefined;
    try {
      await server.start();
      peer = connect(endpoint);
      peer.write('{"type":"ping"}\n');
      const connection = await joined.promise;
      const reply = { type: "error" as const, message: "🍋".repeat(512 * 1024) };
      const expected = server.sendTo(connection, reply, true);
      const ended = once(connection.socket, "end");
      peer.end();
      await ended;
      // net ends the writable side on the next turn. The peer still wants the queued reply.
      await new Promise(resolve => setImmediate(resolve));
      server.sendTo(connection, { type: "ack", reqId: "late" });
      let bytes = 0;
      const received = once(peer, "end");
      peer.on("data", chunk => { bytes += chunk.length; });
      await received;
      expect(bytes).toBe(expected);
    } finally {
      peer?.destroy();
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an ended socket takes no new multipart replies while previous writes flush", async () => {
    const server = new DaemonServer("unused", () => {});
    const connection = client();
    const write = mock(() => true), next = mock(async () => null), close = mock(() => {});
    connection.socket = { destroyed: false, writableEnded: true, write } as unknown as Socket;
    server.sendWith(connection, event, "outputs", Buffer.from("1"));
    await server.sendRead(connection, event, "outputs", { head: true, next, close });
    expect(close).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  test("a cancelled client command waiting behind a multipart reply is never started", async () => {
    const server = new DaemonServer("unused", () => {});
    const connection = client();
    const writes: string[] = [];
    connection.socket.write = chunk => { writes.push(String(chunk)); return true; };
    const command = { type: "client_exec_request" as const, execId: "first", command: "true", timeoutMs: 10_000 };
    server.sendTo(connection, command);
    const read = server.sendRead(connection, event, "outputs", { head: true, next: async () => null, close() {} });
    // A stop for a previously sent command still has to reach the client.
    const stop = { type: "client_exec_cancel" as const, execId: "first" };
    server.sendTo(connection, stop);
    server.sendTo(connection, { ...command, execId: "withdrawn" });
    server.sendWith(connection, { ...event, reqId: "second" }, "outputs", Buffer.from("1"));
    const kept = { ...command, execId: "kept" };
    server.sendTo(connection, kept);
    server.sendTo(connection, { ...stop, execId: "withdrawn" });
    await read;

    expect(writes.join("").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      command, event, stop, { ...event, reqId: "second", outputs: [1] }, kept,
    ]);
  });

  test("close during backpressure releases both reads without fetching another piece or flushing held lines", async () => {
    const server = new DaemonServer("unused", () => {});
    const connection = client();
    const write = mock((data: string | Uint8Array) => typeof data === "string");
    const socket = Object.assign(new EventEmitter(), { destroyed: false, write });
    connection.socket = socket as unknown as Socket;
    const next = mock(async () => Buffer.from("1")), close = mock(() => {});
    const first = server.sendRead(connection, event, "outputs", { head: true, next, close });
    const second = server.sendRead(connection, event, "outputs", { head: true, next, close });
    server.sendTo(connection, { type: "ack", reqId: "held" });
    await Promise.resolve();
    expect(socket.listenerCount("drain")).toBe(1);
    socket.destroyed = true;
    socket.emit("close");
    await Promise.all([first, second]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2); // header and first piece
    expect(connection.held).toBeUndefined();
    expect(socket.listenerCount("drain")).toBe(0);
  });
});

describe("daemon JSON-lines Unicode transport", () => {
  test("preserves commands across every possible multibyte split", () => {
    const text = "🐋 café 日本語";
    const bytes = Buffer.from(JSON.stringify({ type: "send_message", convId: "test", text, startedAt: 1 }) + "\n");
    for (let split = 1; split < bytes.length; split++) {
      const commands: Command[] = [];
      const server = new DaemonServer("unused", (_client, command) => { commands.push(command); });
      const connection = client();
      (server as any).onData(connection, bytes.subarray(0, split));
      (server as any).onData(connection, bytes.subarray(split));
      expect(commands).toEqual([{ type: "send_message", convId: "test", text, startedAt: 1 }]);
    }
  });

  test("keeps incomplete characters isolated between clients", () => {
    const commands: Command[] = [];
    const server = new DaemonServer("unused", (_client, command) => { commands.push(command); });
    const first = client(), second = client();
    const bytes = Buffer.from('{"type":"rename_conversation","convId":"test","title":"🐋"}\n');
    const split = bytes.indexOf(Buffer.from("🐋")) + 1;
    (server as any).onData(first, bytes.subarray(0, split));
    (server as any).onData(second, bytes);
    (server as any).onData(first, bytes.subarray(split));
    expect(commands).toEqual([
      { type: "rename_conversation", convId: "test", title: "🐋" },
      { type: "rename_conversation", convId: "test", title: "🐋" },
    ]);
  });

  test("accepts fragmented Unicode over a real disposable socket/pipe", async () => {
    const root = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "exo-wire-"));
    const endpoint = process.platform === "win32"
      ? `\\\\.\\pipe\\exo-wire-test-${process.pid}-${Math.random().toString(36).slice(2)}`
      : join(root, "test.sock");
    let received: Command | undefined;
    const server = new DaemonServer(endpoint, (client, command) => {
      received = command;
      server.sendTo(client, { type: "ack", reqId: "reqId" in command ? command.reqId : undefined });
    });
    let socket: Socket | undefined;
    try {
      await server.start();
      socket = connect(endpoint);
      await new Promise<void>((done, fail) => { socket!.once("connect", done); socket!.once("error", fail); });
      const result = new Promise<string>((done, fail) => {
        socket!.once("data", data => done(data.toString("utf8")));
        socket!.once("error", fail);
      });
      const bytes = Buffer.from('{"type":"rename_conversation","reqId":"unicode","convId":"test","title":"🐋 café"}\n');
      const split = bytes.indexOf(Buffer.from("🐋")) + 1;
      socket.write(bytes.subarray(0, split));
      await new Promise<void>(done => setTimeout(done, 10));
      socket.write(bytes.subarray(split));
      expect(JSON.parse(await result)).toMatchObject({ type: "ack", reqId: "unicode" });
      expect(received).toMatchObject({ title: "🐋 café" });
    } finally {
      socket?.destroy();
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("daemon command handler failures", () => {
  function recordingClient(): { connection: ConnectedClient; events: any[] } {
    const events: any[] = [];
    const connection: ConnectedClient = {
      id: "test", lines: new LineSplitter(), capabilities: new Set(), subscriptions: new Set(),
      socket: { destroyed: false, write: (payload: string) => { events.push(JSON.parse(payload)); return true; } } as unknown as Socket,
    };
    return { connection, events };
  }

  test("a rejected async handler answers the request with an error instead of leaving it pending", async () => {
    const server = new DaemonServer("unused", async () => { throw new Error("NOT NULL constraint failed: queued_messages.timing"); });
    const { connection, events } = recordingClient();
    (server as any).onData(connection, Buffer.from('{"type":"queue_message","reqId":"r1","convId":"c1","text":"hi"}\n'));
    await Bun.sleep(0);
    expect(events).toEqual([{ type: "error", reqId: "r1", convId: "c1", message: "NOT NULL constraint failed: queued_messages.timing" }]);
  });

  test("a synchronous handler throw is not misreported as invalid JSON", () => {
    const server = new DaemonServer("unused", () => { throw new Error("boom"); });
    const { connection, events } = recordingClient();
    (server as any).onData(connection, Buffer.from('{"type":"ping","reqId":"r2"}\n{"type":"ping","reqId":"r3"}\n'));
    expect(events).toEqual([
      { type: "error", reqId: "r2", message: "boom" },
      { type: "error", reqId: "r3", message: "boom" },
    ]);
  });
});

test("a client that never asked for the state gets no updates of it; one that did gets them as before", () => {
  const server = new DaemonServer("unused", () => {});
  function connected(id: string, ...capabilities: Array<"sidebar-state-patch" | "sidebar-reorder-delta">) {
    const connection = client(), received: string[] = [];
    for (const capability of capabilities) connection.capabilities.add(capability);
    connection.socket = { write: (line: string) => received.push(JSON.parse(line).type) } as unknown as Socket;
    (server as any).clients.set(id, connection);
    return { connection, received };
  }
  const program = connected("a"), listed = connected("b"), tui = connected("c", "sidebar-state-patch", "sidebar-reorder-delta");
  for (const { connection, received } of [listed, tui]) {
    server.sendTo(connection, { type: "conversations_list", conversations: [], folders: [] });
    received.length = 0;
  }
  const whole = mock(() => ({ type: "conversation_moved" as const, conversations: [], folders: [] }));
  const renew = () => {
    server.broadcastSidebarStatePatched({ type: "sidebar_state_patched", folders: [] }, whole);
    server.broadcastSidebarItemsReordered({ type: "sidebar_items_reordered", updates: [] }, whole);
    server.broadcastLegacyTokenStats(() => ({}) as TokenStatsSnapshot);
    server.broadcast({ type: "queue_updated", messages: [] });
    server.broadcast({ type: "conversation_deleted", convId: "one" });
  };
  renew();
  // What concerns a single chat still reaches everyone: `exo` waits for such events.
  expect(program.received).toEqual(["conversation_deleted"]);
  expect(listed.received).toEqual(["conversation_moved", "conversation_moved", "token_stats", "queue_updated", "conversation_deleted"]);
  expect(tui.received).toEqual(["sidebar_state_patched", "sidebar_items_reordered", "token_stats", "queue_updated", "conversation_deleted"]);
  // With only such a program connected, the whole sidebar is not even put together.
  whole.mockClear();
  (server as any).clients.delete("b");
  renew();
  expect(whole).not.toHaveBeenCalled();
});

describe("token statistics fan-out", () => {
  function recordingClient(capabilities: string[] = []): ConnectedClient & { written: string[] } {
    const written: string[] = [];
    return {
      id: "c", lines: new LineSplitter(), capabilities: new Set(capabilities as never[]), subscriptions: new Set(), written, hasState: true,
      socket: { destroyed: false, write: (data: string) => { written.push(data); return true; } } as unknown as Socket,
    };
  }

  test("builds the snapshot once, and only for clients without token-stats-on-demand", () => {
    const server = new DaemonServer("unused", () => {});
    const legacyA = recordingClient(), legacyB = recordingClient(), capable = recordingClient(["token-stats-on-demand"]);
    (server as any).clients = new Map([["a", legacyA], ["b", legacyB], ["c", capable]]);
    let builds = 0;
    const snapshot = () => { builds++; return { updatedAt: 1, days: [] } as never; };
    server.broadcastLegacyTokenStats(snapshot);
    expect(builds).toBe(1);
    expect(legacyA.written.map(line => JSON.parse(line).type)).toEqual(["token_stats"]);
    expect(legacyB.written).toHaveLength(1);
    expect(capable.written).toHaveLength(0);

    (server as any).clients = new Map([["c", capable]]);
    server.broadcastLegacyTokenStats(snapshot);
    expect(builds).toBe(1);
  });
});

describe("update status fan-out", () => {
  test("pushes only to connections that declared update-status-push", () => {
    const server = new DaemonServer("unused", () => {});
    const record = (capabilities: string[]) => {
      const written: string[] = [];
      return { written, client: {
        id: "c", lines: new LineSplitter(), capabilities: new Set(capabilities as never[]), subscriptions: new Set(),
        socket: { destroyed: false, write: (data: string) => { written.push(data); return true; } } as unknown as Socket,
      } };
    };
    const legacy = record([]), capable = record(["update-status-push"]);
    (server as any).clients = new Map([["a", legacy.client], ["b", capable.client]]);
    server.broadcastUpdateStatus("restart_needed");
    expect(legacy.written).toHaveLength(0);
    expect(capable.written.map(line => JSON.parse(line))).toEqual([{ type: "update_status", status: "restart_needed" }]);
  });
});

describe("usage fan-out", () => {
  test("skips a broadcast identical to the provider's previous one", () => {
    const server = new DaemonServer("unused", () => {});
    const written: string[] = [];
    const connection = { ...client(), hasState: true, socket: { destroyed: false, write: (data: string) => { written.push(data); return true; } } as unknown as Socket };
    (server as any).clients = new Map([["a", connection]]);
    const usage = { fiveHour: { utilization: 10, resetsAt: 1 } } as never;
    broadcastUsageUpdate(server, "anthropic", usage);
    broadcastUsageUpdate(server, "anthropic", structuredClone(usage));
    broadcastUsageUpdate(server, "openai", usage);
    broadcastUsageUpdate(server, "anthropic", { fiveHour: { utilization: 11, resetsAt: 1 } } as never);
    broadcastUsageUpdate(server, "anthropic", null);
    expect(written.map(line => JSON.parse(line)).map(event => [event.provider, event.usage?.fiveHour?.utilization ?? null]))
      .toEqual([["anthropic", 10], ["openai", 10], ["anthropic", 11], ["anthropic", null]]);
  });
});

test("answered() waits for clients that are asking, and no longer than its limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "exo-answered-")), path = join(directory, "s.sock");
  let handled = 0;
  let ping = Promise.withResolvers<void>();
  const server = new DaemonServer(path, () => { handled++; ping.resolve(); });
  await server.start();
  const socket = connect(path);
  // Deliver a real request in each busy poll. A timer firing on the client
  // does not guarantee the server read anything before the poll ended.
  const interval = 10;
  let clock = 0;
  let requests = 3;
  const now = spyOn(performance, "now").mockImplementation(() => clock);
  const poll = spyOn(Bun, "sleep").mockImplementation(async ms => {
    clock += Number(ms);
    if (handled >= requests) return;
    ping = Promise.withResolvers<void>();
    socket.write('{"type":"ping"}\n');
    await ping.promise;
  });
  try {
    await once(socket, "connect");
    await server.answered(5_000);
    expect(handled).toBe(3);
    expect(clock).toBe(4 * interval); // Three busy polls and one quiet poll.

    const limit = 150;
    requests += limit / interval + 1; // Still asking after the limit.
    const from = clock;
    await server.answered(limit);
    expect(clock - from).toBe(limit);
    expect(handled).toBe(requests - 1);
  } finally {
    poll.mockRestore();
    now.mockRestore();
    socket.destroy();
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
