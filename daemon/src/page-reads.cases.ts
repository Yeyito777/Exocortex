import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { DaemonServer, type ConnectedClient } from "./server";
import { stopStoredReads } from "./stored-reads";
import { buildHistoryUpdatedEvents } from "./history-pagination";
import { sendNewestHistory } from "./conversation-events";
import * as convStore from "./conversations";
import { createHandler, setHistoryPushDelayForTest } from "./handler";
import { PageReader, pageRequest, stopPageReader, usePageReaderForTest, type PageWorkerResponse } from "./page-reads";
import type { Command, Event } from "./protocol";
import { stopDisk } from "./slow-disk-test-helper";
import { sqliteConversationStorePath } from "./sqlite-conversation-store";
import { WriterConversationStore } from "./writer-conversation-store";

const path = sqliteConversationStorePath();
const CAPS = ["history-pagination", "history-block-pagination", "history-folded-elision", "history-chat-ranges"];
const viewport = { rows: 20, cols: 100, folded: true, chat: true };
let id = "";
let next = 0;
/** Pages read on this thread. */
let readHere: { mockClear(): void; mock: { calls: unknown[][] } };
let blocksHere: typeof readHere;

/** Patient: a worker may take seconds to start on a busy machine. */
const reader = new PageReader(path, 10_000);
usePageReaderForTest(reader);
afterAll(stopPageReader);
const silentUrl = URL.createObjectURL(new Blob(["postMessage({ ready: true }); onmessage = () => {}"], { type: "application/javascript" }));
const silent = () => new Worker(silentUrl);
afterAll(() => URL.revokeObjectURL(silentUrl));

beforeEach(() => {
  readHere = spyOn(WriterConversationStore.prototype, "loadDisplayPage") as never;
  readHere.mockClear();
  blocksHere = spyOn(WriterConversationStore.prototype, "readDisplayBlocks") as never;
  blocksHere.mockClear();
  id = `pages-${next++}`;
});

// The ordering and retry cases need a 15-turn open and a 10-turn backfill.
// Use all 60 turns and 360 tool calls for the page, block and legacy comparisons.
async function storeChat(turns = 30, rounds = 2): Promise<void> {
  const conv = convStore.create(id, "anthropic", "claude-opus-5-5", "pages");
  for (let turn = 0; turn < turns; turn++) {
    const child = turn % 3 === 0 ? { metadata: { startedAt: turn, endedAt: turn, model: conv.model, tokens: 0, agentMessage: { fromConversationId: "pages-child" } } } : { metadata: null };
    conv.messages.push({ role: "user", content: `prompt ${turn}`, ...child as { metadata: null } });
    for (let round = 0; round < rounds; round++) conv.messages.push(
      { role: "assistant", metadata: null, content: [{ type: "text", text: `step ${turn}.${round} `.repeat(40) }, { type: "tool_use", id: `call-${turn}-${round}`, name: "Bash", input: { command: "x ".repeat(3000) } }] },
      { role: "user", metadata: null, content: [{ type: "tool_result", tool_use_id: `call-${turn}-${round}`, content: "done" }] });
    conv.messages.push({ role: "assistant", content: `answer ${turn}`, metadata: null });
  }
  convStore.markDirty(id, "messages");
  convStore.flush(id);
  await convStore.saved(id);
}
afterEach(() => { if (convStore.hasConversation(id)) convStore.remove(id); });
/** For the rest of the case. */
function readWith(other: Partial<Pick<PageReader, "read" | "readBlocks" | "stop">>): Disposable {
  const previous = usePageReaderForTest({
    stop: () => other.stop?.(),
    read: request => other.read ? other.read(request) : reader.read(request),
    readBlocks: (chat, request) => other.readBlocks ? other.readBlocks(chat, request) : reader.readBlocks(chat, request),
  });
  return { [Symbol.dispose]() { stopPageReader(); usePageReaderForTest(previous ?? reader); } };
}

function client(...without: string[]) {
  const events: Event[] = [], calls: string[] = [];
  const newest = Promise.withResolvers<void>(), pushed = Promise.withResolvers<void>();
  const target = { capabilities: new Set(CAPS.filter(cap => !without.includes(cap))), subscriptions: new Set<string>() };
  const handle = createHandler({
    sendWith: (_client: unknown, event: Event, field: string, items: Uint8Array) => { events.push({ ...event, [field]: JSON.parse(`[${new TextDecoder().decode(items)}]`) }); },
    sendTo: (_client: unknown, event: Event) => {
      events.push(event);
      if (event.type === "conversation_loaded") { calls.push("loaded"); newest.resolve(); }
      if (event.type === "history_push") pushed.resolve();
      return 0;
    },
    broadcast() {}, sendToSubscribers() {}, sendToSubscribersExcept() {}, sendHistoryUpdatedToSubscribers() {},
    hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false,
    subscribe(_client: unknown, convId: string) { calls.push("subscribe"); target.subscriptions.add(convId); },
    unsubscribe(_client: unknown, convId: string) { calls.push("unsubscribe"); target.subscriptions.delete(convId); },
  } as never);
  const pushes = async () => {
    await pushed.promise;
    return events.filter(event => event.type === "history_push");
  };
  return { target, events, calls, pushes, newest: newest.promise, send: (cmd: Command) => handle(target as never, cmd) as unknown as Promise<void> };
}
const say = (content: string) => {
  convStore.get(id)!.messages.push({ role: "user", content, metadata: null });
  convStore.markDirty(id, "messages");
  convStore.flush(id);
};
const open = (more: object = {}) => ({ type: "load_conversation", convId: id, turns: 15, viewport, initialBackfill: { reqId: "older", turns: 10 }, ...more }) as Command;

test("every kind of page is the one read here", async () => {
  await storeChat(60, 6);
  const requests: Array<{ cmd: Command; without?: string[] }> = [
    { cmd: open() },
    { cmd: open({ viewport: { ...viewport, chat: false } }) },
    { cmd: open({ viewport: { rows: 20, cols: 100 } }) },
    { cmd: open({ viewport: undefined, initialBackfill: undefined }) },
    { cmd: open({ viewport: undefined }), without: CAPS.slice(1) },
    ...[{}, { folded: true }, { folded: true, viewport }, { folded: true, throughUserIndex: 3 }, { folded: true, viewport, throughUserIndex: 3 }].map(more =>
      ({ cmd: { type: "load_conversation_history", convId: id, beforeEntryIndex: 70, turns: 10, ...more } as Command })),
    { cmd: { type: "load_conversation_history", convId: id, beforeEntryIndex: 71, beforeBlockIndex: 5, turns: 10 } as Command },
  ];
  const answers = async () => {
    const all: Event[][] = [];
    for (const { cmd, without = [] } of requests) { const { send, events } = client(...without); await send(cmd); all.push(events); }
    return all;
  };
  const there = await answers();
  expect(readHere.mock.calls.length).toBe(0);
  using _failing = readWith(new PageReader(path, 20, silent));
  const here = await answers();
  expect(readHere.mock.calls.length).toBeGreaterThanOrEqual(requests.length);
  expect(there).toEqual(here);
  expect(there[0]!.map(event => event.type)).toEqual(["conversation_loaded", "conversation_history_loaded"]);
});

const hidden = (more: object = {}) => ({ type: "load_display_blocks", convId: id, reqId: "blocks", ranges: [{ entry: 119, start: 0, end: 30 }, { entry: 1, start: 1, end: 3 }], ...more }) as Command;

test("hidden blocks are read there too, the same as here", async () => {
  await storeChat(60, 6);
  const requests = [hidden(), hidden({ folded: true }), hidden({ maxBytes: 9_000 }), hidden({ convId: "none" })];
  const answers = async () => { const { send, events } = client(); for (const cmd of requests) await send(cmd); return events; };
  const there = await answers();
  expect(there).toMatchObject([
    { ranges: [{ entry: 119, start: 0, blocks: { length: 19 } }, { entry: 1, start: 1, blocks: [{ type: "tool_call", input: { command: "x ".repeat(3000) } }, { type: "tool_result" }] }] },
    { ranges: [{ blocks: { length: 19 } }, { blocks: [{ type: "tool_call", input: {}, elided: { entry: 1, block: 1 } }, { type: "tool_result" }] }] },
    { truncated: true, ranges: [{ entry: 119, start: 0 }] },
    { type: "error" },
  ]);
  expect(blocksHere.mock.calls.length).toBe(0);
  using _failing = readWith(new PageReader(path, 20, silent));
  expect(await answers()).toEqual(there);
  expect(blocksHere.mock.calls.length).toBe(3);
  // A chat memory has more of than the store is read from memory, and cut there where the limit is.
  convStore.get(id)!.messages.push({ role: "user", content: "unsaved", metadata: null });
  expect((await answers()).slice(0, 2)).toEqual(there.slice(0, 2));
});

test("hidden blocks of a chat that changes meanwhile are read again, in the end here", async () => {
  await storeChat(60, 6);
  const { send, events } = client();
  let reads = 0;
  using _changing = readWith({ readBlocks: async (chat, request) => { const blocks = await reader.readBlocks(chat, request); if (++reads < 3) say("again"); return blocks; } });
  await send(hidden());
  expect([reads, blocksHere.mock.calls.length, events.length]).toEqual([3, 0, 1]);
  using _always = readWith({ readBlocks: async (chat, request) => { const blocks = await reader.readBlocks(chat, request); say("again"); return blocks; } });
  await send(hidden());
  expect(blocksHere.mock.calls.length).toBe(1);
  expect((events[1] as { ranges?: unknown }).ranges).toEqual((events[0] as { ranges?: unknown }).ranges);
});

test("a chat that changes while it is read is read there again", async () => {
  await storeChat();
  const { send, events } = client();
  const opened = send(open());
  say("said meanwhile");
  await opened;
  expect(JSON.stringify(events[0])).toContain("said meanwhile");
  expect(readHere.mock.calls.length).toBe(0);
});

test("a chat that never holds still is read here in the end", async () => {
  await storeChat();
  using _changing = readWith({
    read: async request => { const pages = await reader.read(request); say("again"); return pages; },
  });
  const { send, events } = client();
  await send(open({ initialBackfill: undefined }));
  expect(readHere.mock.calls.length).toBe(1);
  expect(JSON.stringify(events[0]).split('"again"').length - 1).toBe(3);
});

test("a save on its way to the disk is waited for without holding anyone up", async () => {
  await storeChat();
  const disk = await stopDisk(path, 10_000);
  const { send, events } = client();
  say("not stored yet");
  const opened = send(open());
  // Had this thread waited for the disk, it would be moving again by now and the open answered.
  for (let turn = 0; turn < 20; turn++) await Bun.sleep(1);
  expect(events).toEqual([]);
  disk.release();
  await opened;
  expect(JSON.stringify(events[0])).toContain("not stored yet");
  expect(readHere.mock.calls.length).toBe(0);
});

test("the newest page does not wait for the older one, which is of the same snapshot", async () => {
  await storeChat();
  const older = Promise.withResolvers<void>();
  using _slow = readWith({
    read: async request => {
      const pages = await reader.read(request);
      return pages && { ...pages, older: Promise.all([pages.older, older.promise]).then(([page]) => page) };
    },
  });
  const { send, events, calls, newest } = client();
  const opened = send(open()), left = send({ type: "unsubscribe", convId: id });
  await newest;
  say("after the open");
  await convStore.saved(id);
  expect(events.map(event => event.type)).toEqual(["conversation_loaded"]);
  expect(calls).toEqual(["loaded", "subscribe"]);
  older.resolve();
  await Promise.all([opened, left]);
  const [loaded, before] = events;
  if (loaded?.type !== "conversation_loaded" || before?.type !== "conversation_history_loaded") throw new Error("Wrong events");
  expect(before.historyRev).toBe(loaded.historyRev!);
  expect(before.historyEndIndex).toBe(loaded.historyStartIndex!);
  expect(before.historyTotalEntries).toBe(loaded.historyTotalEntries!);
  expect(calls).toEqual(["loaded", "subscribe", "unsubscribe"]);
  expect(readHere.mock.calls.length).toBe(0);
});

test("a client that opens a chat and then asks for the sidebar gets the pong, the chat, the page before, the sidebar", async () => {
  await storeChat();
  const { send, events } = client();
  await Promise.all([send(open()), send({ type: "ping" })]);
  const types = events.map(event => event.type);
  expect(types.slice(0, 3)).toEqual(["pong", "conversation_loaded", "conversation_history_loaded"]);
  expect(types).toContain("conversations_list");
});

test("what a client sends after an open takes effect after it", async () => {
  await storeChat();
  const { send, calls } = client();
  await Promise.all([send(open()), send({ type: "unsubscribe", convId: id })]);
  expect(calls).toEqual(["loaded", "subscribe", "unsubscribe"]);
});

test("a worker that hangs is replaced, one that is still starting is not", async () => {
  const workers: Array<{ onmessage?: (event: { data: PageWorkerResponse }) => void; ended: boolean }> = [];
  const pages = new PageReader(path, 20, () => {
    const worker = { ended: false, addEventListener() {}, postMessage() {}, terminate() { worker.ended = true; } };
    workers.push(worker);
    return worker as unknown as Worker;
  });
  const read = () => pages.read({ id, first: pageRequest(1, undefined) });
  expect(await read()).toBeNull();
  expect(workers.map(worker => worker.ended)).toEqual([false]);
  workers[0]!.onmessage!({ data: { ready: true } });
  expect(await read()).toBeNull();
  expect(workers.map(worker => worker.ended)).toEqual([true]);
  const first = { request: pageRequest(1, undefined), page: null, revision: "1", olderFollows: true };
  const answered = read();
  workers[1]!.onmessage!({ data: { read: 3, first } });
  const stored = await answered;
  expect(stored).toMatchObject(first);
  workers[1]!.onmessage!({ data: { read: 3, older: first } });
  expect(await stored!.older).toBe(first);
  expect(workers.map(worker => worker.ended)).toEqual([true, false]);
  pages.stop();
});

test("a chat that is not there is answered, not waited for", async () => {
  const { send, events } = client();
  await send(open({ convId: "nobody" }));
  expect(events.map(event => event.type)).toEqual(["error"]);
});

/** A client that keeps a copy of the chat: what it was sent when it opened it, and the copy's number. */
async function watching(more: object = {}) {
  setHistoryPushDelayForTest(5);
  const watcher = client();
  watcher.target.capabilities.add("history-push");
  await watcher.send(open({ watch: true, ...more }));
  const loaded = watcher.events.find(event => event.type === "conversation_loaded")!;
  watcher.events.length = 0;
  return { ...watcher, copySeq: loaded.copySeq };
}
afterAll(() => setHistoryPushDelayForTest(500));

test("a watched copy waits for the save and its pages without holding anyone up", async () => {
  await storeChat();
  const { events, pushes, copySeq } = await watching({ peek: true });
  const disk = await stopDisk(path, 10_000);
  say("a round");
  for (let turn = 0; turn < 20; turn++) await Bun.sleep(1);
  expect(events).toEqual([]);
  disk.release();
  const [push] = await pushes();
  expect(push).toMatchObject({ base: copySeq, rev: convStore.getHistoryRev(id) });
  expect(JSON.stringify(push!.loaded)).toContain("a round");
  expect(readHere.mock.calls.length).toBe(0);
});

test("a chat whose save hangs holds up no other chat's update", async () => {
  await storeChat();
  const { send, pushes } = await watching({ peek: true });
  const slow = id, other = `${id}-other`;
  convStore.create(other, "anthropic", "claude-opus-5-5", "pages");
  const talk = (content: string) => { id = other; say(content); id = slow; };
  talk("first");
  await convStore.saved(other);
  await send(open({ convId: other, watch: true, peek: true }));
  const saved = spyOn(convStore, "saved").mockImplementation(chat => chat === slow ? new Promise(() => {}) : Promise.resolve());
  try {
    say("never stored");
    talk("second");
    expect((await pushes()).map(push => push.convId)).toEqual([other]);
  } finally { saved.mockRestore(); convStore.remove(other); }
});

test("a watched copy of a chat that keeps changing gets one push, the newest state", async () => {
  await storeChat();
  const { events, pushes } = await watching({ peek: true });
  let changes = 0;
  using _changing = readWith({
    read: async request => {
      const pages = await reader.read(request);
      await pages?.older;
      if (changes < 5) say(`change ${++changes}`);
      return pages;
    },
  });
  say("change 0");
  const [push] = await pushes();
  for (let change = 0; change <= 5; change++) expect(JSON.stringify(push!.loaded)).toContain(`change ${change}`);
  await Bun.sleep(50);
  expect(events.length).toBe(1);
  expect(readHere.mock.calls.length).toBe(0);
});

test("a push has the pages an open would send, wherever they are read", async () => {
  await storeChat();
  for (const read of [reader.read.bind(reader), async () => null]) {
    using _reads = readWith({ read });
    readHere.mockClear();
    const { send, events, pushes } = await watching({ peek: true });
    say("another");
    const [push] = await pushes();
    events.length = 0;
    // Against the copy as the push left it, there is nothing new.
    await send(open({ watch: true, baseCopy: push!.copySeq }));
    expect(events[0]).toMatchObject({ type: "conversation_loaded", baseCopy: push!.copySeq, entries: [], historyRev: push!.rev! });
    expect(readHere.mock.calls.length > 0).toBe(read.length === 0);
  }

  // A push can cross the backfill of a peek. Both answers to the peek
  // must still be encoded against the one copy named in its request.
  const { send, events, pushes, copySeq } = await watching({ peek: true });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let held = false;
  using _slow = readWith({
    read: async request => {
      const pages = await reader.read(request);
      if (!pages || held) return pages;
      held = true;
      const delayed = release.promise.then(() => pages.older);
      return { ...pages, get older() { started.resolve(); return delayed; } };
    },
  });
  const peek = send(open({ peek: true, watch: true, baseCopy: copySeq }));
  try {
    await Promise.race([started.promise, peek]);
    expect(events[0]).toMatchObject({ type: "conversation_loaded", baseCopy: copySeq });
    say("during the backfill");
    const [push] = await pushes();
    expect(push).toMatchObject({ base: copySeq });
    expect(push!.copySeq).not.toBe(copySeq);
  } finally {
    release.resolve();
    await peek;
  }
  const older = events.find(event => event.type === "conversation_history_loaded");
  expect(older?.baseCopy).toBe(copySeq);
});

test("leaving a chat is answered at once and its copy follows, unless it was opened again meanwhile", async () => {
  await storeChat();
  const { send, events, pushes, copySeq } = await watching();
  say("while it was open");
  await send({ type: "unsubscribe", convId: id });
  expect(events.map(event => event.type)).toEqual(["ack"]);
  const [push] = await pushes();
  expect(push).toMatchObject({ base: copySeq });
  expect(JSON.stringify(push!.loaded)).toContain("while it was open");

  await send(open({ watch: true, baseCopy: push!.copySeq }));
  events.length = 0;
  say("before leaving again");
  await Promise.all([send({ type: "unsubscribe", convId: id }), send(open({ watch: true, baseCopy: push!.copySeq }))]);
  await Bun.sleep(50);
  const loaded = events.filter(event => event.type === "conversation_loaded" || event.type === "history_push");
  expect(loaded.at(-1)).toMatchObject({ type: "conversation_loaded" });
  expect(JSON.stringify(loaded.at(-1))).toContain("before leaving again");
});

test("the history sent when a turn ends waits for its save without holding anyone up, and has the next turn's live part", async () => {
  await storeChat();
  const events: Event[] = [];
  let open = false;
  const server = {
    hasSubscribers: () => open, hasLegacyHistorySubscribers: () => false,
    sendHistoryUpdatedToSubscribers: (_id: string, _legacy: Event, event: Event) => { events.push(event); },
  } as never;
  const disk = await stopDisk(path, 10_000);
  say("the turn's end");
  await sendNewestHistory(server, id);
  open = true;
  const sent = sendNewestHistory(server, id);
  for (let turn = 0; turn < 20; turn++) await Bun.sleep(1);
  expect(events).toEqual([]);
  convStore.setActiveJob(id, new AbortController(), 1);
  convStore.initStreamingState(id);
  convStore.appendToStreamingBlock(id, "text", "already answering");
  disk.release();
  await sent;
  convStore.clearActiveJob(id);
  expect(events).toMatchObject([{ type: "history_updated", pendingAI: { blocks: [{ type: "text", text: "already answering" }] } }]);
  expect(JSON.stringify(events[0])).toContain("the turn's end");
  expect(readHere.mock.calls.length).toBe(0);
});

afterAll(() => stopStoredReads());

test("a legacy refresh streams the whole stored display without making paginated subscribers or the daemon read it all", async () => {
  await storeChat(60, 6);
  const server = new DaemonServer("unused", () => {});
  const subscribe = (name: string, paged: boolean) => {
    const chunks: Buffer[] = [];
    const client = {
      id: name, subscriptions: new Set([id]), capabilities: new Set(paged ? ["history-pagination"] : []),
      socket: { destroyed: false, write(piece: Uint8Array | string) { chunks.push(Buffer.from(piece)); return true; } },
    } as unknown as ConnectedClient;
    (server as any).clients.set(name, client);
    return {
      client,
      events: async () => {
        await client.sendingRead;
        return Buffer.concat(chunks).toString().trim().split("\n").map(line => JSON.parse(line));
      },
    };
  };
  const a = subscribe("legacy-a", false), b = subscribe("legacy-b", false), c = subscribe("paged", true);
  convStore.conversationCacheInternalsForTest.evictClean();
  expect(convStore.getCached(id)).toBeUndefined();
  const expected = buildHistoryUpdatedEvents(convStore.getRenderSnapshot(id, false)!);
  readHere.mockClear();
  await sendNewestHistory(server, id);
  server.sendToSubscribers(id, { type: "streaming_stopped", convId: id });
  const stopped = { type: "streaming_stopped", convId: id };
  expect(await a.events()).toEqual([expected.legacy, stopped]);
  expect(await b.events()).toEqual([expected.legacy, stopped]);
  expect(await c.events()).toEqual([expected.paginated, stopped]);
  expect(readHere.mock.calls.length).toBe(0);
});
