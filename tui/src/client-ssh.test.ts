import { describe, expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { DaemonClient } from "./client";
import { handleEvent } from "./events";
import { createInitialState, resetDraftConversationState, resetNewConversationDefaults } from "./state";
import { tryCommand } from "./commands";
import { expandMacros, getMacroArgs, macroEnvironmentForState } from "./macros";
import { repoRoot } from "@exocortex/shared/paths";
import type { MacroEnvironment } from "@exocortex/shared/protocol";
import type { SshProcess } from "@exocortex/shared/ssh-transport";
import { encodeHistoryDelta, type HistoryResponse } from "@exocortex/shared/history-delta";

class FakeProcess extends EventEmitter implements SshProcess {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  input = "";
  killed = false;

  constructor() {
    super();
    this.stdin.on("data", chunk => { this.input += chunk.toString("utf8"); });
  }

  kill(): boolean {
    if (this.killed) return false;
    this.killed = true;
    queueMicrotask(() => this.emit("close", 0, null));
    return true;
  }
}

/** The probe's ping, once its complete line has been written. */
function probePing(child: FakeProcess): { reqId: string } | null {
  for (const line of child.input.split("\n").slice(0, -1)) {
    const command = JSON.parse(line);
    if (command.type === "ping") return command;
  }
  return null;
}

function respondingProbe(bufferedEvent?: Record<string, unknown>): FakeProcess {
  const child = new FakeProcess();
  let handled = false;
  child.stdin.on("data", () => {
    if (handled) return;
    const command = probePing(child);
    if (!command) return;
    handled = true;
    child.stdout.write(
      `${JSON.stringify({ type: "pong", reqId: command.reqId })}\n`
      + (bufferedEvent ? `${JSON.stringify(bufferedEvent)}\n` : ""),
    );
  });
  return child;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(1);
  }
}

describe("DaemonClient SSH routing", () => {
  test("defaults follow successful host switches and mutations target only the connected SSH host", async () => {
    const firstDefaults = {
      configured: true,
      defaults: { provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false },
    } as const;
    const secondDefaults = {
      configured: true,
      defaults: { provider: "openai", model: "gpt-6.1-sol", effort: "xhigh", fastMode: true },
    } as const;
    const bootstrap = (conversationDefaults: typeof firstDefaults | typeof secondDefaults) => ({
      type: "tools_available", providers: [], tools: [],
      authByProvider: {}, authInfoByProvider: {}, conversationDefaults,
    });
    const first = respondingProbe(bootstrap(firstDefaults));
    const failed = new FakeProcess();
    const second = respondingProbe(bootstrap(secondDefaults));
    const processes = [first, failed, second];
    const state = createInitialState();
    const client = new DaemonClient(event => {
      // Mirror main.ts's route-switch reset before bootstrap is released.
      if (event.type === "ssh_status" && event.state === "connected" && event.switched) {
        state.conversationDefaults = null;
        resetDraftConversationState(state);
      }
      handleEvent(event, state, client);
    }, "/tmp/local.sock", false, { spawnSshProcess: () => processes.shift()! });
    try {
      client.ssh("connect", "first");
      await waitFor(() => client.remoteAlias === "first");
      const firstConnection = await client.connect();
      expect(state.conversationDefaults).toBeNull();
      firstConnection.releaseBootstrapEvents?.();
      await waitFor(() => state.conversationDefaults !== null);
      expect(state.conversationDefaults).toEqual(firstDefaults);
      expect(state.model).toBe("deepseek-v4-pro");

      client.ssh("connect", "unreachable");
      failed.emit("close", 255, null);
      await waitFor(() => state.sshConnecting === null);
      expect(state.conversationDefaults).toEqual(firstDefaults);

      client.ssh("connect", "second");
      await waitFor(() => client.remoteAlias === "second");
      expect(state.conversationDefaults).toBeNull();
      (await client.connect()).releaseBootstrapEvents?.();
      await waitFor(() => state.conversationDefaults !== null);
      expect(state.conversationDefaults).toEqual(secondDefaults);
      expect(state.model).toBe("gpt-6.1-sol");
      expect(state.fastMode).toBe(true);

      const action = tryCommand("/default-model deepseek pro max off", state)!;
      expect(action.type).toBe("conversation_defaults_changed");
      if (action.type !== "conversation_defaults_changed") throw new Error("Wrong command action");
      client.setConversationDefaults(action.defaults);
      expect(first.input).not.toContain("set_conversation_defaults");
      expect(second.input).toContain("set_conversation_defaults");
      expect(state.conversationDefaults).toEqual(secondDefaults); // wait for acknowledgement
      second.stdout.write(JSON.stringify({
        type: "conversation_defaults", configured: true, defaults: action.defaults, message: "Default model saved",
      }) + "\n");
      await waitFor(() => state.model === "deepseek-v4-pro");
      expect(state.conversationDefaults?.defaults).toEqual(action.defaults);
      state.model = "temporary-selection";
      resetNewConversationDefaults(state);
      expect(state.model).toBe("deepseek-v4-pro");
      client.resetConversationDefaults();
      expect(second.input).toContain("reset_conversation_defaults");
      expect(first.input).not.toContain("reset_conversation_defaults");
    } finally {
      client.disconnect();
    }
  });

  test("macro paths follow bootstrap, failed switches, remote switches, legacy daemons, and cancel", async () => {
    const environment: MacroEnvironment = {
      repoRoot: "/srv/remote-exocortex",
      storageDir: "/srv/remote-data/storage",
      externalToolsDir: "/srv/remote-exocortex/external-tools",
      externalToolsTrashDir: "/srv/remote-data/trash/external-tools",
      pathStyle: "posix",
      installedToolDirs: ["remote-only-cli"],
    };
    const bootstrap = {
      type: "tools_available",
      providers: [], tools: [], authByProvider: {}, authInfoByProvider: {},
      macroEnvironment: environment,
    };
    const failed = new FakeProcess();
    const processes = [
      respondingProbe(bootstrap), failed,
      respondingProbe({ ...bootstrap, macroEnvironment: { ...environment, repoRoot: "/opt/second-host" } }),
      respondingProbe({ ...bootstrap, macroEnvironment: undefined }),
    ];
    const state = createInitialState();
    const client = new DaemonClient(event => handleEvent(event, state, client), "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    const expand = () => expandMacros("/worktree setup", macroEnvironmentForState(state));
    try {
      expect(expand()).toContain(repoRoot());
      client.ssh("connect", "first");
      await waitFor(() => client.remoteAlias === "first");
      expect(expand()).not.toContain(repoRoot()); // bootstrap not released yet
      (await client.connect()).releaseBootstrapEvents?.();
      await waitFor(() => state.macroEnvironment !== null);
      expect(expand()).toContain(environment.repoRoot);
      expect(getMacroArgs("/tool", macroEnvironmentForState(state))["/tool uninstall"])
        .toEqual([{ name: "remote-only", desc: "remote-only-cli" }]);

      client.ssh("connect", "unreachable");
      failed.emit("close", 255, null);
      await waitFor(() => state.sshConnecting === null);
      expect(expand()).toContain(environment.repoRoot); // failed probe keeps old route

      client.ssh("connect", "second");
      await waitFor(() => client.remoteAlias === "second");
      expect(state.macroEnvironment).toBeNull();
      expect(expand()).not.toContain(environment.repoRoot);
      (await client.connect()).releaseBootstrapEvents?.();
      await waitFor(() => state.macroEnvironment !== null);
      expect(expand()).toContain("/opt/second-host");

      client.ssh("connect", "legacy");
      await waitFor(() => client.remoteAlias === "legacy");
      (await client.connect()).releaseBootstrapEvents?.();
      await waitFor(() => state.sshRemote?.alias === "legacy");
      expect(expand()).toContain("connected daemon host");
      expect(expand()).not.toContain(repoRoot());
      expect(expand()).not.toContain("/opt/second-host");

      client.ssh("cancel");
      expect(state.macroEnvironment).toBeNull();
      expect(expand()).toContain(repoRoot());
    } finally {
      client.disconnect();
    }
  });

  test("offline retries do not grow the transcript, but explicit failures and new outages remain visible", async () => {
    const first = respondingProbe();
    const recovered = respondingProbe();
    const retries = Array.from({ length: 12 }, () => new FakeProcess());
    const manualFailure = new FakeProcess();
    const processes = [first, ...retries, recovered, manualFailure];
    const state = createInitialState();
    const events: any[] = [];
    let losses = 0;
    const client = new DaemonClient(event => {
      events.push(event);
      handleEvent(event, state, client);
    }, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    client.onConnectionLost(() => { losses++; });
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      first.emit("close", 255, null);
      const outageMessages = [...state.messages];
      expect(state.sshRemote).toEqual({ alias: "whale", connected: false });
      expect((state.messages.at(-1) as { text: string }).text).toContain("was lost");
      client.send({ type: "list_conversations" });

      for (const [index, retry] of retries.entries()) {
        const connecting = client.connect();
        // Vary the reason: deduplicating identical text alone is insufficient.
        retry.stderr.write(index % 2 ? "Network is unreachable" : "Could not resolve hostname yeyito.dev");
        retry.emit("close", 255, null);
        await expect(connecting).rejects.toThrow("SSH proxy closed");
        expect(events.at(-1)).toMatchObject({ type: "ssh_status", state: "failed", silent: true });
        expect(state.messages).toEqual(outageMessages);
        expect(state.sshRemote).toEqual({ alias: "whale", connected: false });
        expect(retry.input).not.toContain("list_conversations");
      }
      expect(losses).toBe(1);
      const result = await client.connect();
      result.releaseBootstrapEvents?.();
      expect(result.replayedCommands).toEqual([{ type: "list_conversations" }]);
      expect(state.sshRemote).toEqual({ alias: "whale", connected: true });
      expect(state.messages).toEqual(outageMessages);

      recovered.emit("close", 255, null);
      expect(losses).toBe(2);
      expect(state.messages).toHaveLength(outageMessages.length + 1);
      client.ssh("connect", "other-host");
      manualFailure.stderr.write("Could not resolve hostname other-host");
      manualFailure.emit("close", 255, null);
      await waitFor(() => events.at(-1)?.state === "failed");
      expect(events.at(-1).silent).not.toBe(true);
      expect((state.messages.at(-1) as { text: string }).text).toContain("Could not resolve hostname other-host");
    } finally {
      client.disconnect();
    }
  });

  test.each([false, true])("the adopted SSH pong releases offline sends with the negotiated ID support (%s)", async supported => {
    const first = respondingProbe();
    const retry = new FakeProcess();
    let attempts = 0;
    let released = 0;
    const client = new DaemonClient(event => {
      if (event.type === "pong") {
        released++;
        if (released === 2) client.sendMessage("chat", "held", 1234);
      }
    }, "/tmp/local.sock", false, { spawnSshProcess: () => ++attempts === 1 ? first : retry });
    try {
      client.ssh("connect", "test");
      await waitFor(() => client.remoteAlias === "test");
      (await client.connect()).releaseBootstrapEvents?.();
      expect(released).toBe(1);
      first.emit("close", 255, null);
      const connecting = client.connect();
      await waitFor(() => !!probePing(retry));
      const pong = { type: "pong", reqId: probePing(retry)!.reqId, ...(supported ? { directSendIds: true } : {}) };
      retry.stdout.write(JSON.stringify(pong) + "\n");
      const connected = await connecting;
      expect(retry.input).not.toContain("send_message");
      connected.releaseBootstrapEvents?.();
      connected.releaseBootstrapEvents?.();
      expect(released).toBe(2);
      const requests = retry.input.trim().split("\n").map(line => JSON.parse(line));
      const sends = requests.filter(command => command.type === "send_message");
      expect(sends).toHaveLength(1);
      expect(!!sends[0].directSendId).toBe(supported);
      expect(requests.filter(command => command.type === "ping")).toHaveLength(1);
    } finally {
      client.disconnect();
    }
  });

  test("reconnect waits for the daemon pong before replay and preserves bootstrap events", async () => {
    const first = respondingProbe();
    const retry = new FakeProcess();
    const events: any[] = [];
    let attempts = 0;
    let losses = 0;
    const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, {
      spawnSshProcess: () => ++attempts === 1 ? first : retry,
    });
    client.onConnectionLost(() => { losses++; });
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      first.emit("close", 255, null); // OpenSSH keepalive failure after network loss
      expect(client.connected).toBe(false);
      expect(losses).toBe(1);
      client.send({ type: "list_conversations" });

      let ready = false;
      const connecting = client.connect().then(result => { ready = true; return result; });
      retry.emit("spawn");
      await Bun.sleep(1);
      expect(ready).toBe(false);
      expect(client.connected).toBe(false);
      const sent = retry.input.split("\n").filter(Boolean).map(line => JSON.parse(line));
      // Capabilities precede the ping so they shape the bootstrap it requests.
      expect(sent.map(command => command.type)).toEqual(["client_capabilities", "ping"]);
      expect(sent[0].clientHost).toBeUndefined();
      const ping = sent[1];
      retry.stdout.write('{"type":"pong","reqId":"wrong"}\n');
      await Bun.sleep(1);
      expect(ready).toBe(false);
      expect(retry.input).not.toContain("list_conversations");

      retry.stdout.write(`${JSON.stringify({ type: "pong", reqId: ping.reqId })}\n{"type":"conversations_list","conversations":[]}\n`);
      const result = await connecting;
      expect(client.connected).toBe(true);
      expect(result.replayedCommands).toEqual([{ type: "list_conversations" }]);
      expect(result.bootstrapAlreadyRequested).toBe(true);
      expect(retry.input.match(/list_conversations/g)).toHaveLength(1);
      expect(events.some(event => event.type === "conversations_list")).toBe(false);
      result.releaseBootstrapEvents?.();
      await waitFor(() => events.some(event => event.type === "conversations_list"));
      first.emit("close", 255, null);
      expect(client.connected).toBe(true);
      expect(losses).toBe(1);
    } finally {
      client.disconnect();
    }
  });

  test("first-flight requests ride the probe ahead of its ping and are answered on adoption", async () => {
    const child = new FakeProcess();
    child.stdin.on("data", () => {
      const ping = probePing(child);
      if (!ping || child.stdout.readableLength > 0) return;
      const load = child.input.split("\n").filter(Boolean).map(line => JSON.parse(line)).find(command => command.type === "load_conversation");
      child.stdout.write(`${JSON.stringify({ type: "conversation_loaded", reqId: load.reqId, convId: "c1", entries: [] })}\n`
        + `${JSON.stringify({ type: "pong", reqId: ping.reqId })}\n{"type":"conversations_list","conversations":[]}\n`);
    });
    const events: any[] = [];
    const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, { spawnSshProcess: () => child });
    let loadReqId = "";
    const asked: string[] = [];
    client.setSshProbeRequests(alias => {
      asked.push(alias);
      client.setSshProbeRequests(null);
      const command = client.conversationLoadCommand("c1", 7, { rows: 40, cols: 120 });
      loadReqId = command.reqId!;
      return [command];
    });
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      const sent = child.input.split("\n").filter(Boolean).map(line => JSON.parse(line));
      expect(sent.map(command => command.type)).toEqual(["client_capabilities", "load_conversation", "ping"]);
      expect(sent[1]).toMatchObject({ reqId: loadReqId, convId: "c1", turns: 7, viewport: { rows: 40, cols: 120 } });
      expect(asked).toEqual(["whale"]);
      const result = await client.connect();
      expect(events.some(event => event.type === "conversation_loaded")).toBe(false);
      result.releaseBootstrapEvents?.();
      await waitFor(() => events.some(event => event.type === "conversations_list"));
      // The answer precedes the bootstrap, as it was asked first.
      expect(events.filter(event => event.type === "conversation_loaded" || event.type === "conversations_list").map(event => event.type))
        .toEqual(["conversation_loaded", "conversations_list"]);
      expect(events.find(event => event.type === "conversation_loaded").reqId).toBe(loadReqId);
    } finally {
      client.disconnect();
    }
  });

  test("closing the previous SSH route preserves the next probe's streamed conversation", async () => {
    const first = respondingProbe();
    const other = respondingProbe();
    const back = new FakeProcess();
    const processes = [first, other, back];
    const loaded: Extract<HistoryResponse, { type: "conversation_loaded" }>[] = [];
    const client = new DaemonClient(event => {
      if (event.type === "conversation_loaded") loaded.push(event);
    }, "/tmp/local.sock", false, { spawnSshProcess: () => processes.shift()! });
    const open = (reqId: string, pendingAI: object) => JSON.stringify({
      type: "conversation_loaded", reqId, convId: "chat", entries: [], historyRev: "e.1", copySeq: 1,
      pendingAI: { metadata: null, ...pendingAI },
    }) + "\n";
    try {
      client.ssh("connect", "streaming");
      await waitFor(() => client.remoteAlias === "streaming");
      (await client.connect()).releaseBootstrapEvents?.();
      first.stdout.write(open(client.loadConversation("chat"), { blocks: [{ type: "thinking", text: "Plan" }] }));
      await waitFor(() => loaded.length === 1);
      first.emit("close", 255, null);
      client.ssh("connect", "other");
      await waitFor(() => client.remoteAlias === "other");
      (await client.connect()).releaseBootstrapEvents?.();

      client.setSshProbeRequests(() => [client.conversationLoadCommand("chat")]);
      client.ssh("connect", "streaming");
      const [, load, ping] = back.input.trim().split("\n").map(line => JSON.parse(line));
      expect(load.liveBase).toBeDefined();
      back.stdout.write(open(load.reqId, { blocks: [], blocksBase: { keep: 0, extend: "ning" } })
        + JSON.stringify({ type: "pong", reqId: ping.reqId }) + "\n");
      await waitFor(() => client.remoteAlias === "streaming" && other.killed);
      (await client.connect()).releaseBootstrapEvents?.();
      expect(loaded[1]?.pendingAI?.blocks).toEqual([{ type: "thinking", text: "Planning" }]);
    } finally {
      client.disconnect();
    }
  });

  test("an incremental bootstrap shows its first page, then the whole list rebuilt with the rest", async () => {
    const summary = (id: string) => ({ id, title: id, pinned: false, sortOrder: Number(id.slice(1)), folderId: null });
    const child = respondingProbe();
    const events: any[] = [];
    const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, { spawnSshProcess: () => child });
    client.setSidebarViewHint(alias => ({
      folderView: "tree", currentFolderId: null, expandedFolderIds: [], scrollOffset: 0, rows: 40, conversationIds: [alias ?? "local"],
    }));
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      const caps = JSON.parse(child.input.split("\n")[0]!);
      expect(caps.capabilities).toContain("sidebar-incremental");
      expect(caps.sidebarView.conversationIds).toEqual(["whale"]);
      (await client.connect()).releaseBootstrapEvents?.();
      child.stdout.write(`${JSON.stringify({
        type: "conversations_list", conversations: [summary("c1")], folders: [],
        sidebarPartial: { remaining: 2, folderConversationCounts: {} },
      })}\n${JSON.stringify({ type: "queue_updated", messages: [] })}\n`);
      await waitFor(() => events.some(event => event.type === "queue_updated"));
      const lists = () => events.filter(event => event.type === "conversations_list");
      expect(lists()).toHaveLength(1);
      expect(lists()[0].sidebarPartial.remaining).toBe(2);
      child.stdout.write(`${JSON.stringify({ type: "conversations_list", conversations: [summary("c2"), summary("c3")], sidebarRest: true })}\n`);
      await waitFor(() => lists().length === 2);
      expect(lists()[1].sidebarPartial).toBeUndefined();
      expect(lists()[1].sidebarRest).toBeUndefined();
      expect(lists()[1].conversations.map((conversation: { id: string }) => conversation.id)).toEqual(["c1", "c2", "c3"]);
      expect(lists()[1].folders).toEqual([]);

      // A rest whose first page never came (another connection's) asks for the whole list.
      child.stdout.write(`${JSON.stringify({ type: "conversations_list", conversations: [summary("c4")], sidebarRest: true })}\n`);
      await waitFor(() => child.input.includes('"type":"list_conversations"'));
      expect(lists()).toHaveLength(2);
    } finally {
      client.disconnect();
    }
  });

  test("the SSH sidebar cache keeps the rebuilt whole list, never a first page", async () => {
    const summary = (id: string) => ({ id, title: id, pinned: false, sortOrder: 1, folderId: null });
    const first = respondingProbe();
    const second = respondingProbe();
    let spawned = 0;
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, { spawnSshProcess: () => ++spawned === 1 ? first : second });
    client.setSidebarViewHint(() => ({ folderView: "tree", currentFolderId: null, expandedFolderIds: [], scrollOffset: 0, rows: 40, conversationIds: [] }));
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      first.stdout.write(`${JSON.stringify({ type: "conversations_list", conversations: [summary("c1")], folders: [], sidebarPartial: { remaining: 1, folderConversationCounts: {} } })}\n`);
      first.stdout.write(`${JSON.stringify({ type: "conversations_list", conversations: [summary("c2")], sidebarRest: true })}\n`);
      await Bun.sleep(5);
      first.emit("close", 255, null);
      await client.connect();
      // The reconnect offers a digest of the whole list, so it needs no view.
      const caps = JSON.parse(second.input.split("\n")[0]!);
      expect(caps.sidebarDigest).toBeDefined();
      expect(caps.sidebarView).toBeUndefined();
    } finally {
      client.disconnect();
    }
  });

  test("a proxy lost after pong but before adoption never consumes offline commands", async () => {
    const lost = respondingProbe();
    const next = respondingProbe();
    const processes = [lost, next];
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    try {
      client.ssh("connect", "mock");
      await waitFor(() => client.remoteAlias === "mock");
      // Adoption waits for the previous transport to close or its retry timer to fire.
      lost.emit("close", 255, null);
      client.subscribe("open");
      await expect(client.connect()).rejects.toThrow(/closed/);
      expect(client.connected).toBe(false);
      expect(lost.input).not.toContain('"type":"subscribe"');
      const result = await client.connect();
      result.releaseBootstrapEvents?.();
      expect(result.replayedCommands).toEqual([{ type: "subscribe", convId: "open" }]);
      expect(next.input.match(/"type":"subscribe"/g)).toHaveLength(1);
    } finally {
      client.disconnect();
    }
  });

  test("a write failure in the reconnect pong's turn reaches the reconnect loop", async () => {
    const first = respondingProbe();
    const lost = new FakeProcess();
    const processes = [first, lost];
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    try {
      client.ssh("connect", "mock");
      await waitFor(() => client.remoteAlias === "mock");
      (await client.connect()).releaseBootstrapEvents?.();
      first.emit("close", 255, null);
      const connecting = client.connect();
      const ping = probePing(lost)!;
      lost.stdout.write(JSON.stringify({ type: "pong", reqId: ping.reqId }) + "\n");
      lost.stdin.emit("error", new Error("broken pipe"));
      await expect(connecting).rejects.toThrow(/broken pipe/);
      expect(client.connected).toBe(false);
      expect(lost.killed).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  test.each(["capabilities", "throw", "replay", "after-write"])("an SSH drop during %s leaves reconnect pending and preserves unsent commands", async when => {
    const lost = respondingProbe();
    const next = respondingProbe();
    const processes = [lost, next];
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    try {
      client.ssh("connect", "mock");
      await waitFor(() => client.remoteAlias === "mock");
      client.subscribe("first");
      client.subscribe("second");
      const preview = client.getImage({ imageId: "a".repeat(64), format: "png", width: 10, height: 10 }).catch(error => error);
      if (when === "throw") lost.stdin.write = () => { throw new Error("broken pipe"); };
      lost.stdin.on("data", data => {
        const command = JSON.parse(data.toString());
        if (when === "capabilities" && command.clientHost) lost.stdin.emit("error", new Error("broken pipe"));
        if (when === "replay" && command.convId === "first") lost.emit("close", 255, null);
        if (when === "after-write" && command.convId === "second") queueMicrotask(() => lost.emit("close", 255, null));
      });

      await expect(client.connect()).rejects.toThrow();
      expect(client.connected).toBe(false);
      expect(await preview).toBeInstanceOf(Error);
      const result = await client.connect();
      result.releaseBootstrapEvents?.();
      const unsent = when === "capabilities" || when === "throw" ? ["first", "second"] : when === "replay" ? ["second"] : [];
      expect(result.replayedCommands).toEqual(unsent.map(convId => ({ type: "subscribe", convId })));
      expect(next.input).not.toContain('"type":"get_image"');
    } finally {
      client.disconnect();
    }
  });

  test("a live SSH connection releases replayed payloads after acknowledgement", async () => {
    const remote = respondingProbe();
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, { spawnSshProcess: () => remote });
    try {
      client.ssh("connect", "mock");
      await waitFor(() => client.remoteAlias === "mock");
      remote.stdin.on("data", data => {
        const command = JSON.parse(data.toString());
        if (command.type === "send_message") remote.stdout.write(JSON.stringify({ type: "ack", reqId: command.reqId }) + "\n");
      });
      const bootstrap = new WeakRef((client as unknown as { pendingSshConnection: { bufferedStdout: Buffer } }).pendingSshConnection.bufferedStdout);
      client.sendMessage("c", "queued payload", 1);
      const replay = await client.connect().then(result => {
        result.releaseBootstrapEvents?.();
        return new WeakRef(result.replayedCommands[0]!);
      });
      await waitFor(() => !client.hasUnresolvedSend("c", 1));
      for (let i = 0; i < 5; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
        Bun.gc(true);
        if (!replay.deref() && !bootstrap.deref()) break;
      }
      expect(client.connected).toBe(true);
      expect(replay.deref()).toBeUndefined();
      expect(bootstrap.deref()).toBeUndefined();
    } finally {
      client.disconnect();
    }
  });

  test("a superseded probe cannot steal the next reconnect to the same SSH alias", async () => {
    const first = respondingProbe();
    const old = new FakeProcess();
    const next = respondingProbe();
    const processes = [first, old, next];
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
    });
    try {
      client.ssh("connect", "mock");
      await waitFor(() => client.remoteAlias === "mock");
      (await client.connect()).releaseBootstrapEvents?.();
      first.emit("close", 255, null);
      const previous = client.connect();
      old.stdout.write(JSON.stringify({ type: "pong", reqId: probePing(old)!.reqId }) + "\n");
      // The probe has answered but adoption still waits on its continuation.
      await Promise.resolve();
      client.disconnect();
      client.subscribe("next");
      const [stale, fresh] = await Promise.allSettled([previous, client.connect()]);
      expect(stale.status).toBe("rejected");
      expect(fresh.status).toBe("fulfilled");
      if (fresh.status === "fulfilled") fresh.value.releaseBootstrapEvents?.();
      expect(old.killed).toBe(true);
      expect(old.input).not.toContain('"type":"subscribe"');
      expect(next.input.match(/"type":"subscribe"/g)).toHaveLength(1);
    } finally {
      client.disconnect();
    }
  });

  test("a blackholed reconnect times out without consuming queued commands and can retry", async () => {
    const first = respondingProbe();
    const stalled = new FakeProcess();
    const recovered = respondingProbe();
    const processes = [first, stalled, recovered];
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!,
      sshProbeTimeoutMs: 20,
    });
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      first.emit("close", 255, null);
      client.send({ type: "list_conversations" });
      const connecting = client.connect();
      stalled.emit("spawn");
      await expect(connecting).rejects.toThrow("timed out");
      expect(stalled.killed).toBe(true);
      expect(client.connected).toBe(false);
      expect(stalled.input).not.toContain("list_conversations");
      const result = await client.connect();
      result.releaseBootstrapEvents?.();
      expect(result.replayedCommands).toEqual([{ type: "list_conversations" }]);
      expect(client.connected).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  for (const action of ["disconnect", "cancel-route"] as const) {
    test(`${action} cancels an in-flight reconnect without reviving its route`, async () => {
      const first = respondingProbe();
      const stalled = new FakeProcess();
      let attempts = 0;
      const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
        spawnSshProcess: () => ++attempts === 1 ? first : stalled,
      });
      try {
        client.ssh("connect", "whale");
        await waitFor(() => client.remoteAlias === "whale");
        (await client.connect()).releaseBootstrapEvents?.();
        first.emit("close", 255, null);
        const connecting = client.connect();
        if (action === "disconnect") client.disconnect();
        else client.ssh("cancel");
        await expect(connecting).rejects.toThrow("cancelled");
        expect(stalled.killed).toBe(true);
        expect(client.connected).toBe(false);
        // Only the probe's own preamble was sent; the route was never adopted.
        expect(stalled.input).not.toContain("clientHost");
        if (action === "cancel-route") expect(client.remoteAlias).toBeNull();
      } finally {
        client.disconnect();
      }
    });
  }

  test("stalled sidebar peeks release their history slots for the next real open", async () => {
    const child = respondingProbe({ type: "history_revisions", revs: {} });
    const client = new DaemonClient(() => {}, undefined, false, { spawnSshProcess: () => child });
    client.setViewCacheContext(() => ({
      openConvId: null,
      request: () => ({ turns: 5, backfillTurns: 10 }),
      summary: () => ({ streaming: false }),
    }));
    try {
      const alias = "slow-" + crypto.randomUUID();
      client.ssh("connect", alias);
      await waitFor(() => client.remoteAlias === alias);
      (await client.connect()).releaseBootstrapEvents?.();
      const reqId = client.loadConversation("kept");
      child.stdout.write(JSON.stringify({ type: "conversation_loaded", reqId, convId: "kept", entries: [
        { type: "user", text: "x".repeat(500), metadata: null },
      ] }) + "\n");
      await waitFor(() => client.viewCache.store.has("kept"));

      // Each unanswered peek reserves the load and its optional backfill.
      jest.useFakeTimers();
      for (let i = 0; i < 32; i++) {
        client.viewCache.selected("slow" + i);
        jest.advanceTimersByTime(31_000);
      }
      jest.useRealTimers();
      client.loadConversation("kept");
      const writes = child.input.trim().split("\n").map(line => JSON.parse(line));
      expect(writes.filter(command => command.peek)).toHaveLength(32);
      expect(writes.at(-1).cachedEntryHashes).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      client.disconnect();
    }
  });

  test("reconstructs incremental history before delivery and isolates caches by route", async () => {
    const spawned: FakeProcess[] = [];
    const received: Extract<HistoryResponse, { type: "conversation_loaded" }>[] = [];
    const requests: Array<any> = [];
    const wireResponses: HistoryResponse[] = [];
    const client = new DaemonClient(event => {
      if (event.type === "conversation_loaded") received.push(event);
    }, "/tmp/local.sock", false, {
      spawnSshProcess: () => {
        const child = respondingProbe();
        spawned.push(child);
        child.stdin.on("data", chunk => {
          for (const line of chunk.toString().trim().split("\n")) {
            const cmd = JSON.parse(line);
            if (cmd.type !== "load_conversation") continue;
            requests.push(cmd);
            const full: HistoryResponse = { type: "conversation_loaded", reqId: cmd.reqId, convId: cmd.convId,
              provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
              entries: [{ type: "user", text: "long transcript ".repeat(1000), metadata: null }],
              contextTokens: requests.length, toolOutputsIncluded: false };
            const wire = encodeHistoryDelta(full, cmd.cachedEntryHashes);
            wireResponses.push(wire);
            child.stdout.write(`${JSON.stringify(wire)}\n`);
          }
        });
        return child;
      },
    });
    try {
      client.ssh("connect", "first");
      await waitFor(() => client.remoteAlias === "first");
      (await client.connect()).releaseBootstrapEvents?.();
      client.loadConversation("same-id");
      await waitFor(() => received.length === 1);
      client.loadConversation("same-id");
      await waitFor(() => received.length === 2);
      expect(requests[0].cachedEntryHashes).toBeUndefined();
      expect(requests[1].cachedEntryHashes).toHaveLength(1);
      expect(wireResponses[1].entries).toEqual([]);
      expect(received[1].entries).toEqual(received[0].entries);
      expect(received[1].contextTokens).toBe(2);
      expect(received[1].entryOrder).toBeUndefined();

      client.ssh("connect", "second");
      await waitFor(() => client.remoteAlias === "second");
      (await client.connect()).releaseBootstrapEvents?.();
      client.loadConversation("same-id");
      await waitFor(() => received.length === 3);
      expect(requests[2].cachedEntryHashes).toBeUndefined();
      expect(wireResponses[2].entries).toHaveLength(1);
    } finally {
      client.disconnect();
    }
  });

  describe("pages the TUI cannot rebuild are asked for again quietly, once", () => {
    const user = (text: string) => ({ type: "user" as const, text: text.repeat(300), metadata: null });
    const opening = (cmd: any, extra: Record<string, unknown> = {}) => ({ type: "conversation_loaded", reqId: cmd.reqId, convId: cmd.convId,
      provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false, entries: [user("b")], historyStartIndex: 1, historyStartUserIndex: 1,
      historyTotalEntries: 2, hasOlderHistory: true, initialBackfillReqId: cmd.initialBackfill?.reqId, historyRev: "e.1", copySeq: 1,
      contextTokens: 1, toolOutputsIncluded: false, ...extra });
    const older = (reqId: string, extra: Record<string, unknown> = {}) => ({ type: "conversation_history_loaded", reqId, convId: "c",
      requestSource: "initial-backfill", entries: [user("a")], historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 1,
      historyTotalEntries: 2, hasOlderHistory: false, historyRev: "e.1", ...extra });

    /** A TUI over a fake /ssh link holding a watched copy of c (copy 1); `reopen` answers its next requests. */
    async function reopened(reopen: (cmd: any, write: (event: object) => void, index: number) => void) {
      const events: any[] = [];
      const requests: any[] = [];
      const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, {
        spawnSshProcess: () => {
          const child = respondingProbe();
          const write = (event: object) => child.stdout.write(`${JSON.stringify(event)}\n`);
          child.stdin.on("data", chunk => {
            for (const line of chunk.toString().trim().split("\n")) {
              const cmd = JSON.parse(line);
              if (cmd.type !== "load_conversation" && cmd.type !== "load_conversation_history") continue;
              requests.push(cmd);
              if (requests.length === 1) {
                write(opening(cmd));
                write(older(cmd.initialBackfill.reqId));
              } else {
                reopen(cmd, write, requests.length - 2);
              }
            }
          });
          return child;
        },
      });
      client.ssh("connect", `retry-${Math.random().toString(36).slice(2)}`);
      await waitFor(() => client.remoteAlias !== null);
      (await client.connect()).releaseBootstrapEvents?.();
      client.loadConversation("c", 5, { rows: 40, cols: 100, folded: true }, 10);
      await waitFor(() => events.some(event => event.type === "conversation_history_loaded"));
      events.length = 0;
      client.loadConversation("c", 5, { rows: 40, cols: 100, folded: true }, 10);
      return { client, events, requests };
    }
    const shown = (events: any[]) => events.filter(event => event.type === "error" ? !event.quiet : event.type.startsWith("conversation_"))
      .map(event => event.type === "error" ? event.message : `${event.type}:${event.entries.map((entry: any) => entry.text[0]).join("")}`);

    test("a backfill that cannot be rebuilt is asked for from its cursor, plainly", async () => {
      const { client, events, requests } = await reopened((cmd, write, index) => {
        if (index === 0) {
          expect(cmd.baseCopy).toBe(1);
          write({ ...opening(cmd, { copySeq: 2 }), entries: [], entryOrder: [-1], baseCopy: 1 });
          // Built against a copy the TUI does not hold.
          write({ ...older(cmd.initialBackfill.reqId), entries: [], entryOrder: [-3], baseCopy: 1 });
        } else {
          write(older(cmd.reqId));
        }
      });
      try {
        await waitFor(() => events.filter(event => event.type !== "history_revisions").length >= 2);
        expect(shown(events)).toEqual(["conversation_loaded:b", "conversation_history_loaded:a"]);
        expect(requests[2]).toMatchObject({ type: "load_conversation_history", reqId: requests[1].initialBackfill.reqId, convId: "c",
          beforeEntryIndex: 1, turns: 10, requestSource: "initial-backfill", folded: true });
        expect(requests[2]).not.toHaveProperty("cachedEntryHashes");
      } finally {
        client.disconnect();
      }
    });

    test("an opening page that cannot be rebuilt is asked for again whole; its stale backfill is dropped", async () => {
      const { client, events, requests } = await reopened((cmd, write, index) => {
        if (index === 0) {
          write({ ...opening(cmd, { copySeq: 2 }), entries: [], entryOrder: [-4], baseCopy: 1 });
          write({ ...older(cmd.initialBackfill.reqId), entries: [], entryOrder: [-1], baseCopy: 1 });
        } else {
          write(opening(cmd, { copySeq: 3 }));
          write(older(cmd.initialBackfill.reqId));
        }
      });
      try {
        await waitFor(() => events.some(event => event.type === "conversation_history_loaded"));
        await Bun.sleep(20);
        expect(shown(events)).toEqual(["conversation_loaded:b", "conversation_history_loaded:a"]);
        expect(requests).toHaveLength(3);
        expect(requests[2]).toMatchObject({ type: "load_conversation", reqId: requests[1].reqId });
        expect(requests[2]).not.toHaveProperty("baseCopy");
        expect(requests[2]).not.toHaveProperty("cachedEntryHashes");
      } finally {
        client.disconnect();
      }
    });

    test("a retry that cannot be rebuilt either settles quietly, with no third request", async () => {
      const { client, events, requests } = await reopened((cmd, write, index) => {
        if (index === 0) {
          write({ ...opening(cmd, { copySeq: 2 }), entries: [], entryOrder: [-1], baseCopy: 1 });
          write({ ...older(cmd.initialBackfill.reqId), entries: [], entryOrder: [-3], baseCopy: 1 });
        } else {
          write({ ...older(cmd.reqId), entries: [], entryOrder: [-1] });
        }
      });
      try {
        await waitFor(() => events.some(event => event.type === "error"));
        await Bun.sleep(20);
        expect(shown(events)).toEqual(["conversation_loaded:b"]);
        expect(events.find(event => event.type === "error")).toMatchObject({ reqId: requests[1].initialBackfill.reqId, quiet: true });
        expect(requests).toHaveLength(3);
      } finally {
        client.disconnect();
      }
    });
  });

  test("over /ssh the TUI tells the remote which scratchpads it holds, and keeps what the remote sends", async () => {
    let remote: FakeProcess | null = null;
    const state = createInitialState();
    state.scratchpads.put("held0000000a", "- [ ] already here");
    const client = new DaemonClient(event => handleEvent(event, state, client), "/tmp/local.sock", false, {
      spawnSshProcess: () => {
        const child = respondingProbe({ type: "scratchpads", scratchpads: [{ hash: "remote000001", content: "- [ ] on the remote\n" }] });
        remote = child;
        return child;
      },
    });
    client.setScratchpadHashes(() => state.scratchpads.hashes());
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      const capabilities = remote!.input.split("\n").filter(Boolean).map(line => JSON.parse(line))
        .find(command => command.type === "client_capabilities");
      expect(capabilities.capabilities).toContain("scratchpad");
      expect(capabilities.scratchpadHashes).toEqual(["held0000000a"]);
      await waitFor(() => state.scratchpads.has("remote000001"));
      expect(state.scratchpads.get("remote000001")).toBe("- [ ] on the remote\n");
    } finally {
      client.disconnect();
    }
  });

  test("selects a remote transport for only one TUI while another stays local", async () => {
    const spawned: FakeProcess[] = [];
    const events: unknown[] = [];
    let routeSwitchEventsSuppressed = false;
    const client = new DaemonClient(event => {
      if (event.type === "ssh_status" && event.state === "connected" && event.switched) {
        routeSwitchEventsSuppressed = true;
      }
      if (routeSwitchEventsSuppressed && event.type !== "ssh_status") return;
      events.push(event);
    }, "/tmp/local.sock", false, {
      localHostname: "localbox",
      spawnSshProcess: () => {
        const child = respondingProbe({
          type: "tools_available",
          providers: [],
          tools: [{ name: "bash", label: "$", color: "#d19a66" }],
          authByProvider: { openai: false, deepseek: false, opencode: false, openrouter: false },
          authInfoByProvider: {},
          externalToolStyles: [{ cmd: "gmail", label: "Gmail", color: "#ea4335" }],
        });
        spawned.push(child);
        return child;
      },
    });
    const internal = client as any;
    let connectionLosses = 0;
    let localClosed = false;
    const localTransport = {
      write() {},
      end() {
        if (localClosed) return;
        localClosed = true;
        queueMicrotask(() => internal.handleSocketClose(localTransport, true));
      },
      destroy() {},
    };
    internal.socket = localTransport;
    internal._connected = true;
    client.onConnectionLost(() => { connectionLosses += 1; });

    const localEvents: unknown[] = [];
    const localClient = new DaemonClient(event => localEvents.push(event), "/tmp/local.sock", false, {
      localHostname: "localbox",
    });

    client.ssh("connect", "whale");
    await waitFor(() => client.remoteAlias === "whale");
    await waitFor(() => connectionLosses === 1);

    expect(spawned).toHaveLength(1);
    expect(events).toEqual([
      expect.objectContaining({ type: "ssh_status", mode: "local", state: "switching" }),
      expect.objectContaining({ type: "ssh_status", mode: "remote", state: "connected", alias: "whale", switched: true }),
    ]);
    expect(localClient.remoteAlias).toBeNull();
    localClient.ssh("status");
    expect(localEvents).toEqual([
      expect.objectContaining({ type: "ssh_status", mode: "local", state: "connected" }),
    ]);

    const connected = await client.connect();
    expect(connected.replayedCommands).toEqual([]);
    expect(connected.bootstrapAlreadyRequested).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].input).toContain('"type":"client_capabilities"');
    const pathReqId = client.requestPathDirectory("~/Workspace/", "exo");
    expect(pathReqId?.startsWith("path_")).toBe(true);
    expect(spawned[0].input).toContain(JSON.stringify({
      type: "list_path_directory",
      reqId: pathReqId,
      directory: "~/Workspace/",
      prefix: "exo",
    }));
    const fileReqId = client.requestFileLink("remote-conversation", "reports/README.md");
    expect(fileReqId?.startsWith("file_link_")).toBe(true);
    expect(spawned[0].input).toContain(JSON.stringify({
      type: "resolve_file_link", reqId: fileReqId, convId: "remote-conversation", target: "reports/README.md",
    }));
    expect(events.find(event => (
      event as { type?: string; silent?: boolean }
    ).type === "ssh_status" && (
      event as { type?: string; silent?: boolean }
    ).silent === true)).toMatchObject({
      type: "ssh_status",
      mode: "remote",
      alias: "whale",
      silent: true,
    });
    expect(events.some(event => (event as { type?: string }).type === "tools_available")).toBe(false);

    // main.ts first resets endpoint-scoped state and lifts this guard, then
    // explicitly releases the adopted ping bootstrap. Tool colors must survive
    // that first /ssh switch without paying for another ping or SSH handshake.
    routeSwitchEventsSuppressed = false;
    connected.releaseBootstrapEvents?.();
    await waitFor(() => events.some(event => (event as { type?: string }).type === "tools_available"));
    expect(events.find(event => (event as { type?: string }).type === "tools_available")).toMatchObject({
      tools: [{ name: "bash", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "gmail", color: "#ea4335" }],
    });

    spawned[0].stdout.write('{"type":"pong"}\n');
    await waitFor(() => events.some(event => (event as { type?: string }).type === "pong"));

    client.ssh("cancel");
    expect(client.remoteAlias).toBeNull();
    expect(events.at(-1)).toMatchObject({
      type: "ssh_status",
      mode: "local",
      state: "connected",
      switched: true,
    });
    await waitFor(() => spawned[0].killed);
  });

  test("old SSH frames arriving during a switch are discarded before delivery", async () => {
    const first = respondingProbe();
    // Delay close until the last old frame has drained.
    first.kill = () => true;
    const second = respondingProbe();
    const processes = [first, second];
    const deleted: string[] = [];
    const client = new DaemonClient(event => {
      if (event.type === "conversation_deleted") deleted.push(event.convId);
    }, "/tmp/local.sock", false, { spawnSshProcess: () => processes.shift()! });
    try {
      client.ssh("connect", "old");
      await waitFor(() => client.remoteAlias === "old");
      (await client.connect()).releaseBootstrapEvents?.();
      client.ssh("connect", "new");
      await waitFor(() => client.remoteAlias === "new");
      first.stdout.write('{"type":"conversation_deleted","convId":"chat"}\n');
      first.emit("close", 0, null);
      (await client.connect()).releaseBootstrapEvents?.();
      expect(deleted).toEqual([]);
    } finally {
      client.disconnect();
    }
  });

  test("a subscription issued on switched status waits for the new route", async () => {
    const first = respondingProbe();
    const second = respondingProbe();
    const processes = [first, second];
    const client = new DaemonClient(event => {
      if (event.type === "ssh_status" && event.switched && event.alias === "new") client.subscribe("chat");
    }, "/tmp/local.sock", false, { spawnSshProcess: () => processes.shift()! });
    try {
      client.ssh("connect", "old");
      await waitFor(() => client.remoteAlias === "old");
      (await client.connect()).releaseBootstrapEvents?.();
      client.ssh("connect", "new");
      await waitFor(() => client.remoteAlias === "new");
      (await client.connect()).releaseBootstrapEvents?.();
      expect(first.input.includes('"type":"subscribe"')).toBe(false);
      expect(second.input.match(/"type":"subscribe"/g)).toHaveLength(1);
    } finally {
      client.disconnect();
    }
  });

  test("never replays commands queued for the previous endpoint after /ssh switches routes", async () => {
    const spawned: FakeProcess[] = [];
    let client!: DaemonClient;
    client = new DaemonClient(event => {
      // main.ts resets old-endpoint UI here; work issued from now on targets the new route.
      if (event.type === "ssh_status" && event.state === "connected" && event.switched) client.listConversations();
    }, "/tmp/local.sock", false, {
      localHostname: "localbox",
      spawnSshProcess: () => {
        const child = respondingProbe();
        spawned.push(child);
        return child;
      },
    });
    const internal = client as any;
    // A connected-but-unanswered BTW start and enqueue on the local daemon ...
    const localWrites: string[] = [];
    internal.socket = { write: (line: string) => { localWrites.push(line); }, end() {}, destroy() {} };
    internal._connected = true;
    client.startBtw("local-conv", "btw-1", "question", 100);
    client.queueMessage("local-conv", "queued", "message-end", undefined, { queueId: "queue-1" });
    client.unwindConversation("local-conv", 0);
    // ... then the local daemon drops and more work queues offline.
    internal.socket = null;
    internal._connected = false;
    client.sendMessage("local-conv", "typed offline", 200);
    client.unqueueMessage("queue-0");
    expect(localWrites).toHaveLength(3);

    client.ssh("connect", "whale");
    await waitFor(() => client.remoteAlias === "whale");
    const connected = await client.connect();

    expect(connected.replayedCommands).toEqual([{ type: "list_conversations" }]);
    expect(spawned).toHaveLength(1);
    for (const type of ["btw_query", "queue_message", "unwind_conversation", "send_message", "unqueue_message"]) {
      expect(spawned[0].input).not.toContain(`"type":"${type}"`);
    }
    expect(internal.unresolvedQueueCommands.size).toBe(0);
    expect(internal.unresolvedUnwindCommands.size).toBe(0);
    expect(internal.btwMutationReplay.size).toBe(0);
    client.disconnect();
  });

  test("after a sleep, a link that gives no sign of life is dropped with its shared connection; one that answers stays", async () => {
    const processes = [respondingProbe(), respondingProbe()];
    const [first] = processes;
    const dropped: string[] = [];
    let lost = 0;
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false, {
      spawnSshProcess: () => processes.shift()!, dropSshMaster: alias => dropped.push(alias),
    });
    client.onConnectionLost(() => { lost++; });
    try {
      client.checkLink(1);
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      client.checkLink(20);
      expect(first!.input).toContain('"updateStatusOnly":true');
      first!.stdout.write(`${JSON.stringify({ type: "pong", reqId: "any" })}\n`);
      await Bun.sleep(40);
      expect([lost, dropped]).toEqual([0, []]);
      // A daemon frozen past the first wait is asked again, and its late answer keeps the link.
      const asked = () => first!.input.split('"updateStatusOnly":true').length - 1;
      const before = asked();
      client.checkLink(40);
      await waitFor(() => asked() === before + 2);
      first!.stdout.write(`${JSON.stringify({ type: "pong", reqId: "late" })}\n`);
      await Bun.sleep(120);
      expect([lost, dropped]).toEqual([0, []]);
      client.checkLink(20);
      await waitFor(() => lost === 1);
      expect(dropped).toEqual(["whale"]);
      expect(first!.killed).toBe(true);
      await client.connect();
      expect(client.connected).toBe(true);
    } finally {
      client.disconnect();
    }
  });

  test("keeps the current route when an SSH probe fails", async () => {
    const probe = new FakeProcess();
    const events: unknown[] = [];
    const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, {
      spawnSshProcess: () => probe,
    });
    const internal = client as any;
    let localClosed = false;
    internal.socket = {
      write() {},
      end() { localClosed = true; },
      destroy() { localClosed = true; },
    };
    internal._connected = true;

    client.ssh("connect", "missing");
    probe.stderr.write("Permission denied");
    probe.emit("close", 255, null);
    await waitFor(() => events.some(event => (
      event as { type?: string; state?: string }
    ).type === "ssh_status" && (
      event as { type?: string; state?: string }
    ).state === "failed"));

    expect(client.remoteAlias).toBeNull();
    expect(localClosed).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "ssh_status", mode: "local", state: "failed" });
    expect((events.at(-1) as { message: string }).message).toContain("Permission denied");
  });

  test.skipIf(process.platform === "win32")("runs client_bash requests from the SSH daemon here and answers on the same transport", async () => {
    const spawned: FakeProcess[] = [];
    const events: Array<{ type: string }> = [];
    const client = new DaemonClient(event => events.push(event), "/tmp/local.sock", false, {
      localHostname: "laptop",
      spawnSshProcess: () => {
        const child = respondingProbe();
        spawned.push(child);
        return child;
      },
    });
    const results = (child: FakeProcess) => child.input.split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter(command => command.type === "client_exec_result");
    try {
      client.ssh("connect", "whale");
      await waitFor(() => client.remoteAlias === "whale");
      (await client.connect()).releaseBootstrapEvents?.();
      const [ssh] = spawned;
      const capabilities = ssh.input.split("\n").filter(Boolean).map(line => JSON.parse(line))
        .findLast(command => command.type === "client_capabilities");
      expect(capabilities.clientHost).toMatchObject({ hostname: "laptop", platform: process.platform });
      expect(capabilities.capabilities).toContain("client-exec-alive");

      ssh.stdout.write(JSON.stringify({ type: "client_exec_request", execId: "e1", command: "echo from-laptop; exit 2", timeoutMs: 5_000 }) + "\n");
      await waitFor(() => results(ssh).length === 1);
      expect(results(ssh)[0]).toEqual({
        type: "client_exec_result", execId: "e1", output: "from-laptop\n", byteTruncated: false, exitCode: 2, signal: null, timedOut: false,
      });

      ssh.stdout.write(JSON.stringify({ type: "client_exec_request", execId: "e2", command: "sleep 30", timeoutMs: 60_000 }) + "\n");
      await waitFor(() => (client as any).clientExecutor.size === 1);
      // Acknowledged at once, so the daemon can tell a frozen TUI from a slow command.
      const alive = ssh.input.split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(command => command.type === "client_exec_alive");
      expect(alive).toContainEqual({ type: "client_exec_alive", execIds: ["e2"] });
      ssh.stdout.write(JSON.stringify({ type: "client_exec_cancel", execId: "e2" }) + "\n");
      await waitFor(() => results(ssh).length === 2);
      expect(results(ssh)[1]).toMatchObject({ execId: "e2", signal: "SIGTERM" });
      expect(events.some(event => event.type.startsWith("client_exec"))).toBe(false);
    } finally {
      client.disconnect();
    }
  });

  test("ignores client_bash requests from a local daemon", () => {
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false);
    const writes: string[] = [];
    (client as any).socket = { write: (data: string) => writes.push(data), end() {}, destroy() {} };
    (client as any)._connected = true;
    (client as any).onData(JSON.stringify({ type: "client_exec_request", execId: "e1", command: "touch /tmp/never", timeoutMs: 1_000 }) + "\n");
    expect((client as any).clientExecutor.size).toBe(0);
    expect(writes).toEqual([]);
  });

  test("does not queue ephemeral path reads while disconnected", () => {
    const client = new DaemonClient(() => {}, "/tmp/local.sock", false);
    expect(client.requestPathDirectory("~/", "W")).toBeNull();
    expect(client.requestFileLink("conversation", "report.md")).toBeNull();
    (client as any).sshAlias = "whale";
    expect(client.requestFileLink("conversation", "report.md")).toBeNull();
    expect((client as any).pendingCommands).toEqual([]);
  });
});
