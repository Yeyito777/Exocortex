import { describe, expect, test } from "bun:test";
import { confirmEditMessage, openEditMessageModal } from "./editmessage";
import { DaemonClient } from "./client";
import { handleEvent, type DaemonActions } from "./events";
import { createMessageMetadata, createPendingAI, type ImageAttachment, type UserMessage } from "./messages";
import type { DisplayEntry, Event } from "./protocol";
import { cancelQueuePrompt, confirmQueueMessage, openQueuePrompt } from "./queue";
import { turnRequestId } from "./request-ids";
import { reviewedLastUser, UNCONFIRMED_SEND_TTL_MS, holdOfflineSend, flushOfflineSends, noteResentDirectSends, noteOwnerSend, restoreUnconfirmedSends, keepUnconfirmedSends, trackDirectSend } from "./sendecho";
import { createInitialState, isStreaming, type RenderState } from "./state";

const CONV = "conv-send";
const MODEL = "gpt-5.6-sol";

interface QueuedCall { convId: string; text: string; timing: string; images?: ImageAttachment[]; queueId: string }

function fakeDaemon(): DaemonActions & { queued: QueuedCall[] } {
  const queued: QueuedCall[] = [];
  return {
    queued,
    subscribe() {},
    unsubscribe() {},
    sendMessage() {},
    setSystemInstructions() {},
    loadToolOutputs() {},
    queueMessage(convId, text, timing, images, options) { queued.push({ convId, text, timing, images, queueId: options.queueId }); },
  };
}

function openState(): RenderState {
  const state = createInitialState();
  state.convId = CONV;
  state.model = MODEL;
  state.messages = [{ role: "assistant", blocks: [{ type: "text", text: "earlier answer" }], metadata: createMessageMetadata(500, MODEL, { endedAt: 600 }) }];
  return state;
}

/** What sendDirectly does for an open conversation. */
function send(state: RenderState, text: string, startedAt: number, images?: ImageAttachment[]): UserMessage {
  const echo: UserMessage = { role: "user", text, images, metadata: createMessageMetadata(startedAt, MODEL, { endedAt: startedAt }) };
  state.messages.push(echo);
  state.pendingAI = createPendingAI(startedAt, MODEL);
  trackDirectSend(state, CONV, echo);
  return echo;
}

const earlierAnswer: DisplayEntry = { type: "ai", blocks: [{ type: "text", text: "earlier answer" }], metadata: createMessageMetadata(500, MODEL, { endedAt: 600 }) };
const userEntry = (text: string, startedAt: number): DisplayEntry => ({ type: "user", text, metadata: createMessageMetadata(startedAt, MODEL, { endedAt: startedAt }) });

function historyUpdated(entries: DisplayEntry[], pendingAI: Extract<Event, { type: "history_updated" }>["pendingAI"] = null): Event {
  return { type: "history_updated", convId: CONV, entries, contextTokens: null, toolOutputsIncluded: false, pendingAI };
}

function conversationLoaded(entries: DisplayEntry[]): Event {
  return {
    type: "conversation_loaded", convId: CONV, provider: "openai", model: MODEL, effort: "high", fastMode: false,
    entries, contextTokens: 0, toolOutputsIncluded: false,
  } as Event;
}

const userTexts = (state: RenderState) => state.messages.filter(message => message.role === "user").map(message => (message as UserMessage).text);

describe("optimistic direct sends", () => {
  test("separate offline messages sharing a tick all leave after reconnect", () => {
    const state = openState();
    const first: UserMessage = { role: "user", text: "one", metadata: createMessageMetadata(1000, MODEL) };
    const second: UserMessage = { ...first, text: "two" };
    const third: UserMessage = { ...first, text: "three" };
    holdOfflineSend(state, CONV, first);
    holdOfflineSend(state, CONV, second);
    holdOfflineSend(state, "other", third);
    const sent: unknown[] = [];
    flushOfflineSends(state, (convId, text, at) => { sent.push([convId, text, at]); }, 2000);
    expect(sent).toEqual([[CONV, "one", 2000], [CONV, "two", 2001], ["other", "three", 2002]]);
  });

  test.each([false, true])("answers for two same-time sends settle their own text, first ack = %s", ackFirst => {
    const state = openState(), daemon = fakeDaemon();
    const client = new DaemonClient(event => handleEvent(event, state, daemon));
    const wire = client as any;
    const requests: string[] = [];
    wire.socket = { write(line: string) { requests.push(JSON.parse(line).reqId); } };
    wire._connected = true;
    const receive = (frame: object) => wire.onData(JSON.stringify(frame) + "\n");
    receive({ type: "pong", directSendIds: true });
    for (const text of ["first", "second"]) {
      const echo: UserMessage = { role: "user", text, metadata: createMessageMetadata(1000, MODEL) };
      state.messages.push(echo);
      const id = client.sendMessage(CONV, text, 1000);
      trackDirectSend(state, CONV, echo, id);
    }
    const ack = () => receive({ type: "ack", convId: CONV, reqId: requests[1] });
    if (ackFirst) ack();
    receive({ type: "error", convId: CONV, reqId: requests[0], message: "Already streaming" });
    expect(daemon.queued.map(c => c.text)).toEqual(["first"]);
    if (!ackFirst) ack();
    expect(userTexts(state)).toEqual(["second"]);
    expect(state.unconfirmedSends).toEqual([]);
  });

  test("a refusal after switching chats returns the send only to its own empty prompt", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const images: ImageAttachment[] = [{ mediaType: "image/png", base64: "YQ==", sizeBytes: 1 }];
    const old = send(state, "first chat", 1000, images);
    const reply = { id: "prior", author: "agent" as const, at: 300, excerpt: "first" };
    old.metadata!.replyTo = reply;
    handleEvent({ ...conversationLoaded([]), convId: "different" } as Event, state, daemon);
    state.inputBuffer = "unrelated draft";
    state.pendingAI = createPendingAI(1000, MODEL);
    const current = state.pendingAI;
    handleEvent({ type: "error", reqId: turnRequestId(1000, 1), convId: CONV, message: "not accepted" }, state, daemon);
    expect(state.inputBuffer).toBe("unrelated draft");
    expect(state.pendingImages).toEqual([]);
    expect(state.pendingAI).toBe(current);
    handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
    expect(state.inputBuffer).toBe("unrelated draft");
    state.inputBuffer = "";
    handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
    expect(state.inputBuffer).toBe("first chat");
    expect(state.pendingImages).toEqual(images);
    expect(state.replyTarget).toMatchObject({ convId: CONV, quote: reply });
    state.inputBuffer = "";
    handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
    expect(state.inputBuffer).toBe("");
  });
  test("a history refresh that predates the send keeps its bubble and spinner", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const echo = send(state, "hello", 1_000);

    handleEvent(historyUpdated([earlierAnswer]), state, daemon);

    expect(userTexts(state)).toEqual(["hello"]);
    expect(state.messages.at(-1)).toBe(echo);
    expect(state.pendingAI?.metadata?.startedAt).toBe(1_000);
    expect(isStreaming(state)).toBe(true);
  });

  test.each(["echo", "reload"])("a peer %s before the reconnect pong cannot accept an unsent prompt", kind => {
    const state = openState(), daemon = fakeDaemon();
    const local: UserMessage = { role: "user", text: "held", metadata: createMessageMetadata(1000, MODEL) };
    state.messages.push(local);
    holdOfflineSend(state, CONV, local);
    if (kind === "echo") {
      handleEvent({ type: "user_message", convId: CONV, text: "phone", startedAt: 1000, messageId: "phone" }, state, daemon);
    } else {
      handleEvent(historyUpdated([{ type: "user", text: "phone", metadata: { ...createMessageMetadata(1000, MODEL), messageId: "phone" } }]), state, daemon);
    }
    expect(flushOfflineSends(state, () => "deferred-id")).toBe(1);
    expect(userTexts(state)).toEqual(["phone", "held"]);
    expect(local.metadata?.directSendId).toBe("deferred-id");
  });

  test.each(["confirmed peer", "newer pending"])("a late error at the same clock cannot hide a %s turn", mode => {
    const state = openState(), daemon = fakeDaemon();
    if (mode === "confirmed peer") {
      state.pendingAI = createPendingAI(1000, MODEL);
      state.pendingAI.metadata!.streamTurnId = "phone";
    } else {
      const newer = send(state, "more", 1000);
      newer.metadata!.directSendId = "second";
    }
    const current = state.pendingAI;
    handleEvent({ type: "error", convId: CONV, reqId: turnRequestId(1000, 1, "old"), message: "late" }, state, daemon);
    expect(state.pendingAI).toBe(current);
  });

  test("a phone turn at the same time cannot confirm or erase a refused terminal send", () => {
    const state = openState(), daemon = fakeDaemon();
    const local = send(state, "terminal", 1000);
    local.metadata!.directSendId = "terminal-id";
    handleEvent({ type: "user_message", convId: CONV, text: "phone", startedAt: 1000, messageId: "phone" }, state, daemon);
    expect(userTexts(state)).toEqual(["phone", "terminal"]);
    expect(state.unconfirmedSends).toHaveLength(1);
    handleEvent(historyUpdated([{ type: "user", text: "phone", metadata: { ...createMessageMetadata(1000, MODEL), messageId: "phone" } }]), state, daemon);
    expect(userTexts(state)).toEqual(["phone", "terminal"]);
    handleEvent({ type: "error", convId: CONV, reqId: turnRequestId(1000, 1, "terminal-id"), message: "Already streaming" }, state, daemon);
    expect(daemon.queued.map(q => q.text)).toEqual(["terminal"]);
    expect(userTexts(state)).toEqual(["phone"]);
  });

  test.each(["complete", "stop"])("a phone reply stays ahead of a waiting local prompt on %s", kind => {
    const state = openState(), daemon = fakeDaemon();
    const local = send(state, "terminal", 1000);
    local.metadata!.directSendId = "waiting";
    handleEvent({ type: "user_message", convId: CONV, text: "phone", startedAt: 1000, messageId: "phone" }, state, daemon);
    const blocks = [{ type: "text" as const, text: "answer to phone" }];
    if (kind === "complete") {
      handleEvent({ type: "message_complete", convId: CONV, blocks, endedAt: 1100, tokens: 4 }, state, daemon);
    } else {
      handleEvent({ type: "streaming_stopped", convId: CONV, persistedBlocks: blocks }, state, daemon);
    }
    expect(state.messages.at(-1)).toBe(local);
    expect(state.messages.at(-2)?.role).toBe("assistant");
  });

  test("an exactly matching admission takes over its optimistic row only once", () => {
    const state = openState(), daemon = fakeDaemon();
    const local = send(state, "again", 1000);
    local.metadata!.directSendId = "local";
    const echo = { type: "user_message", convId: CONV, text: "again", startedAt: 1000, messageId: "first", directSendId: "peer" } as const;
    handleEvent(echo, state, daemon);
    expect(state.unconfirmedSends).toHaveLength(1);
    handleEvent({ ...echo, messageId: "next", directSendId: "local" }, state, daemon);
    expect(state.unconfirmedSends).toHaveLength(0);
    expect(state.messages.filter(m => m.role === "user").map(m => m.metadata?.messageId)).toEqual(["first", "next"]);
  });

  test("the daemon's echo confirms the send without a duplicate", () => {
    const state = openState();
    const daemon = fakeDaemon();
    send(state, "hello", 1_000);

    handleEvent({ type: "user_message", convId: CONV, text: "hello", startedAt: 1_000 }, state, daemon);
    expect(userTexts(state)).toEqual(["hello"]);
    expect(state.unconfirmedSends).toEqual([]);

    // Once confirmed, a later snapshot is authoritative (here: the turn was unwound).
    handleEvent(historyUpdated([earlierAnswer]), state, daemon);
    expect(userTexts(state)).toEqual([]);
  });

  test("a snapshot that already holds the send confirms it in place", () => {
    const state = openState();
    const daemon = fakeDaemon();
    send(state, "hello", 1_000);

    // A woken Chrono sleep confirms by snapshot rather than user_message.
    handleEvent(historyUpdated([earlierAnswer, userEntry("hello", 1_000)]), state, daemon);
    expect(userTexts(state)).toEqual(["hello"]);
    expect(state.unconfirmedSends).toEqual([]);
    // The late echo of the same send does not add a second bubble.
    handleEvent({ type: "user_message", convId: CONV, text: "hello", startedAt: 1_000 }, state, daemon);
    expect(userTexts(state)).toEqual(["hello"]);
  });

  test("an identical earlier message is not mistaken for the confirmation", () => {
    const state = openState();
    const daemon = fakeDaemon();
    state.messages.push({ role: "user", text: "again", metadata: createMessageMetadata(800, MODEL, { endedAt: 800 }) });
    send(state, "again", 1_000);

    handleEvent(historyUpdated([earlierAnswer, userEntry("again", 800)]), state, daemon);
    expect(userTexts(state)).toEqual(["again", "again"]);
    expect(state.unconfirmedSends).toHaveLength(1);
  });

  test("an open/reconnect load in flight during the send keeps it", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const echo = send(state, "typed fast", 1_000);

    handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
    expect(state.messages.at(-1)).toBe(echo);
    expect(state.pendingAI?.metadata?.startedAt).toBe(1_000);
  });

  test("a send that lost the race to a daemon-started turn is queued behind it", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const images: ImageAttachment[] = [{ mediaType: "image/png", base64: "AAAA", sizeBytes: 3 }];
    send(state, "are you there?", 1_000, images);
    // The notification turn's start reached this client first.
    handleEvent({ type: "streaming_started", convId: CONV, provider: "openai", model: MODEL, startedAt: 990, snapshotKind: "start" } as Event, state, daemon);

    handleEvent({ type: "error", reqId: turnRequestId(1_000, 7), convId: CONV, message: "Already streaming" }, state, daemon);

    expect(userTexts(state)).toEqual([]);
    expect(daemon.queued).toEqual([{ convId: CONV, text: "are you there?", timing: "message-end", images, queueId: daemon.queued[0]!.queueId }]);
    expect(state.queuedMessages).toEqual([expect.objectContaining({ id: daemon.queued[0]!.queueId, optimistic: true, convId: CONV, text: "are you there?", timing: "message-end", images })]);
    // The other turn's live response stays; no error is shown for a queued message.
    expect(state.pendingAI?.metadata?.startedAt).toBe(990);
    expect(state.messages.some(message => message.role === "system")).toBe(false);
    expect(state.unconfirmedSends).toEqual([]);
  });

  test("a daemon-started user turn arriving first goes above the pending send", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const echo = send(state, "mine", 1_000);

    handleEvent({ type: "user_message", convId: CONV, text: "[notification] build done", startedAt: 990, automation: { kind: "external_notification" } }, state, daemon);
    expect(userTexts(state)).toEqual(["[notification] build done", "mine"]);
    expect(state.messages.at(-1)).toBe(echo);
  });

  test("a send rejected for the conversation the user left is still queued", () => {
    const state = openState();
    const daemon = fakeDaemon();
    send(state, "for the other one", 1_000);
    state.convId = "elsewhere";

    handleEvent({ type: "error", reqId: turnRequestId(1_000, 1), convId: CONV, message: "Already streaming" }, state, daemon);
    expect(daemon.queued.map(call => call.convId)).toEqual([CONV]);
  });

  test.each(["new text", "new quote", "new photo", "timing", "other chat", "later send", "plain reply"])(
    "a refused direct message keeps the right quote and photo separate from %s", mode => {
      const state = openState();
      const daemon = fakeDaemon();
      const photo: ImageAttachment = { mediaType: "image/png", base64: "YQ==", sizeBytes: 1 };
      const original = send(state, "first", 1000, [photo]);
      const quote = { id: "original", author: "agent" as const, excerpt: "choose", at: 320 };
      if (mode !== "plain reply") original.metadata!.replyTo = quote;
      const away = mode === "other chat" || mode === "later send";
      if (away) handleEvent({ ...conversationLoaded([]), convId: "different" } as Event, state, daemon);
      const nextQuote = mode === "new quote" || mode === "plain reply"
        ? { convId: CONV, quote: { ...quote, id: "newer" } } : null;
      const images = mode === "new photo" ? [{ ...photo, base64: "Yg==" }] : [];
      const text = mode === "new quote" || images.length ? "" : "follow-up";
      state.inputBuffer = text;
      state.replyTarget = nextQuote;
      state.pendingImages = [...images];
      if (mode === "timing") openQueuePrompt(state, text);
      handleEvent({ type: "error", reqId: turnRequestId(1000, 2), convId: CONV, message: "Refused" }, state, daemon);
      if (away) handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
      expect(state.inputBuffer).toBe(text);
      expect(state.replyTarget).toEqual(nextQuote);
      expect(state.pendingImages).toEqual(images);
      if (!away) expect(state.messages.at(-1)).toMatchObject({
        role: "system", text: expect.stringContaining("Message not sent. Kept"),
      });
      if (mode === "timing") {
        expect(confirmQueueMessage(state)).toEqual({ action: "send_direct", text, images: undefined });
        expect(state.inputBuffer).toBe("");
      }
      if (mode === "later send") noteOwnerSend(state, CONV);
      state.inputBuffer = "";
      state.pendingImages = [];
      state.replyTarget = null;
      openEditMessageModal(state);
      expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
      expect(state.inputBuffer).toBe("first");
      expect(state.pendingImages).toEqual([photo]);
      expect(state.replyTarget as RenderState["replyTarget"]).toEqual(mode === "plain reply" ? null : { convId: CONV, quote });
      state.inputBuffer = "";
      state.pendingImages = [];
      state.replyTarget = null;
      handleEvent(conversationLoaded([earlierAnswer]), state, daemon);
      expect(state.inputBuffer).toBe("");
      expect(state.keptDrafts.size).toBe(0);
      expect(daemon.queued).toEqual([]);
    },
  );

  test("any other rejection returns the message to the prompt with a clear error", () => {
    const state = openState();
    const daemon = fakeDaemon();
    send(state, "first line", 1_000);
    state.inputBuffer = "draft";

    handleEvent({ type: "error", reqId: turnRequestId(1_000, 2), convId: CONV, message: "Conversation unwind in progress" }, state, daemon);

    expect(userTexts(state)).toEqual([]);
    expect(state.pendingAI).toBeNull();
    expect(state.inputBuffer).toBe("draft\nfirst line");
    expect(state.cursorPos).toBe(state.inputBuffer.length);
    expect(daemon.queued).toEqual([]);
    const notice = state.messages.at(-1);
    expect(notice?.role).toBe("system");
    expect(notice?.role === "system" && notice.text).toContain("Message not sent: Conversation unwind in progress");
  });

  for (const action of ["queue", "send_direct", "cancel"] as const) {
    test(`a refusal during the follow-up timing prompt survives ${action}`, () => {
      const state = openState();
      const daemon = fakeDaemon();
      const original: ImageAttachment = { mediaType: "image/png", base64: "YQ==", sizeBytes: 1 };
      const next: ImageAttachment = { mediaType: "image/png", base64: "Yg==", sizeBytes: 1 };
      send(state, "first", 1_000, [original]);
      state.inputBuffer = " follow-up ";
      state.pendingImages = [next];
      openQueuePrompt(state, "follow-up");
      handleEvent({ type: "error", reqId: turnRequestId(1_000, 1), convId: CONV, message: "Refused" }, state, daemon);
      if (action === "queue") state.pendingAI = createPendingAI(1_100, MODEL);

      if (action === "cancel") {
        cancelQueuePrompt(state);
        expect(state.inputBuffer).toBe("follow-up\nfirst");
        expect(state.pendingImages).toEqual([next, original]);
      } else {
        expect(confirmQueueMessage(state)).toMatchObject({ action, text: "follow-up", images: [next] });
        expect(state.inputBuffer).toBe("first");
        expect(state.pendingImages).toEqual([original]);
      }
      expect(state.cursorPos).toBe(state.inputBuffer.length);
    });
  }

  test("an unrelated error leaves the pending send alone", () => {
    const state = openState();
    const daemon = fakeDaemon();
    const echo = send(state, "hello", 1_000);

    handleEvent({ type: "error", reqId: "load_tool_outputs:9", convId: CONV, message: "Tool output unavailable" }, state, daemon);
    expect(state.messages).toContain(echo);
    expect(state.pendingAI?.metadata?.startedAt).toBe(1_000);
    expect(state.unconfirmedSends).toHaveLength(1);
  });

  test("a slow admission still restores the refused prompt after a history refresh", () => {
    const state = openState();
    const client = new DaemonClient(event => handleEvent(event, state, client));
    const wire = client as any;
    const writes: { reqId: string }[] = [];
    wire.socket = { write: (line: string) => writes.push(JSON.parse(line)) };
    wire._connected = true;
    client.sendMessage(CONV, "still waiting", 1_000);
    send(state, "still waiting", 1_000);
    state.unconfirmedSends[0]!.sentAt -= UNCONFIRMED_SEND_TTL_MS + 1;
    state.inputBuffer = "new draft";
    handleEvent(historyUpdated([earlierAnswer]), state, client);
    expect(userTexts(state)).toEqual(["still waiting"]);
    expect(state.pendingAI?.metadata?.startedAt).toBe(1_000);
    wire.onData(JSON.stringify({ type: "error", convId: CONV, reqId: writes[0]!.reqId, message: "Refused" }) + "\n");

    expect(state.inputBuffer).toBe("new draft\nstill waiting");
    expect(state.unconfirmedSends).toEqual([]);
    expect(wire.flushPendingCommands()).toEqual([]);
  });

  test("loading another conversation cannot expire a still replayable background send", () => {
    const state = openState();
    const client = new DaemonClient(event => handleEvent(event, state, client));
    const wire = client as any;
    wire.socket = { write() {} };
    wire._connected = true;
    client.sendMessage(CONV, "slow", 1_000);
    send(state, "slow", 1_000);
    state.unconfirmedSends[0]!.sentAt -= UNCONFIRMED_SEND_TTL_MS + 1;
    handleEvent({ ...conversationLoaded([]), convId: "other" } as Event, state, client);
    const [replayed] = wire.flushPendingCommands();
    wire.onData(JSON.stringify({ type: "error", convId: CONV, reqId: replayed.reqId, message: "Already streaming" }) + "\n");

    expect(state.queuedMessages).toMatchObject([{ convId: CONV, text: "slow" }]);
    expect(state.convId).toBe("other");
    expect(userTexts(state)).toEqual([]);
    expect(state.unconfirmedSends).toEqual([]);
  });

  test("a send with no verdict for a minute yields to the snapshot", () => {
    const state = openState();
    send(state, "lost", 1_000);
    state.messages = state.messages.filter(message => message.role !== "user");
    state.pendingAI = null;

    expect(restoreUnconfirmedSends(state, CONV, Date.now() + UNCONFIRMED_SEND_TTL_MS)).toBe(false);
    expect(userTexts(state)).toEqual([]);
    expect(state.unconfirmedSends).toEqual([]);
  });

  test("the daemon's ack confirms the send by its request id", () => {
    const state = openState();
    const daemon = fakeDaemon();
    send(state, "hello", 1_000);

    handleEvent({ type: "ack", reqId: turnRequestId(1_000, 3), convId: CONV }, state, daemon);
    expect(state.unconfirmedSends).toEqual([]);
    expect(userTexts(state)).toEqual(["hello"]);
  });

  test("a send the client sent again after reconnecting outlives the snapshot that follows", () => {
    const state = openState();
    send(state, "after a long outage", 1_000);
    state.messages = state.messages.filter(message => message.role !== "user");
    state.pendingAI = null;
    const later = Date.now() + UNCONFIRMED_SEND_TTL_MS;

    noteResentDirectSends(state, [{ type: "send_message", reqId: turnRequestId(1_000, 1), convId: CONV, text: "after a long outage", startedAt: 1_000, acceptAck: true }], later);
    expect(restoreUnconfirmedSends(state, CONV, later + 1)).toBe(true);
    expect(userTexts(state)).toEqual(["after a long outage"]);
    expect((state.pendingAI as RenderState["pendingAI"])?.metadata?.startedAt).toBe(1_000);
  });

  test("switching daemons keeps unconfirmed sends with the original chat", () => {
    const state = openState();
    const image: ImageAttachment = { mediaType: "image/png", base64: "aGk=", sizeBytes: 2 };
    state.inputBuffer = "draft";
    send(state, "never answered", 1_000, [image]);

    expect(keepUnconfirmedSends(state)).toBe(1);
    expect(userTexts(state)).toEqual([]);
    expect(state.pendingAI).toBeNull();
    expect(state.inputBuffer).toBe("draft");
    expect(state.pendingImages).toEqual([]);
    expect([...state.routeDrafts]).toEqual([[expect.objectContaining({ text: "never answered", images: [image] }), CONV]]);
    expect(state.unconfirmedSends).toEqual([]);
  });
});

describe("prompt receipts with a shared client clock", () => {
  test("the optimistic copy inside a retained prefix cannot keep a confirmed send pending", () => {
    const state = openState(), daemon = fakeDaemon();
    send(state, "mine", 1000).metadata!.directSendId = "mine-id";
    const entry = { type: "user" as const, text: "mine", metadata: { ...createMessageMetadata(1000, MODEL), directSendId: "mine-id" } };
    handleEvent({ ...historyUpdated([entry]), historyStartIndex: 2, historyStartUserIndex: 0, historyTotalEntries: 3 } as Event, state, daemon);
    expect(userTexts(state)).toEqual(["mine"]);
    expect(state.unconfirmedSends).toHaveLength(0);
    expect(state.pendingAI).toBeNull();
    handleEvent(historyUpdated([earlierAnswer]), state, daemon);
    expect(userTexts(state)).toEqual([]);
  });

  for (const kind of ["live", "refresh", "load", "queued", "automated", "photo"]) {
    test(`a legacy send survives a conflicting ${kind} receipt and can still be refused`, () => {
      const state = openState(), daemon = fakeDaemon();
      const photo = (base64: string): ImageAttachment => ({ mediaType: "image/png", base64, sizeBytes: 1 });
      const local = send(state, "mine", 1000, kind === "photo" ? [photo("YQ==")] : undefined);
      const metadata = createMessageMetadata(1000, MODEL);
      if (kind === "queued") metadata.queueEntryId = "q";
      if (kind === "automated") metadata.automation = { kind: "external_notification" };
      const text = ["queued", "automated", "photo"].includes(kind) ? "mine" : "peer";
      const images = kind === "photo" ? [photo("Yg==")] : undefined;
      const snapshot = [earlierAnswer, { type: "user" as const, text, metadata, images }];
      if (kind === "live" || kind === "photo") {
        handleEvent({ type: "user_message", convId: CONV, text, startedAt: 1000, images, messageId: "peer" }, state, daemon);
      } else {
        handleEvent(kind === "load" ? conversationLoaded(snapshot) : historyUpdated(snapshot), state, daemon);
      }
      expect(state.unconfirmedSends.map(send => send.message)).toEqual([local]);
      expect(userTexts(state)).toEqual([text, "mine"]);
      handleEvent({ type: "error", convId: CONV, reqId: turnRequestId(1000, 1), message: "Already streaming" }, state, daemon);
      expect(daemon.queued.map(q => q.text)).toEqual(["mine"]);
      expect(daemon.queued[0]?.images).toEqual(local.images);
      expect(userTexts(state)).toEqual([text]);
    });
  }

  test("legacy replies to different messages are distinct even when their text matches", () => {
    const state = openState(), daemon = fakeDaemon();
    const local = send(state, "yes", 1000);
    const quote = { id: "local", author: "agent" as const, excerpt: "continue?", at: 900 };
    local.metadata!.replyTo = quote;
    handleEvent({ type: "user_message", convId: CONV, startedAt: 1000, text: "yes", replyTo: { ...quote, id: "peer" } }, state, daemon);
    expect(state.unconfirmedSends).toHaveLength(1);
    expect(userTexts(state)).toEqual(["yes", "yes"]);
  });

  test.each([0, 7])("a bounded refresh keeps identical legacy prompts at separate user indices starting at %i", first => {
    const state = openState(), daemon = fakeDaemon();
    const again = () => userEntry("again", 1000);
    const start = first * 2;
    const refresh = (entries: DisplayEntry[], offset: number) => handleEvent({
      ...historyUpdated(entries), historyStartIndex: start + offset * 2,
      historyStartUserIndex: first + offset, historyTotalEntries: start + 3,
    } as Event, state, daemon);
    refresh([again(), earlierAnswer, again()], 0);
    refresh([again()], 1);
    expect(userTexts(state)).toEqual(["again", "again"]);
    expect(reviewedLastUser(state)?.index).toBe(first + 1);
    expect(state.messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("a repeated legacy send can overlap the new page without erasing an even earlier identical prompt", () => {
    const state = openState(), daemon = fakeDaemon();
    handleEvent(historyUpdated([userEntry("again", 1000), earlierAnswer]), state, daemon);
    send(state, "again", 1000);
    handleEvent({ ...historyUpdated([userEntry("again", 1000)]),
      historyStartIndex: 3, historyStartUserIndex: 1, historyTotalEntries: 4 } as Event, state, daemon);
    expect(userTexts(state)).toEqual(["again", "again"]);
    expect(state.unconfirmedSends).toHaveLength(0);
    expect(reviewedLastUser(state)?.index).toBe(1);
  });

  test("two canonical legacy turns can share an identical timestamp and content", () => {
    const state = openState();
    handleEvent(historyUpdated([userEntry("again", 1000), earlierAnswer, userEntry("again", 1000)]), state, fakeDaemon());
    expect(userTexts(state)).toEqual(["again", "again"]);
  });

  test("an unrelated legacy echo and start cannot retire a send before reconnect", () => {
    const client = new DaemonClient(() => {});
    const wire = client as any;
    wire.socket = { write() {} };
    wire._connected = true;
    const receive = (frame: object) => wire.onData(JSON.stringify({ convId: CONV, startedAt: 1000, ...frame }) + "\n");
    client.sendMessage(CONV, "mine", 1000);
    receive({ type: "user_message", text: "peer" });
    receive({ type: "streaming_started", provider: "openai", model: MODEL });
    expect(client.hasUnresolvedSend(CONV, 1000)).toBe(true);
    receive({ type: "user_message", text: "mine" });
    expect(client.hasUnresolvedSend(CONV, 1000)).toBe(false);
  });
});
