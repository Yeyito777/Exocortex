import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversation, type Conversation } from "./messages";
import { loadConversationOffThread, stopConversationLoader } from "./conversation-loader";
import { readAheadSlot } from "./chat-read-ahead";
import { PageReader, pageRequest } from "./page-reads";
import type { Event } from "./protocol";
import { DaemonServer, type ConnectedClient } from "./server";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { openAllToolOutputs, openWholeDisplay, stopStoredReads, type StoredRead } from "./stored-reads";

let root: string, path: string, store: SqliteConversationStore, server: DaemonServer | undefined;
beforeEach(() => {
  root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "exo-reads-"));
  path = join(root, "store.sqlite3");
  store = new SqliteConversationStore({ path });
});
afterEach(() => {
  stopStoredReads();
  server?.stop(); server = undefined;
  store.close();
  if (process.platform === "win32") Bun.gc(true);
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
});

function chat(rounds: number): Conversation {
  const conv = createConversation("chat", "anthropic", "claude-opus-5-5");
  for (let i = 0; i < rounds; i++) {
    if (i % 20 === 0) conv.messages.push({ role: "user", metadata: null, content: i % 40 ? `prompt ${i} é🌎` : [
      { type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(`image ${i}`).toString("base64") } },
    ] });
    conv.messages.push(
      { role: "assistant", metadata: null, content: [{ type: "tool_use", id: `call-${i}`, name: "Bash", input: { command: `é🌎 ${i} `.repeat(900) } }] },
      { role: "user", metadata: null, content: [{ type: "tool_result", tool_use_id: `call-${i}`, content: `output ${i} `.repeat(500) }] },
    );
  }
  store.save(conv);
  return conv;
}
async function all(read: StoredRead): Promise<unknown[]> {
  const pieces: string[] = [];
  for (let piece = await read.next(); piece; piece = await read.next()) pieces.push(new TextDecoder().decode(piece));
  expect(pieces.length).toBeGreaterThan(1);
  return JSON.parse(`[${pieces.join(",")}]`);
}

/** A client of a real server, and what it is sent. */
async function connected() {
  const joined = Promise.withResolvers<ConnectedClient>();
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\stored-reads-${process.pid}` : join(root, "s.sock");
  server = new DaemonServer(endpoint, client => joined.resolve(client));
  await server.start();
  const socket = connect(endpoint);
  let text = "";
  const decoder = new TextDecoder();
  socket.on("data", data => { text += decoder.decode(data as Buffer, { stream: true }); });
  socket.on("error", () => {});
  socket.write('{"type":"ping"}\n');
  return { socket, client: await joined.promise, lines: () => text.split("\n").filter(Boolean) };
}
const until = async (done: () => boolean) => { for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };

const hintDescriptor = () => Atomics.load(readAheadSlot(path), 0) - 1;

async function expectOnlyHintDescriptor() {
  // Worker termination is asynchronous. Overlapping replacements can open
  // extra SQLite descriptors that stay pooled while a snapshot holds locks.
  // After the last connection closes, only the shared hint file may remain.
  stopStoredReads();
  store.close();
  await until(() => readdirSync("/proc/self/fd").filter(fd => {
    try { return readlinkSync(`/proc/self/fd/${fd}`) === path; } catch { return false; }
  }).length === 1);
  expect(readlinkSync(`/proc/self/fd/${hintDescriptor()}`)).toBe(path);
}

test.skipIf(process.platform !== "linux")("recycling the whole-chat worker does not accumulate database descriptors", async () => {
  const conv = chat(1);
  const readOnce = async () => {
    const read = (await openWholeDisplay(conv.id, path))!;
    while (await read.next()) { /* exhaust the snapshot */ }
    stopStoredReads();
    return hintDescriptor();
  };
  const first = await readOnce();
  expect(await readOnce()).toBe(first);
  await expectOnlyHintDescriptor();
}, 15_000);

test.skipIf(process.platform !== "linux")("replacement page and load workers reuse descriptors while a whole chat is open", async () => {
  const conv = chat(1);
  const paused = (await openWholeDisplay(conv.id, path))!;
  const reader = new PageReader(path, 10_000);
  const readOnce = async () => {
    try {
      const page = await reader.read({ id: conv.id, first: pageRequest(1, undefined, { byteBudget: 65536 }) });
      expect(page?.page?.entries.length).toBeGreaterThan(0);
      const loaded = await loadConversationOffThread(conv.id, true, path);
      expect(loaded?.conversation.messages.length).toBe(conv.messages.length);
      return hintDescriptor();
    } finally {
      reader.stop();
      stopConversationLoader();
    }
  };
  try {
    const first = await readOnce();
    expect(await readOnce()).toBe(first);
    expect(await paused.next()).not.toBeNull();
  } finally { paused.close(); }
  await expectOnlyHintDescriptor();
}, 15_000);

test("a whole chat and its tool output read in pieces are what one read gives, as of the read's start", async () => {
  const conv = chat(200);
  const page = store.loadDisplayPage(conv.id, Number.MAX_SAFE_INTEGER)!;
  const outputs = store.loadToolOutputs(conv.id)!;
  const display = (await openWholeDisplay(conv.id, path))!, tools = (await openAllToolOutputs(conv.id, path))!;
  const { entries, ...head } = page;
  expect(display.head).toMatchObject({ ...head, startIndex: 0, startUserIndex: 0, endIndex: 0, hasOlder: false });
  expect(display.head.readRevision).toBe(store.runtimeCacheToken(conv.id));
  const count = conv.messages.length;
  conv.messages.push({ role: "assistant", metadata: null, content: "later" });
  store.appendMessages(conv, count);
  expect(JSON.stringify(await all(display)) === JSON.stringify(entries)).toBe(true);
  expect(JSON.stringify(await all(tools)) === JSON.stringify(outputs)).toBe(true);
  expect(display.head.readRevision).not.toBe(store.runtimeCacheToken(conv.id));
  expect(await openWholeDisplay("none", path)).toBeNull();
  expect(await openAllToolOutputs("none", path)).toBeNull();
}, 15_000);

test("parallel results across read batches verify their message once and check every index", () => {
  const conv = createConversation("parallel", "anthropic", "claude-opus-5-5");
  const calls = Array.from({ length: 65 }, (_, i) => ({
    type: "tool_use" as const, id: `t${i}`, name: "read", input: { file_path: `file${i}` },
  }));
  conv.messages.push(
    { role: "user", metadata: null, content: "read these" },
    { role: "assistant", metadata: null, content: calls },
    { role: "user", metadata: null, content: calls.map(({ id }) => ({
      type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `output ${id}` }],
    })) },
  );
  store.save(conv);
  const verify = spyOn(store as unknown as { verifyMessage: () => unknown }, "verifyMessage");
  try {
    expect([...store.readAllToolOutputs(conv.id)]).toEqual([
      true, ...calls.map(({ id }, i) => ({ toolCallId: id, outputRef: i ? `2.${i.toString(36)}` : "2", output: `output ${id}` })),
    ]);
    expect(verify).toHaveBeenCalledTimes(1);
    store.db.exec("UPDATE tool_outputs SET tool_call_id='wrong' WHERE ordinal=64");
    expect(() => [...store.readAllToolOutputs(conv.id)]).toThrow("Tool-output index");
  } finally { verify.mockRestore(); }
});

test("other events of the client wait for the read's line, a second read for the first", async () => {
  const conv = chat(200);
  const { client, lines, socket } = await connected();
  const event = (convId: string) => ({ type: "tool_outputs_loaded", reqId: convId, convId, outputs: [] }) as Extract<Event, { type: "tool_outputs_loaded" }>;
  const first = server!.sendRead(client, event("one"), "outputs", (await openAllToolOutputs(conv.id, path))!);
  server!.sendTo(client, { type: "ack", reqId: "between" });
  server!.sendWith(client, { type: "display_blocks_loaded", reqId: "blocks", convId: "c", ranges: [], truncated: true }, "ranges", new TextEncoder().encode('{"entry":1,"start":0,"blocks":[]}'));
  const second = server!.sendRead(client, event("two"), "outputs", (await openAllToolOutputs(conv.id, path))!);
  await Promise.all([first, second]);
  server!.sendTo(client, { type: "ack", reqId: "after" });
  await until(() => lines().length === 5);
  const got = lines().map(line => JSON.parse(line));
  expect(got.map(item => item.reqId)).toEqual(["one", "between", "blocks", "two", "after"]);
  expect(got[2]).toEqual({ type: "display_blocks_loaded", reqId: "blocks", convId: "c", truncated: true, ranges: [{ entry: 1, start: 0, blocks: [] }] });
  expect(got[0].outputs).toEqual(store.loadToolOutputs(conv.id));
  expect(got[3].outputs).toEqual(got[0].outputs);
  socket.destroy();
}, 15_000);

test("a read that fails answers its request; one whose client leaves is given up", async () => {
  const { client, lines, socket } = await connected();
  let asked = 0, closed = 0;
  const endless = (failAt: number): StoredRead => ({
    head: true,
    next: async () => { if (++asked === failAt) throw new Error("damaged"); return new TextEncoder().encode(JSON.stringify("x".repeat(100_000))); },
    close: () => { closed++; },
  });
  await server!.sendRead(client, { type: "tool_outputs_loaded", reqId: "broken", convId: "c", outputs: [] }, "outputs", endless(3));
  await until(() => lines().length === 2);
  expect(() => JSON.parse(lines()[0]!)).toThrow();
  expect(JSON.parse(lines()[1]!)).toEqual({ type: "error", reqId: "broken", convId: "c", message: "damaged" });

  // It takes no more than the socket holds from a client that stopped reading.
  (socket as Socket).pause();
  asked = 0;
  const sending = server!.sendRead(client, { type: "tool_outputs_loaded", reqId: "left", convId: "c", outputs: [] }, "outputs", endless(Infinity));
  await Bun.sleep(200);
  const taken = asked;
  await Bun.sleep(100);
  expect(asked).toBe(taken);
  socket.destroy();
  await sending;
  expect(closed).toBe(2);
}, 15_000);

test("worker shutdown between pieces cannot turn a partial reply into success", async () => {
  const conv = chat(120);
  const read = (await openAllToolOutputs(conv.id, path))!;
  const { client, lines, socket } = await connected();
  try {
    const sending = server!.sendRead(client, { type: "tool_outputs_loaded", reqId: "tools", convId: conv.id, outputs: [] }, "outputs", {
      ...read,
      async next() {
        const piece = await read.next();
        if (piece) stopStoredReads("worker stopped between pieces");
        return piece;
      },
    });
    server!.sendTo(client, { type: "ack", reqId: "after" });
    await sending;
    await until(() => lines().at(-1)?.includes('"after"') === true);
    const replies = lines();
    expect(replies.length).toBe(3);
    expect(() => JSON.parse(replies[0]!)).toThrow();
    expect(JSON.parse(replies[1]!)).toEqual({ type: "error", reqId: "tools", convId: conv.id, message: "worker stopped between pieces" });
    expect(JSON.parse(replies[2]!)).toEqual({ type: "ack", reqId: "after" });
  } finally {
    socket.destroy();
  }
});
