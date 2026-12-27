import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { broadcastConversationUpdated, broadcastFolderUpserts, sendNewestHistory } from "./conversation-events";
import * as convStore from "./conversations";
import type { DaemonServer } from "./server";

const ids: string[] = [];

function mkId(suffix: string): string {
  const id = `test-conv-events-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(id);
  return id;
}

function captureServer() {
  const events: unknown[] = [];
  const server = {
    broadcast(event: unknown) {
      events.push(event);
    },
  } as unknown as DaemonServer;

  return { server, events };
}

afterEach(() => {
  for (const id of ids.splice(0)) convStore.remove(id);
});

describe("broadcastConversationUpdated", () => {
  test("does not broadcast a null summary for a missing conversation", () => {
    const { server, events } = captureServer();

    expect(broadcastConversationUpdated(server, "missing-conversation")).toBe(false);

    expect(events).toEqual([]);
  });

  test("broadcasts conversation_updated when a summary exists", () => {
    const id = mkId("existing");
    convStore.create(id, "openai", "gpt-5.5");
    const { server, events } = captureServer();

    expect(broadcastConversationUpdated(server, id)).toBe(true);

    expect(events).toMatchObject([{ type: "conversation_updated", summary: { id } }]);
  });

  test("includes special stream stop reason when provided", () => {
    const id = mkId("stop-reason");
    convStore.create(id, "openai", "gpt-5.5");
    const { server, events } = captureServer();

    expect(broadcastConversationUpdated(server, id, "daemon-restart")).toBe(true);

    expect(events).toMatchObject([{ type: "conversation_updated", summary: { id }, streamStopReason: "daemon-restart" }]);
  });
});

test("folder upserts expand instructions for only the requested path and keep a full legacy list", () => {
  const root = convStore.createFolder("parent", null, [], false)!;
  const child = convStore.createFolder("child", root.id, [], false)!;
  convStore.createFolder("unrelated", root.id, [], false);
  convStore.setFolderInstructions(root.id, "inherited");
  const selected = new Set([child.id, "missing", root.id]);
  const all = convStore.listSidebarState();
  const publish = mock((_event: unknown, _legacy: () => unknown) => {});
  const list = spyOn(convStore, "listFolders");
  try {
    broadcastFolderUpserts({ broadcastSidebarStatePatched: publish } as unknown as DaemonServer, selected);
    expect(list).toHaveBeenCalledWith(selected);
    expect(publish.mock.calls[0]![0]).toEqual({
      type: "sidebar_state_patched", folders: all.folders.filter(folder => selected.has(folder.id)),
    });
    expect(publish.mock.calls[0]![1]()).toEqual({ type: "conversation_moved", ...all });
  } finally {
    list.mockRestore();
    convStore.deleteFolder(root.id, "recursive", false);
  }
});

describe("sendNewestHistory", () => {
  test.each(["save", "page", "neither"])("refresh checks for viewers after each wait (departure during %s)", async (stage) => {
    let watching = true;
    const send = mock(() => {});
    const server = {
      sendHistoryUpdatedToSubscribers: send,
      hasSubscribers: () => watching,
      hasLegacyHistorySubscribers: () => false,
    } as unknown as DaemonServer;
    const save = spyOn(convStore, "saved").mockImplementation(async () => {
      if (stage === "save") watching = false;
    });
    const read = spyOn(convStore, "readPagesAhead").mockImplementation(async () => {
      if (stage === "page") watching = false;
      return null;
    });
    const page = spyOn(convStore, "getStoredDisplayPage").mockReturnValue(null);
    const snapshot = spyOn(convStore, "getRenderSnapshot").mockReturnValue({
      convId: "test-history", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
      entries: [], contextTokens: null, toolOutputsIncluded: false,
    });
    try {
      await sendNewestHistory(server, "test-history");
      expect(read).toHaveBeenCalledTimes(stage === "save" ? 0 : 1);
      expect(page).toHaveBeenCalledTimes(stage === "neither" ? 1 : 0);
      expect(snapshot).toHaveBeenCalledTimes(stage === "neither" ? 1 : 0);
      expect(send).toHaveBeenCalledTimes(stage === "neither" ? 1 : 0);
    } finally {
      save.mockRestore();
      read.mockRestore();
      page.mockRestore();
      snapshot.mockRestore();
    }
  });
});
