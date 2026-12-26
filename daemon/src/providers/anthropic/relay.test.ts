import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DAEMON_RESTART_TOOL_INTERRUPTED_MESSAGE } from "../../abort";
import { ClaudeRelay, reconnectRelays, relaysDir, setRelayHelloTimeoutsForTest } from "./relay-client";
import { RELAY_PROTOCOL_VERSION, relayLine } from "./relay-protocol";
import { createServer, type Socket } from "node:net";
import { existsSync, mkdirSync } from "node:fs";
import type { RelayMeta } from "./relay-protocol";

/** Stands in for Claude Code: prints the lines it is told to, echoes everything else it is sent. */
const FAKE_CLAUDE = `
import { createInterface } from "node:readline";
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "script") { for (const entry of message.lines) out(entry); return; }
  if (message.type === "exit") process.exit(message.code);
  out({ type: "echo", received: message });
});
process.stdin.on("end", () => process.exit(0));
`;

const dir = mkdtempSync(join(tmpdir(), "exocortex-relay-test-"));
const fakeClaude = join(dir, "fake-claude.mjs");
writeFileSync(fakeClaude, FAKE_CLAUDE);

const meta: RelayMeta = { convId: "relay-test", key: "key", cwd: dir, hostTools: [], resume: { sessionId: "s0", resumeAt: "r0" } };
const live: ClaudeRelay[] = [];

type Message = Record<string, unknown>;

/** Reads a relay's Claude Code output as messages. */
function reader(relay: ClaudeRelay) {
  const received: Message[] = [];
  let notify: (() => void) | null = null;
  createInterface({ input: relay.stdout }).on("line", (line) => {
    received.push(JSON.parse(line) as Message);
    notify?.();
  });
  return {
    received,
    async until(predicate: (message: Message) => boolean): Promise<Message> {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const found = received.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`timed out; received ${JSON.stringify(received)}`);
        await new Promise<void>((resolve) => {
          notify = resolve;
          setTimeout(resolve, 50);
        });
      }
    },
  };
}

function launch(): ClaudeRelay {
  const relay = new ClaudeRelay().launch({ command: process.execPath, args: [fakeClaude], cwd: dir, env: { ...process.env }, signal: new AbortController().signal }, meta);
  live.push(relay);
  return relay;
}

function write(relay: ClaudeRelay, message: Message): void {
  relay.stdin.write(`${JSON.stringify(message)}\n`);
}

async function reattach(): Promise<{ relay: ClaudeRelay; output: ReturnType<typeof reader> }> {
  const [relay] = await reconnectRelays();
  expect(relay).toBeDefined();
  live.push(relay);
  return { relay, output: reader(relay) };
}

const assistant = (uuid: string) => ({ type: "assistant", uuid, session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "text", text: uuid }] } });
const toolResult = (uuid: string) => ({ type: "user", uuid, session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } });
const delta = (uuid: string) => ({ type: "stream_event", uuid, session_id: "s1", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "x" } } });
const messageStart = (uuid: string) => ({ type: "stream_event", uuid, session_id: "s1", parent_tool_use_id: null, event: { type: "message_start", message: { usage: { input_tokens: 5 } } } });
const result = (uuid: string, promptUuid: string) => ({ type: "result", subtype: "success", uuid, session_id: "s1", user_message_uuids: [promptUuid] });
const running = { type: "system", subtype: "session_state_changed", state: "running", uuid: "state-running", session_id: "s1" };
const idle = { type: "system", subtype: "session_state_changed", state: "idle", uuid: "state-idle", session_id: "s1" };

afterEach(async () => {
  await Promise.all(live.splice(0).map(relay => relay.terminate()));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Claude Code relay", () => {
  test("passes traffic through, and keeps the process running when the daemon lets go", async () => {
    const first = launch();
    const output = reader(first);
    write(first, { type: "hello-claude" });
    expect(await output.until(message => message.type === "echo")).toMatchObject({ received: { type: "hello-claude" } });
    first.detach();
    expect(first.exitCode).toBe(0);

    const { relay, output: replayed } = await reattach();
    expect(relay.hello).toMatchObject({ meta, resume: meta.resume, delivered: [], pending: false });
    // The echo was never committed, so it is replayed.
    expect(await replayed.until(message => message.type === "echo")).toMatchObject({ exocortex_replayed: true });
    write(relay, { type: "still-there" });
    expect(await replayed.until(message => (message.received as Message | undefined)?.type === "still-there")).toBeDefined();
  });

  test("replays only what the daemon did not commit, without finished deltas", async () => {
    const first = launch();
    const output = reader(first);
    write(first, { type: "script", lines: [running, messageStart("m1"), delta("d1"), assistant("a1"), toolResult("u1"), messageStart("m2"), delta("d2"), assistant("a2"), delta("d3")] });
    await output.until(message => message.uuid === "d3");
    first.commit("u1", { sessionId: "s1", resumeAt: "u1" });
    first.delivered(["k1"]);
    first.detach();

    const { relay, output: replayed } = await reattach();
    expect(relay.hello).toMatchObject({ resume: { sessionId: "s1", resumeAt: "u1" }, delivered: ["k1"], pending: true });
    await replayed.until(message => message.uuid === "d3");
    expect(replayed.received.map(message => message.uuid)).toEqual(["m2", "a2", "d3"]);
    expect(replayed.received.every(message => message.exocortex_replayed === true)).toBe(true);

    // A commit with a new resume point forgets what was delivered before it.
    write(relay, { type: "script", lines: [toolResult("u2"), result("res1", "p1"), idle] });
    await replayed.until(message => message.uuid === "state-idle");
    relay.commit("res1", { sessionId: "s1", resumeAt: "u2" });
    relay.detach();
    const again = await reattach();
    expect(again.relay.hello).toMatchObject({ resume: { sessionId: "s1", resumeAt: "u2" }, delivered: [], pending: false });
  });

  test("a turn is pending from its prompt to its result, not while only background agents run", async () => {
    const first = launch();
    const output = reader(first);
    write(first, { type: "user", uuid: "p1", message: { role: "user", content: "go" }, parent_tool_use_id: null });
    await output.until(message => message.type === "echo");
    first.detach();

    const second = await reattach();
    expect(second.relay.hello).toMatchObject({ pending: true });
    const agents = { type: "system", subtype: "background_tasks_changed", uuid: "tasks", tasks: [{ task_id: "agent-1", task_type: "local_agent", description: "research" }] };
    write(second.relay, { type: "script", lines: [running, assistant("a1"), agents, result("res1", "p1")] });
    await second.output.until(message => message.uuid === "res1");
    second.relay.commit("res1", { sessionId: "s1", resumeAt: "a1" });
    second.relay.detach();

    const third = await reattach();
    expect(third.relay.hello).toMatchObject({ pending: false });
    expect(Object.keys(third.relay.hello!.taskStarts)).toEqual(["agent-1"]);
  });

  test("the receipt hint names only sent keys the relay saw and still awaits", async () => {
    const first = launch();
    const output = reader(first);
    for (const uuid of ["unrelated", "answered", "cancelled", "seen", "queued"]) {
      write(first, { type: "user", uuid, message: { role: "user", content: "same" } });
    }
    first.delivered(["sent:a:missing", "sent:b:answered", "sent:c:cancelled", "sent:d:seen", "queued:e:queued"]);
    write(first, { type: "script", lines: [result("res1", "answered"),
      { type: "command_lifecycle", command_uuid: "cancelled", state: "cancelled", uuid: "c1" }] });
    await output.until(message => message.uuid === "c1");
    first.detach();
    const { relay } = await reattach();
    expect(relay.hello?.unanswered).toEqual(["seen"]);
  });

  test("a queued message withdrawn before Claude Code took it in leaves no turn pending", async () => {
    const first = launch();
    const output = reader(first);
    write(first, { type: "user", uuid: "q1", priority: "next", message: { role: "user", content: "and test it" }, parent_tool_use_id: null });
    await output.until(message => message.type === "echo");
    write(first, { type: "script", lines: [{ type: "command_lifecycle", command_uuid: "q1", state: "cancelled", uuid: "c1", session_id: "s1" }] });
    await output.until(message => message.uuid === "c1");
    first.detach();

    const { relay } = await reattach();
    expect(relay.hello).toMatchObject({ pending: false });
  });

  test("drops the rest of an interrupted turn up to the result that ends it", async () => {
    const first = launch();
    const output = reader(first);
    write(first, { type: "script", lines: [running, assistant("a1")] });
    await output.until(message => message.uuid === "a1");
    first.commit("a1", null, { promptUuid: "p1" });
    write(first, { type: "script", lines: [assistant("a2"), result("res-other", "p0"), result("res1", "p1"), assistant("b1")] });
    await output.until(message => message.uuid === "b1");
    first.detach();

    const { output: replayed } = await reattach();
    await replayed.until(message => message.uuid === "b1");
    expect(replayed.received.map(message => message.uuid)).toEqual(["b1"]);
  });

  test("answers Exocortex tool calls a departed daemon was running, and redelivers other requests", async () => {
    const first = launch();
    const output = reader(first);
    const toolCall = { type: "control_request", request_id: "r1", request: { subtype: "mcp_message", server_name: "exocortex", message: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "chrono" } } } };
    const listing = { type: "control_request", request_id: "r2", request: { subtype: "mcp_message", server_name: "exocortex", message: { jsonrpc: "2.0", id: 8, method: "tools/list" } } };
    write(first, { type: "script", lines: [toolCall, listing] });
    await output.until(message => message.request_id === "r2");
    first.detach();

    const { output: replayed } = await reattach();
    const answer = await replayed.until(message => message.type === "echo");
    expect(answer.received).toMatchObject({
      type: "control_response",
      response: { request_id: "r1", response: { mcp_response: { id: 7, result: { isError: true, content: [{ text: DAEMON_RESTART_TOOL_INTERRUPTED_MESSAGE }] } } } },
    });
    expect(await replayed.until(message => message.request_id === "r2")).toMatchObject(listing);
    expect(replayed.received.some(message => message.request_id === "r1")).toBe(false);
  });

  test("reports Claude Code's exit and goes away", async () => {
    const relay = launch();
    write(relay, { type: "exit", code: 3 });
    await relay.exited;
    expect(relay.exitCode).toBe(3);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await reconnectRelays()).toEqual([]);
  });
});

describe("relay disconnects", () => {
  async function withPausedRelay(run: (relay: ClaudeRelay, peer: Socket) => Promise<void>): Promise<void> {
    const path = join(dir, "closing.sock");
    let peer!: Socket;
    const server = createServer(socket => {
      peer = socket;
      socket.write(relayLine({ event: "hello", version: RELAY_PROTOCOL_VERSION, pid: process.pid, meta, resume: null, delivered: [], pending: true, taskStarts: {} }));
    });
    await new Promise<void>(resolve => server.listen(path, resolve));
    try {
      const relay = await ClaudeRelay.reconnect(path);
      // Don't read either end yet. The replay fills stdout and pauses the client.
      const ready = once(relay.stdout, "readable");
      peer.write(JSON.stringify({ type: "assistant", uuid: "large", text: "x".repeat(128 * 1024) }) + "\n");
      await ready;
      expect(relay.stdout.writableNeedDrain).toBe(true);
      await run(relay, peer);
    } finally {
      peer?.destroy();
      server.close();
    }
  }

  const exit = relayLine({ event: "exit", code: 23, signal: null });
  for (const [kind, tail, code] of [["complete", exit, 23], ["truncated", exit.slice(0, -4), 1]] as const) {
    test(`keeps a buffered result before a ${kind} exit with input still in flight`, async () => {
      await withPausedRelay(async (relay, peer) => {
        // Closing with unread input forces a write error while output is paused.
        write(relay, { type: "user", content: "y".repeat(1024 * 1024) });
        peer.end(JSON.stringify(result("done", "p1")) + "\n" + tail, () => peer.destroy());

        await relay.exited;
        const ended = once(relay.stdout, "end");
        const output = reader(relay);
        await ended;
        expect(output.received.map(message => message.uuid)).toEqual(["large", "done"]);
        expect(relay.exitCode).toBe(code);
      });
    });
  }

  test("terminating a stale relay with no reader still receives its exit", async () => {
    await withPausedRelay(async (relay, peer) => {
      const request = once(createInterface({ input: peer }), "line");
      const stopped = relay.terminate();
      const [line] = await request;
      expect(JSON.parse(line)).toMatchObject({ op: "kill", signal: "SIGTERM" });
      peer.end(relayLine({ event: "exit", code: null, signal: "SIGTERM" }));
      await stopped;
      expect(relay.signalCode).toBe("SIGTERM");
    });
  });

  test("detaching during replay lets the peer close and flushes the last commit", async () => {
    await withPausedRelay(async (relay, peer) => {
      const closed = once(peer, "close", { signal: AbortSignal.timeout(2_000) });
      let received = "";
      peer.setEncoding("utf8");
      peer.on("data", chunk => { received += chunk; });
      peer.write(JSON.stringify({ type: "assistant", uuid: "later", text: "z".repeat(1024 * 1024) }) + "\n");
      write(relay, { type: "user", content: "y".repeat(1024 * 1024) });
      relay.commit("large", null);
      relay.detach();

      await closed;
      expect(received.endsWith(relayLine({ op: "commit", through: "large" }))).toBe(true);
      expect(relay.exitCode).toBe(0);
    });
  });
});

describe("relay adoption at boot", () => {
  // A live relay that is slow to answer (swapped out, CPU-starved) used to be
  // declared gone after 3 s: its record and socket were deleted and it ran on
  // unreachable while a replay started a second Claude Code process.
  test("a relay slow to say hello is adopted, not deleted", async () => {
    // Scaled down from the real 3 s / 20 s: the hello still comes after the
    // first wait has given up, well inside the slow one.
    setRelayHelloTimeoutsForTest({ helloMs: 300, slowHelloMs: 3_000 });
    mkdirSync(relaysDir(), { recursive: true });
    const socketPath = join(dir, "slow.sock");
    const recordPath = join(relaysDir(), "slow-relay.json");
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      const hello = relayLine({ event: "hello", version: RELAY_PROTOCOL_VERSION, pid: process.pid, meta: { ...meta, convId: "slow" }, resume: null, delivered: [], pending: false, taskStarts: {} } as never);
      setTimeout(() => { if (!socket.destroyed) socket.write(hello); }, 330);
    });
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    writeFileSync(recordPath, JSON.stringify({ version: RELAY_PROTOCOL_VERSION, convId: "slow", socketPath, pid: process.pid, createdAt: Date.now() }));
    try {
      const relays = await reconnectRelays();
      expect(relays).toHaveLength(1);
      expect(relays[0].hello?.meta.convId).toBe("slow");
      expect(existsSync(recordPath)).toBe(true);
      expect(existsSync(socketPath)).toBe(true);
      relays[0].detach();
    } finally {
      setRelayHelloTimeoutsForTest(null);
      for (const socket of sockets) socket.destroy();
      server.close();
      rmSync(recordPath, { force: true });
    }
  }, 30_000);
});
