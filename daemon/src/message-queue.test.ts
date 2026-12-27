import { afterAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { conversationsDir } from "@exocortex/shared/paths";
import { isSqliteConversationStore, save, saveUnwind } from "./persistence";
import type { Conversation } from "./messages";
const legacyFileTest = isSqliteConversationStore() ? test.skip : test;

import {
  clearAllQueuedMessages,
  consumeQueuedCommand,
  drainQueuedMessages,
  getQueuedMessageById,
  getQueuedMessages,
  listQueuedMessages,
  loadQueuedMessagesFromDisk,
  moveQueuedMessage,
  observeQueuedMessages,
  pushGlobalIdleQueuedMessage,
  pushQueuedMessage,
  queuedMessageDelivered,
  queuedMessageEdit,
  pullBackQueuedMessage,
  removeDeliveredMessages,
  removeQueuedMessageById,
  setMessageQueuePersistenceFailureForTest,
  setQueuedMessagesChangedListener,
  storeTakenMessages,
  storingTakenMessage,
  suspendQueuedMessageDelivery,
  resumeQueuedMessageDelivery,
  updateQueuedMessage,
} from "./message-queue";

beforeEach(() => {
  setQueuedMessagesChangedListener(null);
  setMessageQueuePersistenceFailureForTest(null);
  clearAllQueuedMessages();
});

afterAll(() => {
  setMessageQueuePersistenceFailureForTest(null);
  setQueuedMessagesChangedListener(null);
  clearAllQueuedMessages();
});

describe("durable daemon message queue", () => {
  test("duplicate provider receipts cannot end a pending save and a refusal releases only its own entries", async () => {
    const write = Promise.withResolvers<void>();
    const first = storeTakenMessages([{ id: "a" }, { id: "b" }], () => write.promise);
    const pending = storingTakenMessage("a");
    expect(pending).toBeDefined();
    await storeTakenMessages([{ id: "a" }, { id: "c" }], async () => {});
    expect(storingTakenMessage("a")).toBe(pending);
    expect(storingTakenMessage("b")).toBe(pending);
    expect(storingTakenMessage("c")).toBeUndefined();
    write.reject(new Error("save refused"));
    await expect(first).rejects.toThrow("save refused");
    await pending;
    expect(storingTakenMessage("a")).toBeUndefined();
    expect(storingTakenMessage("b")).toBeUndefined();
  });

  test("tells observers of every change to what a conversation's turn would take, until they stop", () => {
    let changes = 0;
    const stop = observeQueuedMessages(() => { changes += 1; });
    pushQueuedMessage("conv-observed", "first", "next-turn", undefined, undefined, undefined, "observed-1");
    updateQueuedMessage("observed-1", "edited", "next-turn");
    suspendQueuedMessageDelivery("conv-observed");
    resumeQueuedMessageDelivery("conv-observed");
    removeQueuedMessageById("observed-1");
    expect(changes).toBe(5);

    stop();
    pushQueuedMessage("conv-observed", "unobserved", "next-turn");
    expect(changes).toBe(5);
  });

  test("knows what it delivered, and that what was made since it started was not delivered otherwise", async () => {
    const start = Date.now(), minutes = (n: number) => start + n * 60_000;
    await pushQueuedMessage("conv-a", "hello", "next-turn", undefined, undefined, undefined, "sent", start);
    removeDeliveredMessages(["sent"]);
    expect(getQueuedMessageById("sent")).toBeUndefined();
    expect(queuedMessageDelivered("sent", start)).toBe(true);
    try {
      setSystemTime(minutes(30));
      expect(queuedMessageDelivered("new", minutes(30))).toBe(false);
      expect(queuedMessageDelivered("new", minutes(12))).toBe(false);
      // From before the start, by a clock that may be off; without a time; from a clock far ahead.
      for (const createdAt of [minutes(-1), minutes(9), undefined, minutes(32)]) expect(queuedMessageDelivered("new", createdAt)).toBeUndefined();
    } finally { setSystemTime(); }
  });

  test("a command without a stored prompt remains queued on a refused removal", async () => {
    const { id, createdAt } = await pushGlobalIdleQueuedMessage("conv-a", "/replay", undefined, { command: { name: "/replay" } });
    setMessageQueuePersistenceFailureForTest(new Error("disk full"));
    try {
      await expect(consumeQueuedCommand(id, () => false, () => false)).rejects.toThrow("disk full");
      expect(getQueuedMessageById(id)?.command?.name).toBe("/replay");
      expect(queuedMessageDelivered(id, createdAt)).not.toBe(true);
    } finally { setMessageQueuePersistenceFailureForTest(null); }
  });

  test("rolls back in-memory mutations when durable queue persistence fails", async () => {
    setMessageQueuePersistenceFailureForTest(new Error("queue disk unavailable"));
    await expect(pushQueuedMessage("conv-a", "not durable", "next-turn", undefined, undefined, undefined, "failed-id"))
      .rejects.toThrow("queue disk unavailable");
    expect(getQueuedMessageById("failed-id")).toBeUndefined();
    expect(listQueuedMessages()).toEqual([]);

    setMessageQueuePersistenceFailureForTest(null);
    pushQueuedMessage("conv-a", "durable", "next-turn", undefined, undefined, undefined, "kept-id");
    expect(getQueuedMessageById("kept-id")?.text).toBe("durable");
  });

  test("persists stable identities and FIFO order across an in-process daemon reload", () => {
    pushQueuedMessage("conv-a", "same", "next-turn", undefined, 2, undefined, "queue-a", 10);
    pushQueuedMessage("conv-a", "same", "message-end", undefined, 1, undefined, "queue-b", 20);

    expect(loadQueuedMessagesFromDisk()).toBe(2);
    expect(getQueuedMessages("conv-a").map(message => message.id)).toEqual(["queue-a", "queue-b"]);
    expect(drainQueuedMessages("conv-a", "next-turn").map(message => message.id)).toEqual(["queue-a"]);
    expect(getQueuedMessages("conv-a").map(message => message.id)).toEqual(["queue-b"]);
  });

  test("reloading keeps steer, next-turn and message-end distinct", () => {
    for (const timing of ["steer", "next-turn", "message-end"] as const) {
      pushQueuedMessage("conv-modes", "same", timing);
    }
    expect(loadQueuedMessagesFromDisk()).toBe(3);
    expect(getQueuedMessages("conv-modes").map(message => message.timing)).toEqual(["steer", "next-turn", "message-end"]);
  });

  test("publishes and persists automated-message provenance", () => {
    const automation = { kind: "background_task_completion" as const, sourceId: "bash:123" };
    pushQueuedMessage("conv-a", "finished", "next-turn", undefined, undefined, undefined, "automated", 10, automation);

    expect(listQueuedMessages()).toEqual([
      expect.objectContaining({ id: "automated", automation }),
    ]);
    expect(loadQueuedMessagesFromDisk()).toBe(1);
    expect(getQueuedMessageById("automated")?.automation).toEqual(automation);
  });

  test("removes duplicate-text entries by id without touching their neighbor", () => {
    pushQueuedMessage("conv-a", "duplicate", "next-turn", undefined, undefined, undefined, "first");
    pushQueuedMessage("conv-a", "duplicate", "message-end", undefined, undefined, undefined, "second");

    expect(removeQueuedMessageById("second")).toBe(true);
    expect(getQueuedMessageById("first")?.timing).toBe("next-turn");
    expect(getQueuedMessageById("second")).toBeUndefined();
  });

  test.each(["edit", "pullback", "retime", "message-end"])("later input waits for the earlier prompt's delivery decision (%s)", async action => {
    const persistence = await import("./persistence");
    const id = "ordered";
    const timing = action === "retime" || action === "message-end" ? "message-end" : "next-turn";
    const first = await pushQueuedMessage(id, "first", timing);
    const offered = await pushQueuedMessage(id, "already offered", "next-turn");
    await pushQueuedMessage(id, "later", "next-turn");
    await pushQueuedMessage(id, "interrupt", "steer");
    const unsubscribe = observeQueuedMessages(() => {}, id, { has: key => key === offered.id });
    const gate = Promise.withResolvers<void>();
    const save = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(() => gate.promise);
    const pending = () => getQueuedMessages(id, { forDelivery: true }).map(entry => entry.text);
    const change = action === "pullback" ? pullBackQueuedMessage(first.id, () => undefined)
      : updateQueuedMessage(first.id, "edited", action === "message-end" ? "message-end" : "next-turn");
    try {
      expect(change).toBeTruthy();
      expect(pending()).toEqual(action === "message-end" ? ["already offered", "later", "interrupt"] : ["already offered", "interrupt"]);
    } finally {
      gate.resolve();
      await queuedMessageEdit(first.id);
      unsubscribe();
      save.mockRestore();
    }
    expect(pending()).toEqual([...(action === "pullback" ? [] : ["edited"]), "already offered", "later", "interrupt"]);
  });

  test("edits and reorders entries by stable id", () => {
    pushQueuedMessage("conv-a", "one", "message-end", undefined, undefined, undefined, "one");
    pushQueuedMessage("conv-a", "two", "message-end", undefined, undefined, undefined, "two");

    expect(updateQueuedMessage("two", "two edited", "next-turn")).toBe(true);
    expect(moveQueuedMessage("two", "up")).toBe(true);
    expect(getQueuedMessages("conv-a").map(message => [message.id, message.text, message.timing])).toEqual([
      ["two", "two edited", "next-turn"],
      ["one", "one", "message-end"],
    ]);
  });

  test("temporarily gates delivery without removing durable queue state", () => {
    pushQueuedMessage("conv-a", "keep me", "message-end", undefined, undefined, undefined, "suspended");

    suspendQueuedMessageDelivery("conv-a");
    expect(getQueuedMessages("conv-a")).toEqual([]);
    expect(listQueuedMessages().map(message => message.id)).toEqual(["suspended"]);

    resumeQueuedMessageDelivery("conv-a");
    expect(getQueuedMessages("conv-a").map(message => message.id)).toEqual(["suspended"]);
  });

  test("persists global-idle target metadata for daemon-side scheduling", () => {
    pushGlobalIdleQueuedMessage("conv-a", "after build", undefined, {
      id: "idle-a",
      waitTarget: { type: "folder", folderId: "folder-a", label: "Build" },
      target: "conversation",
      createdAt: 30,
    });

    loadQueuedMessagesFromDisk();
    expect(listQueuedMessages()).toEqual([{
      id: "idle-a",
      convId: "conv-a",
      text: "after build",
      timing: "message-end",
      source: "global-idle",
      target: "conversation",
      waitTarget: { type: "folder", folderId: "folder-a", label: "Build" },
      createdAt: 30,
    }]);
  });

  test("persists timed /queue delays with the creation time they count from", () => {
    pushGlobalIdleQueuedMessage("conv-a", "later", undefined, {
      id: "delay-a",
      waitTarget: { type: "delay", delayMs: 29_041_000, label: "8h4m1s" },
      target: "conversation",
      createdAt: 40,
    });

    loadQueuedMessagesFromDisk();
    expect(getQueuedMessageById("delay-a")).toEqual(expect.objectContaining({
      source: "global-idle",
      waitTarget: { type: "delay", delayMs: 29_041_000, label: "8h4m1s" },
      createdAt: 40,
    }));
  });

  test("persists generic queued command metadata across an in-process daemon reload", () => {
    pushGlobalIdleQueuedMessage("conv-a", "/replay", undefined, {
      id: "replay-a",
      command: { name: "/replay" },
      target: "conversation",
      createdAt: 31,
    });

    loadQueuedMessagesFromDisk();
    expect(getQueuedMessageById("replay-a")).toEqual(expect.objectContaining({
      text: "/replay",
      command: { name: "/replay" },
      source: "global-idle",
      target: "conversation",
    }));

    const publicSnapshot = listQueuedMessages();
    publicSnapshot[0].command!.name = "/mutated-by-client";
    expect(getQueuedMessageById("replay-a")?.command?.name).toBe("/replay");
  });

  test("drops a crash-window queue copy whose id is already durable in history", () => {
    pushQueuedMessage("conv-a", "accepted", "message-end", undefined, undefined, undefined, "accepted-id");
    pushQueuedMessage("conv-a", "pending", "message-end", undefined, undefined, undefined, "pending-id");

    expect(loadQueuedMessagesFromDisk(new Set(["accepted-id"]))).toBe(1);
    expect(listQueuedMessages().map(message => message.id)).toEqual(["pending-id"]);
  });

  legacyFileTest("durably acknowledges an orphan unwind tombstone after startup recovery", () => {
    const id = `test-queue-orphan-unwind-${Date.now()}`;
    const conv: Conversation = {
      id,
      provider: "openai",
      model: "gpt-5.6-sol",
      effort: "medium",
      fastMode: false,
      messages: [{ role: "user", content: "remove", metadata: null }],
      createdAt: 1,
      updatedAt: 1,
      lastContextTokens: null,
      marked: false,
      pinned: false,
      sortOrder: -1,
      title: "orphan tombstone",
    };
    save(conv);
    saveUnwind(conv, { ...conv, messages: [], updatedAt: 2 }, 0, {
      operationId: "orphan-unwind",
      userMessageIndex: 0,
      historyTotalEntries: 0,
      messageCount: 0,
      supersededQueueIds: ["orphaned-queue-entry"],
    });
    const conversationPath = join(conversationsDir(), `${id}.json`);
    const unwindPath = join(conversationsDir(), `${id}.unwind`);
    rmSync(conversationPath);
    pushQueuedMessage(id, "stale queued intent", "message-end", undefined, undefined, undefined, "orphaned-queue-entry");

    expect(loadQueuedMessagesFromDisk()).toBe(0);
    expect(getQueuedMessageById("orphaned-queue-entry")).toBeUndefined();
    expect(existsSync(unwindPath)).toBe(false);
  });

  test("notifies clients with authoritative full snapshots after mutations", () => {
    const snapshots: string[][] = [];
    setQueuedMessagesChangedListener(messages => snapshots.push(messages.map(message => message.id)));

    pushQueuedMessage("conv-a", "one", "message-end", undefined, undefined, undefined, "one");
    pushQueuedMessage("conv-b", "two", "message-end", undefined, undefined, undefined, "two");
    removeQueuedMessageById("one");

    expect(snapshots).toEqual([["one"], ["one", "two"], ["two"]]);
  });
});
