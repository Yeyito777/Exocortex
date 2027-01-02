import { afterEach, describe, expect, jest, test } from "bun:test";
import { createServer, type Server } from "net";
import { unlinkSync } from "fs";
import { DaemonClient } from "./client";
import { createMessageMetadata, type AIMessage } from "./messages";
import { turnRequestStartedAt } from "./request-ids";
import type { Command, DaemonShutdownMode } from "./protocol";

const testServers: Server[] = [];
const testSockets: string[] = [];

afterEach(async () => {
  for (const server of testServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const path of testSockets.splice(0)) {
    try { unlinkSync(path); } catch { /* already removed */ }
  }
});

describe("DaemonClient request-scoped events", () => {
  test("pages a local chat was scrolled through are there again without a request, until its history changes", () => {
    const events: any[] = [], writes: any[] = [];
    const client = new DaemonClient(event => events.push(event));
    const internal = client as any;
    internal.socket = { write: (value: string) => writes.push(JSON.parse(value)) };
    internal._connected = true;
    const page = (type: string, reqId: string, start: number, end: number, historyRev: string) => ({
      type, reqId, convId: "c", historyRev, historyStartIndex: start, historyStartUserIndex: start / 2, historyEndIndex: end,
      historyTotalEntries: 60, hasOlderHistory: start > 0,
      entries: Array.from({ length: (end - start) / 2 }, (_, turn) => [{ type: "user", text: `question ${start + turn * 2}` },
        { type: "ai", blocks: [{ type: "text", text: `answer ${start + turn * 2}` }], metadata: null }]).flat(),
    });
    const reqId = client.loadConversationHistory("c", 40, 15, "viewport", 0, true, { rows: 40, cols: 80, folded: true, chat: true });
    expect(writes.at(-1)).not.toHaveProperty("cachedEntryHashes");
    internal.onData(`${JSON.stringify(page("conversation_history_loaded", reqId, 10, 40, "e.1"))}\n`);
    const open = (rev: string) => page("conversation_loaded", "open", 40, 60, rev) as any;
    const sent = writes.length;
    const anchor = { userIndex: 6, folded: true, chat: true };
    const again = client.cachedOpeningFill(open("e.1"), anchor);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ historyStartIndex: 10, historyEndIndex: 40, entries: events[0].entries });
    // The same blocks, so their rendered rows are found again.
    expect((again[0]!.entries[1] as any).blocks[0]).toBe(events[0].entries[1].blocks[0]);
    expect(client.cachedOpeningFill(open("e.2"), anchor)).toEqual([]);
    expect(writes).toHaveLength(sent);
  });

  test("the local daemon's chats on screen are fetched ahead and its opened ones kept current", async () => {
    const writes: any[] = [], events: any[] = [];
    const client = new DaemonClient(event => events.push(event), "/tmp/local-copies.sock");
    const internal = client as any;
    internal.socket = { write: (value: string) => writes.push(JSON.parse(value)) };
    internal._connected = true;
    client.setViewCacheContext(() => ({
      openConvId: "open", onScreen: () => ["open", "row"],
      request: () => ({ turns: 5, backfillTurns: 0 }),
      summary: () => ({ streaming: false }),
    }));
    const answer = (event: object) => internal.onData(JSON.stringify(event) + "\n");
    const page = (convId: string, reqId: string, text: string, rest = {}) => answer({
      type: "conversation_loaded", reqId, convId, historyRev: "e.1", entries: [{ type: "user", text, metadata: null }], ...rest });
    internal.localViewCache.connected((command: Command) => internal.writeCommand(command));
    expect(writes.at(-1)).toMatchObject({ type: "get_history_revisions" });
    answer({ type: "history_revisions", reqId: writes.at(-1).reqId, revs: { row: "e.1" } });
    await Bun.sleep(350);
    expect(writes.at(-1)).toMatchObject({ type: "load_conversation", convId: "row", peek: true });
    expect(writes.at(-1).watch).toBeUndefined();
    page("row", writes.at(-1).reqId, "hello");
    expect(events).toEqual([]);
    const row = client.viewCache.view("row", false)!;
    expect(client.viewCache.isCurrent(row)).toBe(true);
    // Opening it has the daemon keep the copy current; the next open names that copy.
    const reqId = client.loadConversation("row");
    expect(writes.at(-1)).toMatchObject({ type: "load_conversation", convId: "row", watch: true });
    expect(writes.at(-1)).not.toHaveProperty("cachedEntryHashes");
    page("row", reqId, "hello", { copySeq: 3 });
    expect(events.at(-1)).toMatchObject({ type: "conversation_loaded", reqId });
    client.loadConversation("row");
    expect(writes.at(-1)).toMatchObject({ baseCopy: 3 });
    internal.localViewCache.disconnected();
  });

  test("queue image reuse restores all bytes before editing and resyncs on a missing base", () => {
    const events: any[] = [];
    const client = new DaemonClient(event => events.push(event));
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => writes.push(value) };
    const snapshot = (reuse: boolean, settledQueueIds?: string[]) => {
      const images = ["A".repeat(65536), "BB=="].map(base64 => ({ mediaType: "image/png", base64: reuse ? "" : base64, sizeBytes: base64.length }));
      const entry = { id: "q", convId: "c", timing: "next-turn", source: "daemon", text: reuse ? "edited" : "initial", createdAt: 1, images };
      internal.onData(JSON.stringify({ type: "queue_updated", messages: [entry], settledQueueIds, ...(reuse ? { reuseImageIds: ["q"] } : {}) }) + "\n");
    };
    snapshot(false);
    snapshot(true);
    snapshot(true);
    expect(events[2].messages[0]).toEqual({ ...events[0].messages[0], text: "edited" });
    expect(events[2].reuseImageIds).toBeUndefined();
    internal.onData('{"type":"queue_updated","messages":[]}\n');
    snapshot(true, ["removed"]);
    snapshot(true);
    expect(writes.map(line => JSON.parse(line).type)).toEqual(["list_conversations"]);
    expect(events).toHaveLength(4);
    snapshot(false);
    snapshot(true);
    expect(events[4].settledQueueIds).toEqual(["removed"]);
    expect(events[5].messages[0].images).toEqual(events[0].messages[0].images);
  });

  test("prewarms reserved drafts and existing conversations without creating either", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;
    client.prewarmConversation("reserved", true);
    client.prewarmConversation("existing");
    expect(writes.map(value => JSON.parse(value))).toEqual([
      { type: "prewarm_conversation", convId: "reserved", draft: true },
      { type: "prewarm_conversation", convId: "existing" },
    ]);
  });

  test("sends defaults mutations only to the active transport and never queues them offline", () => {
    const events: unknown[] = [];
    const client = new DaemonClient(event => events.push(event));
    const internal = client as any;
    const defaults = { provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false } as const;
    client.setConversationDefaults(defaults);
    client.resetConversationDefaults();
    expect(internal.pendingCommands).toEqual([]);
    expect(events).toHaveLength(2);
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;
    client.setConversationDefaults(defaults);
    client.resetConversationDefaults();
    expect(writes.map(value => JSON.parse(value))).toEqual([
      { type: "set_conversation_defaults", reqId: expect.any(String), defaults },
      { type: "reset_conversation_defaults", reqId: expect.any(String) },
    ]);
  });

  test("handles SSH status controls in the TUI without writing daemon protocol", () => {
    const events: unknown[] = [];
    const client = new DaemonClient(event => events.push(event), undefined, false, {
      localHostname: "localbox",
    });
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    client.ssh("status");
    client.ssh("cancel");

    expect(writes).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ type: "ssh_status", mode: "local", state: "connected", switched: false }),
      expect.objectContaining({ type: "ssh_status", mode: "local", state: "connected", switched: false }),
    ]);
  });

  test("parses a fragmented event followed by another event in the same socket chunk", () => {
    const events: unknown[] = [];
    const client = new DaemonClient((event) => events.push(event));
    const internal = client as any;
    const first = JSON.stringify({ type: "error", message: "fragmented" });
    const split = Math.floor(first.length / 2);

    internal.onData(Buffer.from(first.slice(0, split)));
    expect(events).toEqual([]);

    internal.onData(Buffer.from(
      first.slice(split) + "\n" + JSON.stringify({ type: "error", message: "packed" }) + "\n",
    ));
    expect(events).toEqual([
      { type: "error", message: "fragmented" },
      { type: "error", message: "packed" },
    ]);
  });

  test("a throwing event handler never writes to the terminal and later events still flow", () => {
    const events: unknown[] = [];
    const client = new DaemonClient((event) => {
      if ((event as { message?: string }).message === "throws") throw new Error("handler bug");
      events.push(event);
    });
    const originalError = console.error;
    const originalWrite = process.stderr.write;
    const terminalWrites: unknown[] = [];
    console.error = (...args: unknown[]) => { terminalWrites.push(args); };
    process.stderr.write = ((chunk: unknown) => { terminalWrites.push(chunk); return true; }) as typeof process.stderr.write;
    try {
      (client as any).onData(Buffer.from(
        JSON.stringify({ type: "error", message: "throws" }) + "\n" + JSON.stringify({ type: "error", message: "after" }) + "\n",
      ));
    } finally {
      console.error = originalError;
      process.stderr.write = originalWrite;
    }
    expect(terminalWrites).toEqual([]);
    expect(events).toEqual([{ type: "error", message: "after" }]);
  });

  test("does not forward transcription callback errors to the global handler", () => {
    const events: unknown[] = [];
    const errors: string[] = [];
    const client = new DaemonClient((event) => {
      events.push(event);
    });

    const internal = client as any;
    internal.transcriptionCallbacks.set("req-1", {
      onSuccess() {},
      onError(message: string) {
        errors.push(message);
      },
    });

    internal.onData(Buffer.from(JSON.stringify({
      type: "error",
      reqId: "req-1",
      message: "Voice transcription failed: OpenAI transcription returned a null result",
    }) + "\n"));

    expect(errors).toEqual([
      "Voice transcription failed: OpenAI transcription returned a null result",
    ]);
    expect(events).toEqual([]);
    expect(internal.transcriptionCallbacks.has("req-1")).toBe(false);
  });

  test("still forwards unmatched request errors to the global handler", () => {
    const events: unknown[] = [];
    const client = new DaemonClient((event) => {
      events.push(event);
    });

    const internal = client as any;
    internal.onData(Buffer.from(JSON.stringify({
      type: "error",
      reqId: "req-missing",
      message: "Something failed",
    }) + "\n"));

    expect(events).toEqual([
      { type: "error", reqId: "req-missing", message: "Something failed" },
    ]);
  });
});

describe("DaemonClient commands", () => {
  test("offline Accounts opens and closes are not replayed ahead of the replacement watch", () => {
    const client = new DaemonClient(() => {});
    client.accounts({ watch: true, convId: "first" });
    client.accounts({ watch: false });
    client.accounts({ watch: true, convId: "current" });
    const writes: Command[] = [];
    const wire = client as any;
    wire.socket = { write: (line: string) => writes.push(JSON.parse(line)) };
    wire._connected = true;
    wire.flushPendingCommands();
    const reqId = client.accounts({ watch: true, convId: "current" });
    expect(writes).toEqual([{ type: "accounts", reqId, watch: true, convId: "current" }]);
  });

  test("a late failure after an image timeout stays out of chat and leaves the retry alone", async () => {
    const events: unknown[] = [];
    const client = new DaemonClient(event => events.push(event));
    const wire = client as any;
    const writes: { reqId: string }[] = [];
    wire.socket = { write: (line: string) => writes.push(JSON.parse(line)) };
    wire._connected = true;
    const request = { imageId: "a".repeat(64), format: "png" as const, width: 10, height: 10 };
    jest.useFakeTimers();
    try {
      const first = client.getImage(request);
      jest.advanceTimersByTime(30_000);
      await expect(first).rejects.toThrow("timed out");
      const retry = client.getImage(request);
      for (const reqId of [writes[0]!.reqId, "image_another_client"]) {
        wire.onData(JSON.stringify({ type: "error", reqId, message: "image not found" }) + "\n");
      }
      wire.onData(JSON.stringify({ type: "image_data", reqId: writes[1]!.reqId, ...request, base64: "AQID" }) + "\n");
      await expect(retry).resolves.toMatchObject({ base64: "AQID" });
      expect(events).toEqual([{ type: "error", reqId: "image_another_client", message: "image not found" }]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("failed reconnects don't replay abandoned image previews alongside their retry", async () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: Command[] = [];
    const socket = { write: (line: string) => writes.push(JSON.parse(line)) };
    const request = { imageId: "a".repeat(64), format: "png" as const, width: 10, height: 10 };
    client.send({ type: "ping" });
    for (let attempt = 0; attempt < 3; attempt++) {
      internal.socket = socket;
      const preview = client.getImage(request);
      internal.handleSocketClose(socket, false);
      await expect(preview).rejects.toThrow("disconnected");
    }
    const retry = client.getImage(request);
    internal.socket = socket;
    internal._connected = true;
    internal.flushPendingCommands();
    expect(writes.map(command => command.type)).toEqual(["ping", "get_image"]);
    const reqId = (writes[1] as Extract<Command, { type: "get_image" }>).reqId;
    internal.onData(JSON.stringify({ type: "image_data", reqId, ...request, base64: "AQID" }) + "\n");
    await expect(retry).resolves.toMatchObject({ reqId, base64: "AQID" });
  });

  test("an image preview in flight fails when its daemon disconnects, so it is asked again", async () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const socket = { write: () => {} };
    internal.socket = socket;
    internal._connected = true;
    const pending = client.getImage({ imageId: "a".repeat(64), format: "png", width: 10, height: 10 });
    internal.handleSocketClose(socket, true);
    await expect(pending).rejects.toThrow("disconnected");
    expect(internal.imageCallbacks.size).toBe(0);
  });

  test("explicit disconnect rejects queued image requests even before a socket opens", async () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    const preview = client.getImage({ imageId: "a".repeat(64), format: "png", width: 10, height: 10 });
    client.disconnect();
    expect(wire.pendingCommands).toEqual([]);
    await expect(preview).rejects.toThrow("disconnected");
  });

  test("a late close cannot discard a preview or voice clip requested on switched status", async () => {
    const request = { imageId: "a".repeat(64), format: "png" as const, width: 10, height: 10 };
    const writes: Command[] = [];
    const old = { write() {}, end() {}, destroy() {} };
    let fresh!: Promise<unknown>;
    const transcripts: string[] = [];
    const client = new DaemonClient(event => {
      if (event.type !== "ssh_status" || !event.switched) return;
      fresh = client.getImage(request).catch(error => error);
      client.transcribeAudio("clip", "audio/wav", text => transcripts.push(text));
    });
    const wire = client as any;
    wire.sshAlias = "old";
    wire.socket = old;
    wire._connected = true;
    const abandoned = client.getImage(request).catch(error => error);
    const status = client.requestUpdateStatus();
    try {
      client.ssh("cancel");
      wire.handleSocketClose(old, true);
      wire.socket = { write: (line: string) => writes.push(JSON.parse(line)), end() {}, destroy() {} };
      wire._connected = true;
      wire.flushPendingCommands();
      expect(writes.map(command => command.type)).toEqual(["get_image", "transcribe_audio"]);
      expect(await status).toBe("unknown");
      expect(await abandoned).toBeInstanceOf(Error);
      const [preview, audio] = writes as Array<{ reqId: string }>;
      wire.onData(JSON.stringify({ type: "image_data", reqId: preview!.reqId, ...request, base64: "AQID" }) + "\n");
      wire.onData(JSON.stringify({ type: "transcription_result", reqId: audio!.reqId, text: "fresh" }) + "\n");
      expect(await fresh).toMatchObject({ base64: "AQID" });
      expect(transcripts).toEqual(["fresh"]);
    } finally { client.disconnect(); }
  });

  test("a sleeping old link cannot suppress the replacement connection's first health check", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    const writes: string[] = [];
    wire.sshAlias = "remote";
    try {
      for (let i = 0; i < 2; i++) {
        const socket = { write: (line: string) => writes.push(line), end() {}, destroy() {} };
        wire.socket = socket;
        wire._connected = true;
        client.checkLink(60_000);
        wire.handleSocketClose(socket, true);
      }
      expect(writes).toHaveLength(2);
    } finally { client.disconnect(); }
  });

  test("requests only the materialized tool-result ids", () => {
    const client = new DaemonClient(() => {}, undefined, false);
    const internal = client as any;

    client.loadToolOutputs("conv-1", ["visible-1", "visible-2"]);

    expect(internal.pendingCommands).toEqual([{
      type: "load_tool_outputs",
      reqId: expect.stringContaining("tool_outputs_"),
      convId: "conv-1",
      toolCallIds: ["visible-1", "visible-2"],
    }]);
  });

  test("binds abort commands to the stream visible at keypress time", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.abort("conv-1", 1234);

    expect(internal.pendingCommands).toEqual([{
      type: "abort",
      convId: "conv-1",
      expectedStartedAt: 1234,
    }]);
  });

  test("binds background commands to the calls visible when Ctrl+A was pressed", () => {
    const client = new DaemonClient(() => {});
    const call = (toolCallId: string) => ({ type: "tool_call" as const, toolCallId, toolName: "Bash", input: {}, summary: "" });
    const committed = [call("z"), call("finished")];
    const pending: AIMessage = {
      role: "assistant", metadata: { ...createMessageMetadata(123, "gpt-5.4"), streamTurnId: "original" },
      blocks: [{ type: "tool_result", toolCallId: "finished", toolName: "Bash", output: "", isError: false }, call("a")],
    };
    client.backgroundTool("conv", pending, committed);
    committed.length = 0;
    pending.blocks.push(call("replacement"));
    expect((client as any).pendingCommands).toEqual([{
      type: "background_tool", convId: "conv", expectedStartedAt: 123, expectedTurnId: "original", expectedToolCallIds: ["z", "a"],
    }]);
  });

  test("replays only a turn-bound Stop until its own acknowledgement, never across a route change", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    wire.socket = { write() {} };
    wire._connected = true;
    client.abort("conv", 1000, "old-turn");
    client.abort("legacy", 2000);
    const pending = wire.flushPendingCommands();
    expect(pending).toEqual([{ type: "abort", convId: "conv", expectedStartedAt: 1000, expectedTurnId: "old-turn", reqId: expect.any(String) }]);
    wire.onData(Buffer.from(JSON.stringify({ type: "ack", reqId: "other" }) + "\n"));
    expect(wire.flushPendingCommands()).toEqual(pending);
    wire.onData(Buffer.from(JSON.stringify({ type: "ack", reqId: pending[0].reqId }) + "\n"));
    expect(wire.flushPendingCommands()).toEqual([]);
    wire._connected = false;
    client.abort("conv", 2000, "later-turn");
    wire._connected = true;
    expect(wire.flushPendingCommands()).toHaveLength(1);
    wire.leaveEndpoint();
    expect(wire.flushPendingCommands()).toEqual([]);
  });

  test("sends stable daemon-owned queue metadata", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.queueMessage("conv-1", "later", "message-end", undefined, {
      queueId: "queue-1",
      source: "global-idle",
      target: "conversation",
      waitTarget: { type: "conversation", convId: "dependency", label: "Build" },
    });
    client.unqueueMessage("queue-1");
    client.updateQueuedMessage("queue-1", "edited", "next-turn");
    client.moveQueuedMessage("queue-1", "up");

    expect(internal.pendingCommands).toEqual([
      {
        type: "queue_message",
        reqId: "queue_message:queue-1",
        convId: "conv-1",
        text: "later",
        timing: "message-end",
        queueId: "queue-1",
        createdAt: expect.any(Number),
        source: "global-idle",
        target: "conversation",
        waitTarget: { type: "conversation", convId: "dependency", label: "Build" },
      },
      { type: "unqueue_message", reqId: "unqueue_message:queue-1", queueId: "queue-1" },
      { type: "update_queued_message", queueId: "queue-1", text: "edited", timing: "next-turn" },
      { type: "move_queued_message", queueId: "queue-1", direction: "up" },
    ]);
  });

  test("replays a connected enqueue after socket loss until a canonical snapshot settles it", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const firstWrites: string[] = [];
    internal.socket = { write: (value: string) => { firstWrites.push(value); } };
    internal._connected = true;

    client.queueMessage("conv-1", "durable intent", "message-end", undefined, { queueId: "queue-replay" });
    expect(firstWrites.map(line => JSON.parse(line))).toEqual([expect.objectContaining({
      type: "queue_message",
      queueId: "queue-replay",
    })]);
    expect(internal.unresolvedQueueCommands.size).toBe(1);

    const reconnectWrites: string[] = [];
    internal.socket = { write: (value: string) => { reconnectWrites.push(value); } };
    const replayed = internal.flushPendingCommands();
    expect(replayed).toEqual([expect.objectContaining({ type: "queue_message", queueId: "queue-replay" })]);
    // The same time as at first: the daemon searches the chat for it from then on.
    expect(reconnectWrites.map(line => JSON.parse(line))).toEqual([expect.objectContaining({
      type: "queue_message",
      queueId: "queue-replay",
      createdAt: (replayed[0] as { createdAt: number }).createdAt,
    })]);

    internal.onData(Buffer.from(JSON.stringify({
      type: "queue_updated",
      messages: [{
        id: "queue-replay",
        convId: "conv-1",
        text: "durable intent",
        timing: "message-end",
        source: "daemon",
        createdAt: 1,
      }],
    }) + "\n"));
    expect(internal.unresolvedQueueCommands.size).toBe(0);
  });

  test("replays unqueue until a targeted settled snapshot confirms removal", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    client.unqueueMessage("queue-remove-replay");
    internal.onData(Buffer.from(JSON.stringify({ type: "queue_updated", messages: [] }) + "\n"));
    expect(internal.unresolvedQueueCommands.size).toBe(1);

    writes.length = 0;
    const replayed = internal.flushPendingCommands();
    expect(replayed).toEqual([{ type: "unqueue_message", reqId: "unqueue_message:queue-remove-replay", queueId: "queue-remove-replay" }]);
    expect(writes.map(line => JSON.parse(line))).toEqual(replayed);

    internal.onData(Buffer.from(JSON.stringify({
      type: "queue_updated",
      messages: [],
      settledQueueIds: ["queue-remove-replay"],
    }) + "\n"));
    expect(internal.unresolvedQueueCommands.size).toBe(0);
  });

  test("a pullback needs its own ack even when an enqueue replay settled the same id", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    wire.socket = { write: () => {} };
    wire._connected = true;
    const reqId = client.unqueueMessage("recall", "content");
    const replay = () => wire.flushPendingCommands();
    const reply = (event: unknown) => wire.onData(Buffer.from(JSON.stringify(event) + "\n"));
    reply({ type: "queue_updated", messages: [], settledQueueIds: ["recall"] });
    expect(replay()).toEqual([{ type: "unqueue_message", reqId, queueId: "recall", requirePresent: true, expectedContent: "content" }]);
    reply({ type: "ack", reqId });
    expect(replay()).toEqual([]);
  });

  test("a confirmed pullback also retires the original enqueue if its ack was lost", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    wire.socket = { write: () => {} };
    wire._connected = true;
    client.queueMessage("chat", "one", "message-end", undefined, { queueId: "recall" });
    const reqId = client.unqueueMessage("recall", "content");
    wire.onData(Buffer.from(JSON.stringify({ type: "ack", reqId, removedQueueId: "recall" }) + "\n"));
    expect(wire.flushPendingCommands()).toEqual([]);
  });

  test("preserves queue and ordinary command issuance order while replaying", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    internal.socket = { write: () => {} };
    internal._connected = true;
    client.queueMessage("conv-1", "before unwind", "message-end", undefined, { queueId: "queue-ordered" });

    internal.socket = null;
    internal._connected = false;
    client.send({ type: "unwind_conversation", operationId: "ordered-op", convId: "conv-1", userMessageIndex: 0 });
    client.unqueueMessage("queue-ordered");

    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;
    const replayed = internal.flushPendingCommands();
    expect(replayed.map((command: { type: string }) => command.type)).toEqual([
      "queue_message",
      "unwind_conversation",
      "unqueue_message",
    ]);
    expect(writes.map(line => JSON.parse(line).type)).toEqual([
      "queue_message",
      "unwind_conversation",
      "unqueue_message",
    ]);
  });

  test("replays an ambiguous unwind with the same operation id until correlated settlement", () => {
    const events: unknown[] = [];
    const client = new DaemonClient((event) => events.push(event));
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    const expectedLastUser = { index: 3, startedAt: 456, messageId: "seen", fingerprint: "row" };
    const expectedQueue = [{ id: "reviewed", timing: "message-end" as const, content: "digest" }];
    const reqId = client.unwindConversation("conv-1", 1, 123, "target", expectedLastUser, expectedQueue);
    const original = JSON.parse(writes[0]) as Extract<Command, { type: "unwind_conversation" }>;
    expect(internal.unresolvedUnwindCommands.size).toBe(1);

    writes.length = 0;
    const replayed = internal.flushPendingCommands();
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toMatchObject({
      type: "unwind_conversation",
      reqId,
      operationId: original.operationId, expectedLastUser, expectedQueue,
    });

    internal.onData(Buffer.from(`${JSON.stringify({
      type: "error",
      reqId,
      convId: "conv-1",
      message: "settled",
    })}\n`));
    expect(internal.unresolvedUnwindCommands.size).toBe(0);
    expect(events).toHaveLength(1);
  });

  test("replays only the latest ambiguous BTW mutation until durable state settles it", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    client.startBtw("conv-1", "btw-1", "first", 100);
    client.closeBtw("conv-1", "btw-1");
    expect(internal.btwMutationReplay.size).toBe(1);

    writes.length = 0;
    const replayed = internal.flushPendingCommands();
    expect(replayed).toEqual([{ type: "btw_close", reqId: "btw:close:btw-1:btw-1", convId: "conv-1", sessionId: "btw-1" }]);
    expect(writes.map(line => JSON.parse(line))).toEqual(replayed);

    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_snapshot",
      convId: "conv-1",
      btw: null,
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(1);
    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_mutation_settled",
      convId: "conv-1",
      sessionId: "btw-1",
      mutation: "close",
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(0);
  });

  test("settles a replayable BTW start only from its matching durable session", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    internal.socket = { write() {} };
    internal._connected = true;

    client.startBtw("conv-1", "btw-new", "answer once", 100);
    internal.onData(Buffer.from(`${JSON.stringify({ type: "btw_closed", convId: "conv-1", sessionId: "btw-old" })}\n`));
    expect(internal.btwMutationReplay.size).toBe(1);

    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_snapshot",
      convId: "conv-1",
      btw: {
        sessionId: "btw-new",
        query: "answer once",
        provider: "openai",
        model: "gpt-5.6-sol",
        startedAt: 100,
        endedAt: null,
        phase: "running",
        text: "",
        status: "Thinking…",
      },
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(1);
    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_mutation_settled",
      convId: "conv-1",
      sessionId: "btw-new",
      mutation: "start",
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(0);
  });

  test("replays and settles a BTW follow-up by its turn id without replacing the panel id", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    client.followupBtw("conv-1", "panel-1", "turn-2", "clarify", 200);
    expect(JSON.parse(writes.at(-1)!)).toEqual({
      type: "btw_followup",
      reqId: "btw:followup:panel-1:turn-2",
      convId: "conv-1",
      sessionId: "panel-1",
      turnId: "turn-2",
      query: "clarify",
      startedAt: 200,
    });
    expect(internal.btwMutationReplay.size).toBe(1);

    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_mutation_settled",
      convId: "conv-1",
      sessionId: "panel-1",
      turnId: "other-turn",
      mutation: "followup",
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(1);

    internal.onData(Buffer.from(`${JSON.stringify({
      type: "btw_mutation_settled",
      convId: "conv-1",
      sessionId: "panel-1",
      turnId: "turn-2",
      mutation: "followup",
    })}\n`));
    expect(internal.btwMutationReplay.size).toBe(0);
  });

  test("does not let an enqueue settlement prematurely settle an unqueue for the same id", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    internal.socket = { write: () => {} };
    internal._connected = true;
    client.queueMessage("conv-1", "cancel me", "message-end", undefined, { queueId: "queue-cancel-race" });
    client.unqueueMessage("queue-cancel-race");

    internal.onData(Buffer.from(JSON.stringify({
      type: "queue_updated",
      messages: [{
        id: "queue-cancel-race",
        convId: "conv-1",
        text: "cancel me",
        timing: "message-end",
        source: "daemon",
        createdAt: 1,
      }],
      settledQueueIds: ["queue-cancel-race"],
    }) + "\n"));
    expect([...internal.unresolvedQueueCommands.keys()]).toEqual(["unqueue:queue-cancel-race"]);

    internal.onData(Buffer.from(JSON.stringify({
      type: "queue_updated",
      messages: [],
      settledQueueIds: ["queue-cancel-race"],
    }) + "\n"));
    expect(internal.unresolvedQueueCommands.size).toBe(0);
  });

  describe("atomic first prompt across reconnects", () => {
    const convId = "1234567890123-abc123";
    const duplicate = "Invalid or duplicate client-supplied conversation id";
    function fixture(connected = true) {
      const events: { type: string }[] = [];
      const writes: { type: string; reqId: string }[] = [];
      const client = new DaemonClient(event => events.push(event));
      const wire = client as any;
      wire.socket = { write: (line: string) => writes.push(JSON.parse(line)) };
      wire._connected = connected;
      client.createConversation("openai", "gpt-5.4", "pending", "high", false, {
        text: "first prompt", startedAt: 456,
      }, null, undefined, convId);
      return {
        client, events, writes,
        reconnect() { wire._connected = true; return wire.flushPendingCommands(); },
        reply(event: object) {
          wire.onData(JSON.stringify({ convId, reqId: writes[0]!.reqId, ...event }) + "\n");
        },
      };
    }

    test("a lost first write replays ahead of a follow-up until creation is acknowledged", () => {
      const { client, writes, reconnect, reply } = fixture();
      const first = writes[0]!;
      client.sendMessage(convId, "next", 457);
      const next = writes[1]!;
      expect(reconnect()).toEqual([first, next]);
      reply({ type: "conversation_created" });
      expect(reconnect()).toEqual([next]);
      reply({ type: "ack", reqId: next.reqId });
      expect(reconnect()).toEqual([]);
    });

    test("a lost creation reply verifies a duplicate without reporting a failed prompt", () => {
      const { events, writes, reconnect, reply } = fixture();
      reconnect();
      reply({ type: "error", message: duplicate });
      expect(events).toEqual([]);
      expect(writes.at(-1)).toMatchObject({ type: "get_conversation_info", convId });
      // A second disconnect also lost that read-only check.
      expect(reconnect()).toEqual([writes[0]!]);
      reply({ type: "error", message: duplicate });
      reply({ type: "conversation_info" });
      expect(events).toEqual([]);
      expect(reconnect()).toEqual([]);
    });

    test("a deleted id cannot turn a rejected retry into a silent success", () => {
      const { events, writes, reconnect, reply } = fixture();
      reconnect();
      reply({ type: "error", message: duplicate });
      expect(writes.at(-1)?.type).toBe("get_conversation_info");
      reply({ type: "error", message: "Conversation not found" });
      expect(events).toMatchObject([{ type: "error", message: "Conversation not found" }]);
      expect(reconnect()).toEqual([]);
    });

    test("an offline first write is sent once, and an actual refusal is final", () => {
      const { events, writes, reconnect, reply } = fixture(false);
      expect(reconnect()).toHaveLength(1);
      reply({ type: "error", message: duplicate });
      expect(events).toMatchObject([{ type: "error", message: duplicate }]);
      expect(writes).toHaveLength(1);
      expect(reconnect()).toEqual([]);
    });

    test("shutdown defers the first prompt to the next daemon", () => {
      const { events, writes, reconnect, reply } = fixture();
      reply({ type: "error", reason: "daemon_shutting_down", message: "Restarting" });
      expect(events).toEqual([]);
      expect(reconnect()).toEqual([writes[0]!]);
      reply({ type: "error", message: "Refused" });
      expect(events).toMatchObject([{ type: "error", message: "Refused" }]);
      expect(reconnect()).toEqual([]);
    });
  });

  test("can create a conversation with an atomic initial message", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.createConversation("openai", "gpt-5.4", "pending", "high", false, {
      text: "hello",
      startedAt: 456,
    });

    expect(internal.pendingCommands).toEqual([{
      type: "new_conversation",
      reqId: expect.stringMatching(/^turn_456_/),
      provider: "openai",
      model: "gpt-5.4",
      title: "pending",
      effort: "high",
      fastMode: false,
      initialMessage: { text: "hello", startedAt: 456 },
    }]);
  });

  test("an atomic first prompt without a stable id is never retried after a write", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    wire.socket = { write() {} };
    wire._connected = true;
    client.createConversation("openai", "gpt-5.4", "pending", "high", false, {
      text: "first prompt", startedAt: 456,
    });
    expect(wire.flushPendingCommands()).toEqual([]);
  });

  test("can include a client-generated conversation id for early follow-up commands", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.createConversation("openai", "gpt-5.4", "pending", "high", false, {
      text: "hello",
      startedAt: 456,
    }, null, undefined, "client-conv-1");

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "new_conversation",
      convId: "client-conv-1",
      initialMessage: { text: "hello", startedAt: 456 },
    });
  });

  test("fresh send and queue IDs retain their first delivery epoch through a daemon restart", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    const writes: any[] = [];
    const connect = (epoch?: string) => {
      wire.socket = { write: (line: string) => writes.push(JSON.parse(line)) };
      wire._connected = true;
      wire.onData(JSON.stringify({ type: "pong", directSendIds: true, deliveryEpoch: epoch }) + "\n");
    };
    const send = (key: string) => {
      client.sendMessage("c", "direct", 42);
      client.queueMessage("c", "later", "message-end", undefined, { queueId: key });
    };
    connect("first");
    send("q1");
    expect(writes.map(w => w.deliveryEpoch)).toEqual(["first", "first"]);
    connect("next");
    wire.flushPendingCommands();
    expect(writes.slice(2)).toEqual(writes.slice(0, 2));
    send("q2");
    expect(writes.slice(-2).map(w => w.deliveryEpoch)).toEqual(["next", "next"]);
    connect();
    send("q3");
    for (const command of writes.slice(-2)) expect(command).not.toHaveProperty("deliveryEpoch");
  });

  test("a competing stream cannot settle a send with a negotiated identity", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const commands: any[] = [];
    const socket = () => ({ write: (line: string) => commands.push(JSON.parse(line)) });
    internal.socket = socket();
    internal._connected = true;
    const receive = (event: object) => internal.onData(JSON.stringify(event) + "\n");
    receive({ type: "pong", directSendIds: true });
    const id = client.sendMessage("c", "hi", 42);
    expect(id).toBeTruthy();
    expect(commands.at(-1).directSendId).toBe(id);
    receive({ type: "user_message", convId: "c", startedAt: 42, text: "hi" });
    receive({ type: "streaming_started", convId: "c", startedAt: 42, model: "gpt-5.5" });
    expect(client.hasUnresolvedSend("c", 42)).toBe(true);
    receive({ type: "user_message", convId: "c", startedAt: 42, text: "hi", directSendId: id });
    expect(client.hasUnresolvedSend("c", 42)).toBe(false);
    internal.socket = socket();
    client.sendMessage("c", "legacy", 43);
    expect(commands.at(-1)).not.toHaveProperty("directSendId");
    receive({ type: "streaming_started", convId: "c", startedAt: 43, model: "gpt-5.5" });
    expect(client.hasUnresolvedSend("c", 43)).toBe(false);
  });

  test("can include a time limit when setting a goal", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.setGoal("conv-1", "set", "finish it", 3_600_000);

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "set_goal",
      convId: "conv-1",
      action: "set",
      objective: "finish it",
      maxTimeMs: 3_600_000,
    });
  });

  test("turn-starting commands carry a reqId tied to their pending response", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.sendMessage("conv-1", "hi", 777);
    client.replayConversation("conv-1", 778);

    expect(turnRequestStartedAt(internal.pendingCommands[0].reqId)).toBe(777);
    expect(turnRequestStartedAt(internal.pendingCommands[1].reqId)).toBe(778);
    expect(internal.pendingCommands[0].reqId).not.toBe(internal.pendingCommands[1].reqId);
  });

  test("can request a manual conversation compaction", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.compactConversation("conv-1", 123_456);

    expect(internal.pendingCommands[0]).toEqual({
      type: "compact_conversation",
      reqId: expect.stringMatching(/^turn_123456_/),
      convId: "conv-1",
      startedAt: 123_456,
    });
  });

  test("a rejected enqueue is settled by its reqId and never replayed", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];
    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;

    client.queueMessage("conv-1", "never", "message-end", undefined, { queueId: "queue-bad" });
    client.queueMessage("conv-1", "fine", "message-end", undefined, { queueId: "queue-good" });
    expect(internal.unresolvedQueueCommands.size).toBe(2);

    internal.onData(Buffer.from(JSON.stringify({
      type: "error", reqId: "queue_message:queue-bad", convId: "conv-1", message: "NOT NULL constraint failed",
    }) + "\n"));

    expect([...internal.unresolvedQueueCommands.keys()]).toEqual(["enqueue:queue-good"]);
    writes.length = 0;
    expect(internal.flushPendingCommands().map((command: Command) => command.type === "queue_message" && command.queueId))
      .toEqual(["queue-good"]);
  });

  test("a BTW query the daemon rejected with its reqId is not replayed on reconnect", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    internal.socket = { write: () => {} };
    internal._connected = true;

    client.startBtw("conv-1", "btw-1", "question", 100);
    expect(internal.btwMutationReplay.size).toBe(1);

    // A persistence failure without reqId stays replayable.
    internal.onData(Buffer.from(JSON.stringify({ type: "error", convId: "conv-1", message: "Failed to persist BTW start; it will be retried after reconnect." }) + "\n"));
    expect(internal.btwMutationReplay.size).toBe(1);

    internal.onData(Buffer.from(JSON.stringify({ type: "error", reqId: "btw:query:btw-1:btw-1", convId: "conv-1", message: "boom" }) + "\n"));
    expect(internal.btwMutationReplay.size).toBe(0);
    expect(internal.flushPendingCommands()).toEqual([]);
  });

  test("closes a BTW through its owning conversation", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.closeBtw("conv-1", "btw-1");

    expect(internal.pendingCommands[0]).toEqual({
      type: "btw_close",
      reqId: "btw:close:btw-1:btw-1",
      convId: "conv-1",
      sessionId: "btw-1",
    });
  });

  test("can include a time limit when creating a goal conversation", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.createConversation("openai", "gpt-5.4", undefined, "high", false, undefined, null, "finish it", undefined, undefined, 3_600_000);

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "new_conversation",
      goalObjective: "finish it",
      goalMaxTimeMs: 3_600_000,
    });
  });

  test("can include title context for pending queued draft conversations", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;

    client.createConversation("openai", "gpt-5.4", "pending", "high", false, undefined, "folder-1", undefined, "queued-draft-1", "queued prompt text");

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "new_conversation",
      convId: "queued-draft-1",
      title: "pending",
      titleContext: "queued prompt text",
      folderId: "folder-1",
    });
  });

  test("adds performance correlation fields when profiling is enabled", () => {
    const client = new DaemonClient(() => {}, undefined, true);
    const internal = client as any;

    client.loadConversation("conv-1");
    client.loadConversationHistory("conv-1", 40, 15);

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "load_conversation",
      convId: "conv-1",
      turns: 5,
      requestedAt: expect.any(Number),
    });
    expect(internal.pendingCommands[0].reqId).toMatch(/^conversation_/);
    expect(internal.pendingCommands[1]).toMatchObject({
      type: "load_conversation_history",
      convId: "conv-1",
      beforeEntryIndex: 40,
      turns: 15,
      requestSource: "viewport",
    });
    expect(internal.pendingCommands[1].reqId).toMatch(/^history_/);
  });

  test("omits performance bookkeeping but preserves behavioral request fields when profiling is disabled", () => {
    const client = new DaemonClient(() => {}, undefined, false);
    const internal = client as any;

    client.loadConversation("conv-1");
    client.loadConversationHistory("conv-1", 40, 15);

    expect(internal.pendingCommands[0]).toMatchObject({
      type: "load_conversation",
      convId: "conv-1",
      turns: 5,
    });
    expect(internal.pendingCommands[0]).not.toHaveProperty("requestedAt");
    expect(internal.pendingCommands[1]).toMatchObject({
      type: "load_conversation_history",
      convId: "conv-1",
      beforeEntryIndex: 40,
      turns: 15,
      requestSource: "viewport",
    });
    expect(internal.pendingConversationLoads.size).toBe(0);
    expect(internal.pendingConversationHistoryLoads.size).toBe(0);
  });

  test("sends a screen-sized opening window as the plain turns field every daemon accepts", () => {
    const client = new DaemonClient(() => {}, undefined, false);
    const internal = client as any;

    client.loadConversation("conv-1", 40);

    // No new protocol field: daemons that predate screen sizing honor turns
    // (1..100) and still byte-bound the window for block-paginated clients.
    expect(internal.pendingCommands[0]).toEqual({
      type: "load_conversation",
      reqId: expect.stringMatching(/^conversation_/),
      convId: "conv-1",
      turns: 40,
    });
  });

  test("sends its history viewport so newer daemons size the opening window in rows", () => {
    const client = new DaemonClient(() => {}, undefined, false);
    const internal = client as any;

    client.loadConversation("conv-1", 20, { rows: 55, cols: 200 });

    // turns stays for daemons that predate viewport sizing.
    expect(internal.pendingCommands[0]).toEqual({
      type: "load_conversation",
      reqId: expect.stringMatching(/^conversation_/),
      convId: "conv-1",
      turns: 20,
      viewport: { rows: 55, cols: 200 },
    });
  });
});

describe("DaemonClient reconnect behavior", () => {
  test("classifies a connection loss from the daemon's shutdown announcement", () => {
    const events: unknown[] = [];
    const shutdownModes: Array<DaemonShutdownMode | null> = [];
    const client = new DaemonClient((event) => events.push(event));
    const internal = client as any;
    const socket = {};
    internal.socket = socket;
    internal._connected = true;
    client.onConnectionLost((shutdownMode) => shutdownModes.push(shutdownMode));

    internal.onData(JSON.stringify({ type: "daemon_shutdown", mode: "restart" }) + "\n");
    internal.handleSocketClose(socket, true);

    expect(shutdownModes).toEqual(["restart"]);
    expect(events).toEqual([]);
  });

  test("sends restart only to the currently connected socket and never queues it", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];

    expect(client.restartDaemon()).toBe(false);
    expect(internal.pendingCommands).toEqual([]);

    internal.socket = { write: (value: string) => { writes.push(value); } };
    internal._connected = true;
    expect(client.restartDaemon()).toBe(true);
    expect(writes.map(line => JSON.parse(line))).toEqual([{ type: "restart_daemon" }]);

    internal.socket = null;
    internal._connected = false;
    expect(client.restartDaemon()).toBe(false);
    expect(internal.pendingCommands).toEqual([]);
  });

  test("queues commands while disconnected and flushes them on reconnect", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    const writes: string[] = [];

    client.send({ type: "ping" });
    client.send({ type: "list_conversations" });

    expect(internal.pendingCommands).toEqual([
      { type: "ping" },
      { type: "list_conversations" },
    ]);

    internal.socket = {
      write(payload: string) {
        writes.push(payload);
      },
    };
    internal._connected = true;
    const replayedCommands = internal.flushPendingCommands();

    expect(writes).toEqual([
      JSON.stringify({ type: "ping" }) + "\n",
      JSON.stringify({ type: "list_conversations" }) + "\n",
    ]);
    expect(internal.pendingCommands).toEqual([]);
    expect(replayedCommands).toEqual([
      { type: "ping" },
      { type: "list_conversations" },
    ]);
  });

  test("reports commands queued while the socket connection is in flight", async () => {
    const socketPath = `/tmp/exocortex-client-race-${process.pid}-${Date.now()}.sock`;
    testSockets.push(socketPath);
    const received: string[] = [];
    const server = createServer((socket) => {
      socket.on("data", (data) => received.push(data.toString("utf8")));
    });
    testServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });

    const client = new DaemonClient(() => {}, socketPath);
    const connecting = client.connect();
    // This command is queued after connect() starts but before its asynchronous
    // socket callback marks the client connected.
    const reqId = client.unwindConversation("conv-1", 2, 1234);

    const result = await connecting;
    for (let waited = 0; !received.join("").includes("unwind_conversation") && waited < 5_000; waited += 5) await Bun.sleep(5);
    client.disconnect();

    expect(result.replayedCommands).toHaveLength(1);
    expect(result.replayedCommands[0]).toMatchObject({
      type: "unwind_conversation",
      reqId,
      convId: "conv-1",
      userMessageIndex: 2,
      expectedStartedAt: 1234,
    });
    const operationId = (result.replayedCommands[0] as Extract<Command, { type: "unwind_conversation" }>).operationId;
    expect(operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(received.join("")).toContain(JSON.stringify({
      type: "unwind_conversation",
      reqId,
      operationId,
      convId: "conv-1",
      userMessageIndex: 2,
      expectedStartedAt: 1234,
    }) + "\n");
  });

  test("a live local socket releases acknowledged replay payloads", async () => {
    const socketPath = `/tmp/exocortex-client-retention-${process.pid}-${Date.now()}.sock`;
    testSockets.push(socketPath);
    const server = createServer(socket => {
      let buffer = "";
      socket.on("data", data => {
        const lines = (buffer + data.toString()).split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          const command = JSON.parse(line);
          if (command.type === "send_message") socket.write(JSON.stringify({ type: "ack", reqId: command.reqId }) + "\n");
        }
      });
    });
    testServers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });

    const client = new DaemonClient(() => {}, socketPath);
    try {
      client.sendMessage("c", "queued payload", 1);
      const replay = await client.connect().then(result => new WeakRef(result.replayedCommands[0]!));
      const deadline = Date.now() + 2_000;
      while (client.hasUnresolvedSend("c", 1) && Date.now() < deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(client.hasUnresolvedSend("c", 1)).toBe(false);
      // WeakRef keeps the target alive until the current job ends.
      for (let i = 0; i < 5; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
        Bun.gc(true);
        if (!replay.deref()) break;
      }
      expect(client.connected).toBe(true);
      expect(replay.deref()).toBeUndefined();
    } finally {
      client.disconnect();
    }
  });

  test("manual disconnect does not fire the connection-lost callback", () => {
    const client = new DaemonClient(() => {});
    const internal = client as any;
    let disconnects = 0;

    client.onConnectionLost(() => {
      disconnects += 1;
    });

    internal.socket = {
      end() {},
      destroy() {},
    };
    internal._connected = true;

    client.disconnect();

    expect(internal.intentionalDisconnect).toBe(true);
    expect(disconnects).toBe(0);
  });
});

describe("DaemonClient Unicode transport", () => {
  test("reassembles multibyte characters split across socket or SSH reads", () => {
    const title = "🐋 café — año 日本語";
    const bytes = Buffer.from(`${JSON.stringify({ type: "system_prompt", systemPrompt: title })}\n`);
    for (let split = 1; split < bytes.length; split++) {
      const events: Array<{ type: string; systemPrompt?: string }> = [];
      const client = new DaemonClient(event => events.push(event as never));
      (client as any).onData(bytes.subarray(0, split));
      (client as any).onData(bytes.subarray(split));
      expect(events).toEqual([{ type: "system_prompt", systemPrompt: title }]);
    }
  });
});

describe("DaemonClient sidebar digest", () => {
  test("offers a digest only to the SSH host whose sidebar it holds, and rebuilds the answer", () => {
    const events: unknown[] = [];
    const client = new DaemonClient(event => events.push(event));
    const internal = client as any;
    // Other SSH fixtures in the same process may already have saved a sidebar.
    const alias = `digest-${crypto.randomUUID()}`;
    expect(internal.probeCapabilities(alias).sidebarDigest).toBeUndefined();
    internal.sshAlias = alias;
    const conversations = [{ id: "a", title: "A" }, { id: "b", title: "B" }];
    internal.onData(Buffer.from(`${JSON.stringify({ type: "conversations_list", conversations, folders: [] })}\n`));
    expect(internal.probeCapabilities(`${alias}-other`).sidebarDigest).toBeUndefined();
    const capabilities = internal.probeCapabilities(alias);
    expect(capabilities.capabilities).toContain("sidebar-digest-sync");
    expect(capabilities.sidebarDigest.buckets).toHaveLength(256);
    internal.onData(Buffer.from(`${JSON.stringify({ type: "conversations_list", conversations: [], sidebarBuckets: [] })}\n`));
    expect(events.at(-1)).toEqual({ type: "conversations_list", conversations, folders: [] });
  });
});
