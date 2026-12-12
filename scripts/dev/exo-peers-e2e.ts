#!/usr/bin/env bun
/**
 * End-to-end test of report contract 2 (children report by exo message; the
 * daemon's notices are the safety net), peer messages, held notices and
 * reparenting, on one isolated daemon from this checkout against a mock
 * OpenAI upstream (no real model requests).
 *
 * A top-level parent P spawns, in one project folder:
 * - lane B, which reports to "parent" by message: P gets it with the
 *   provenance header and no notice; B's transcript keeps only the exo call.
 * - lane A, which messages its sibling B and ends WITHOUT reporting: P gets
 *   "finished without a report" with A's work log. B's turn for the note owes
 *   nothing, so P hears nothing of it and A hears nothing back.
 * - H, which schedules a wake in ten minutes and ends its turn unreported. Its
 *   notice is held: P hears nothing and still lists H as running, also after
 *   a daemon restart. Cancelling the wake leaves nothing to wake H, so the
 *   held notice reaches P exactly once.
 * - manager M, which reports by message. P reparents A under M; the reparent
 *   note asks M nothing. M messages A, whose next turn knows its new parent
 *   and answers M by message, not P.
 *
 * Usage: bun scripts/dev/exo-peers-e2e.ts [--keep]
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";

const ROOT = resolve(import.meta.dir, "../..");
const KEEP = process.argv.includes("--keep");
const work = mkdtempSync(join(tmpdir(), "exo-peers-e2e-"));
const OPENAI_TOKEN = "e2e-openai-token";
const MODEL = "gpt-6-astra";
const FOLDER = "projects/peers-e2e";
const log = (message: string) => console.log(`  ${message}`);

// ── Mock upstream ────────────────────────────────────────────────────
// Each conversation is told apart by a marker in its first prompt (titles are
// set explicitly, so no marker shows in [info] notices or parent notices).

type Role = "P" | "A" | "B" | "H" | "M";
const MARKERS: [string, Role][] = [["P_START", "P"], ["LANEA_MARK", "A"], ["LANEB_MARK", "B"], ["HOLD_MARK", "H"], ["MANAGER_MARK", "M"]];
type Item = Record<string, unknown>;
const ids: Partial<Record<Role, string>> = {};
/** Every request body each role sent, for checking what its model was told. */
const requests: Record<Role, string[]> = { P: [], A: [], B: [], H: [], M: [] };
let serial = 0;

const userTexts = (input: Item[]) => input.filter(item => item.role === "user").map(item => JSON.stringify(item.content));
function message(text: string): Item {
  return { type: "message", id: `msg_${++serial}`, role: "assistant", content: [{ type: "output_text", text }] };
}
function call(name: string, args: unknown): Item {
  return { type: "function_call", id: `fc_${++serial}`, call_id: `call_e2e_${serial}`, name, arguments: JSON.stringify(args) };
}

function roleOf(input: Item[]): Role | null {
  const texts = userTexts(input).join("\n");
  return MARKERS.find(([marker]) => texts.includes(marker))?.[1] ?? null;
}

function respond(body: Record<string, unknown>, session: { role: Role | null }): Item {
  const input = (body.input ?? []) as Item[];
  session.role ??= roleOf(input);
  const role = session.role;
  if (role) requests[role].push(JSON.stringify(body));
  const lastUser = input.findLastIndex(item => item.role === "user");
  const last = userTexts(input).at(-1) ?? "";
  const output = input.slice(lastUser + 1).findLast(item => item.type === "function_call_output");
  switch (role) {
    case "P": {
      if (output) return message(`tool said: ${String(output.output)}`);
      const spawn = (marker: string, title: string, task: string) =>
        call("exo", { subagent: `${task} ${marker}`, args: { folder: FOLDER, title, model: "astra" } });
      if (last.includes("SPAWN_B")) return spawn("LANEB_MARK", "lane b", "Wait for notes from your sibling.");
      if (last.includes("SPAWN_A")) return spawn("LANEA_MARK", "lane a", `Tell ${ids.B} PEER, then finish.`);
      if (last.includes("SPAWN_H")) return spawn("HOLD_MARK", "holder", "Schedule a wake and wait for it.");
      if (last.includes("SPAWN_M")) return spawn("MANAGER_MARK", "manager", "Manage the lanes you are given.");
      if (last.includes("REPARENT")) return call("exo", { reparent: { conversations: [ids.A], parent: ids.M } });
      return message("ack");
    }
    case "A":
      if (last.includes("PINGFROMM")) {
        if (output) return message("A answered M (log)");
        return call("exo", { message: { conversation: "parent", text: "A answers M" } });
      }
      // Its task ends without a report: the safety net tells P.
      if (output) return message("A done");
      return call("exo", { message: { conversation: /Tell (\S+) PEER/.exec(userTexts(input).join("\n"))?.[1], text: "PEERNOTE hello from a" } });
    case "B":
      if (last.includes("PEERNOTE")) return message("B got the note");
      if (output) return message("B started (log)");
      return call("exo", { message: { conversation: "parent", text: "B started" } });
    case "H":
      if (output) return message("H waiting for wake");
      if (last.includes("HWAKE")) return message("H woke");
      return call("chrono", { action: "wake", after_seconds: 600, message: "HWAKE" });
    case "M":
      if (last.includes("moved these subagents under you")) {
        if (output) return message("M pinged");
        return call("exo", { message: { conversation: ids.A, text: "PINGFROMM" } });
      }
      if (last.includes("A answers M")) return message("M got the answer");
      if (output) return message("M ready (log)");
      return call("exo", { message: { conversation: "parent", text: "M ready" } });
    default:
      return message("ack");
  }
}

function events(item: Item): Item[] {
  const id = `resp_${++serial}`;
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, usage: { input_tokens: 10, output_tokens: 3 }, output: [item] } },
  ];
}

const mock = Bun.serve<{ session: { role: Role | null } }>({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === "/backend-api/codex/responses") {
      if (request.headers.get("authorization") !== `Bearer ${OPENAI_TOKEN}`) return new Response("bad token", { status: 401 });
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return server.upgrade(request, { data: { session: { role: null } } }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      const item = respond(JSON.parse(await request.text()), { role: null });
      return new Response(events(item).map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/backend-api/codex/models") return Response.json({ models: [] });
    return new Response("not mocked", { status: 404 });
  },
  websocket: {
    message(socket: ServerWebSocket<{ session: { role: Role | null } }>, raw) {
      const request = JSON.parse(String(raw)) as Record<string, unknown>;
      if (request.type !== "response.create") return;
      for (const event of events(respond(request, socket.data.session))) socket.send(JSON.stringify(event));
    },
  },
});
const MOCK = `http://127.0.0.1:${mock.port}`;

// ── Instance ─────────────────────────────────────────────────────────

const configDir = join(work, "config");
mkdirSync(join(configDir, "secrets"), { recursive: true });
writeFileSync(join(configDir, "secrets", "credentials.json"), JSON.stringify({
  version: 2,
  providers: {
    openai: {
      tokens: { accessToken: OPENAI_TOKEN, refreshToken: null, expiresAt: Date.now() + 24 * 3600_000, scopes: [], subscriptionType: "pro", rateLimitTier: null },
      profile: { accountUuid: "acct-e2e", email: "e2e@example.com", displayName: null, organizationUuid: null, organizationName: null, organizationType: null, organizationRole: null, workspaceRole: null },
      updatedAt: new Date().toISOString(), source: "oauth", authMode: null, accountId: "acct-e2e", idToken: null,
    },
  },
}), { mode: 0o600 });

const env = { ...process.env, EXOCORTEX_CONFIG_DIR: configDir, EXOCORTEX_TEST: "1", EXOCORTEX_CLAUDE_RELAY: "0", OPENAI_CHATGPT_BASE_URL: MOCK };
const INSTANCE = Bun.spawnSync(["bun", "-e", `import { worktreeName } from "./shared/src/paths"; process.stdout.write(worktreeName() ?? "main")`], { cwd: ROOT, env }).stdout.toString();
const socket = Bun.spawnSync(["bun", "-e", `import { socketPath } from "./shared/src/paths"; process.stdout.write(socketPath())`], { cwd: ROOT, env }).stdout.toString();
let daemon: Bun.Subprocess | null = null;
let starts = 0;

async function startDaemon(): Promise<void> {
  const logFile = Bun.file(join(work, `daemon-${++starts}.log`));
  daemon = Bun.spawn(["bun", "run", "src/main.ts"], { cwd: join(ROOT, "daemon"), env, stdout: logFile, stderr: logFile });
  for (let i = 0; i < 150; i++) {
    if (existsSync(socket)) {
      try { (await Ipc.connect(socket)).close(); break; } catch { /* stale socket */ }
    }
    await Bun.sleep(100);
  }
  await Bun.sleep(300);
}

async function stopDaemon(): Promise<void> {
  const exited = daemon!.exited;
  daemon!.kill("SIGTERM");
  await exited;
}

// ── IPC ──────────────────────────────────────────────────────────────

class Ipc {
  private buffer = "";
  private serial = 0;
  private waiters: Array<{ match: (event: Record<string, any>) => boolean; resolve: (event: Record<string, any>) => void }> = [];
  private constructor(private readonly socket: net.Socket) {
    socket.on("data", chunk => {
      this.buffer += String(chunk);
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const event = JSON.parse(this.buffer.slice(0, newline));
        this.buffer = this.buffer.slice(newline + 1);
        for (const waiter of [...this.waiters]) {
          if (waiter.match(event)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            waiter.resolve(event);
          }
        }
      }
    });
    socket.on("error", () => { /* the daemon restarts under it */ });
  }
  static async connect(path: string): Promise<Ipc> {
    const socket = net.connect(path);
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    return new Ipc(socket);
  }
  send(command: Record<string, unknown>): void { this.socket.write(`${JSON.stringify(command)}\n`); }
  wait(match: (event: Record<string, any>) => boolean, timeoutMs = 60_000, label = "event"): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
      this.waiters.push({ match, resolve: event => { clearTimeout(timer); resolve(event); } });
    });
  }
  async request(command: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, any>> {
    const reqId = `e2e-${++this.serial}`;
    const reply = this.wait(event => event.reqId === reqId && event.type !== "ack", timeoutMs, `${String(command.type)} reply`);
    this.send({ ...command, reqId });
    return reply;
  }
  close(): void { this.socket.destroy(); }
}

/** The conversation's last stored message is its reply: no turn in flight (notices start turns too). */
function settled(convId: string): boolean {
  const file = join(configDir, "data", "instances", INSTANCE, "conversations", `${convId}.json`);
  if (!existsSync(file)) return false;
  const conv = JSON.parse(readFileSync(file, "utf-8")) as { messages: Array<{ role: string }> };
  return conv.messages.filter(message => message.role !== "system").at(-1)?.role === "assistant";
}

async function parentTurn(ipc: Ipc, convId: string, text: string): Promise<string> {
  await until(() => settled(convId), `${convId} to be idle before ${text}`);
  await Bun.sleep(300);
  ipc.send({ type: "subscribe", convId });
  const done = ipc.wait(event => event.convId === convId && event.type === "message_complete", 60_000, `parent turn ${text}`);
  ipc.send({ type: "send_message", convId, text, startedAt: Date.now() });
  const outcome = await done;
  return (outcome.blocks as Array<Record<string, any>>).map(block => block.text ?? "").join("\n");
}

async function until(condition: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(100);
  }
}

/** A conversation's stored user texts (test instances keep JSON files, flushed at each turn's end). */
function userMessages(convId: string): string[] {
  const file = join(configDir, "data", "instances", INSTANCE, "conversations", `${convId}.json`);
  if (!existsSync(file)) return [];
  const conv = JSON.parse(readFileSync(file, "utf-8")) as { messages: Array<{ role: string; content: unknown }> };
  return conv.messages.filter(message => message.role === "user" && typeof message.content === "string").map(message => message.content as string);
}
const noticesFrom = (parent: string, child: string) =>
  userMessages(parent).filter(text => text.startsWith("[notification] Subagent") && text.includes(`exo:${child}\n`));
/** A child's messages to its parent, as the parent stored them (header first). */
const messagesFrom = (parent: string, child: string) =>
  userMessages(parent).filter(text => text.startsWith(`[message from exo:${child} `));
/** Legacy agent_message entries in a conversation's own transcript (no longer written: the exo call shows the message). */
function agentMessages(convId: string): Array<{ content: string; metadata: Record<string, any> }> {
  const file = join(configDir, "data", "instances", INSTANCE, "conversations", `${convId}.json`);
  if (!existsSync(file)) return [];
  const conv = JSON.parse(readFileSync(file, "utf-8")) as { messages: Array<{ role: string; content: string; metadata?: Record<string, any> }> };
  return conv.messages.filter(message => message.role === "system" && message.metadata?.kind === "agent_message") as never;
}
async function runningTasks(ipc: Ipc, convId: string): Promise<string[]> {
  const reply = await ipc.request({ type: "list_tasks", convId });
  return ((reply.tasks ?? []) as Array<{ id: string }>).map(task => task.id);
}
const spawnedId = (reply: string) => reply.match(/"conversation_id":\s*"([^"]+)"/)?.[1] ?? "";

// ── Run ──────────────────────────────────────────────────────────────

let failed = false;
try {
  log(`work dir ${work}; mock upstream ${MOCK}`);
  await startDaemon();
  let ipc = await Ipc.connect(socket);
  const created = await ipc.request({ type: "new_conversation", provider: "openai", model: MODEL, title: "e2e parent" });
  assert.equal(created.type, "conversation_created", JSON.stringify(created));
  const P = ids.P = created.convId as string;
  ipc.send({ type: "subscribe", convId: P });
  const first = ipc.wait(event => event.convId === P && event.type === "message_complete", 60_000, "P's first turn");
  ipc.send({ type: "send_message", convId: P, text: "P_START hello", startedAt: Date.now() });
  await first;

  // Reports are messages: B reports to "parent"; P gets it with its header, no notice.
  const B = ids.B = spawnedId(await parentTurn(ipc, P, "SPAWN_B"));
  await until(() => messagesFrom(P, B).length === 1 && settled(B), "B's report");
  assert.equal(messagesFrom(P, B)[0], `[message from exo:${B} (lane b), your subagent; woken by: its task]\n\nB started`);
  await Bun.sleep(1000);
  assert.equal(noticesFrom(P, B).length, 0, "B reported, yet P got a notice");
  assert.deepEqual(agentMessages(B), [], "B's report left an agent_message copy in its transcript");
  assert(!(await runningTasks(ipc, P)).includes(B), "B still listed as running after its report");
  log("✓ B reported by message: P got it with its provenance header and no notice; B's transcript has only the exo call");

  // Safety net and peers: A notes its sibling B and ends without reporting.
  const A = ids.A = spawnedId(await parentTurn(ipc, P, "SPAWN_A"));
  await until(() => noticesFrom(P, A).length === 1, "A's safety-net notice");
  assert.match(noticesFrom(P, A)[0], /^\[notification\] Subagent finished without a report: exo:/);
  assert.match(noticesFrom(P, A)[0], /Work log:\nA done/);
  await until(() => userMessages(B).some(text => text.includes("PEERNOTE")) && settled(B), "B's turn for the note");
  const peerNote = userMessages(B).find(text => text.includes("PEERNOTE"));
  assert(peerNote?.startsWith(`[message from exo:${A} (lane a), your sibling subagent; answer with exo message if it needs a reply]`), peerNote);
  await Bun.sleep(1500);
  assert.equal(noticesFrom(P, B).length + messagesFrom(P, B).length, 1, "B's turn for a sibling's note reached P");
  assert.deepEqual(userMessages(A).filter(text => text.includes("[notification]")), [], "B's turn reported back to A");
  log("✓ A ended without reporting: P got \"finished without a report\" with its work log; B's note turn stayed quiet");

  // Hold: H ends its turn waiting on a wake, unreported; P hears nothing and lists it as running.
  const H = ids.H = spawnedId(await parentTurn(ipc, P, "SPAWN_H"));
  await until(() => requests.H.some(body => body.includes("function_call_output")), "H's wake scheduled");
  await Bun.sleep(2000);
  assert.equal(noticesFrom(P, H).length, 0, "H's progress turn was reported");
  assert((await runningTasks(ipc, P)).includes(H), "H left P's Tasks while it still waits");
  log("✓ H's unreported turn (waiting on a wake) was held: no notice, still running in P's Tasks");

  // Reparent: A moves under the manager M; the note asks M nothing; M messages A, which answers M.
  const M = ids.M = spawnedId(await parentTurn(ipc, P, "SPAWN_M"));
  await until(() => messagesFrom(P, M).length === 1, "M's report");
  const moved = await parentTurn(ipc, P, "REPARENT");
  assert.match(moved, /"status": "moved"/, moved);
  await until(() => messagesFrom(M, A).length === 1, "A's answer to M");
  assert.equal(messagesFrom(M, A)[0], `[message from exo:${A} (lane a), your subagent; woken by: your message]\n\nA answers M`);
  assert(userMessages(M).some(text => text.includes("moved these subagents under you") && text.includes(`exo:${A} (lane a)`)), "M was not told");
  const pinged = requests.A.find(body => body.includes("PINGFROMM"))!;
  assert(pinged.includes(`your parent conversation is now ${M}`), "A's turn was not told its new parent");
  assert(pinged.includes(`(parent conversation ${M})`), "A's Delegation section does not name M");
  await until(() => settled(M), "M to settle");
  await Bun.sleep(1500);
  assert.equal(noticesFrom(M, A).length, 0, "A answered M, yet M got a notice");
  assert.equal(noticesFrom(P, M).length, 0, "the reparent note made M owe P a report");
  assert.equal(noticesFrom(P, A).length + messagesFrom(P, A).length, 1, "A still reported to P after the move");
  log("✓ reparented A under M: M was told (owing nothing) and followed up; A answered M by message, not P");

  // Restart while H's notice is held: still running, still quiet.
  ipc.close();
  await stopDaemon();
  await startDaemon();
  ipc = await Ipc.connect(socket);
  assert((await runningTasks(ipc, P)).includes(H), "H left P's Tasks across the restart");
  await Bun.sleep(1500);
  assert.equal(noticesFrom(P, H).length, 0);
  log("✓ daemon restarted (SIGTERM): H still listed as running, its notice still held");

  // Nothing left to wake H: the held notice reaches P exactly once.
  const cancelled = await ipc.request({ type: "chrono", convId: H, action: "cancel", scheduleId: "all" });
  assert.equal(cancelled.type, "chrono_result", JSON.stringify(cancelled));
  await until(() => noticesFrom(P, H).length >= 1, "H's held notice after its wake was cancelled", 45_000);
  const [late] = noticesFrom(P, H);
  assert.match(late, /^\[notification\] Subagent finished without a report: exo:/);
  assert.match(late, /nothing has woken it since/);
  assert.match(late, /H waiting for wake/);
  assert(!(await runningTasks(ipc, P)).includes(H), "H still listed as running after its notice was sent");
  // Another sweep (every 30 s) must not send it again.
  await Bun.sleep(32_000);
  assert.equal(noticesFrom(P, H).length, 1, "the held notice was sent twice");
  log("✓ wake cancelled: H's held notice reached P exactly once, after the restart, and H left P's Tasks");
  console.log("PASS: reports by message, the safety net, peer messages, held notices across a restart, and reparenting work end to end.");
} catch (error) {
  failed = true;
  console.error("FAIL:", error instanceof Error ? error.stack ?? error.message : error);
  console.error(`  logs in ${work}`);
} finally {
  if (daemon) {
    const child = daemon as Bun.Subprocess;
    child.kill();
    await child.exited;
  }
  mock.stop(true);
  if (!KEEP && !failed) rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
