// Runs inside the sandbox made by ./run. See docs/perfbench.md.
import net from "node:net";
import { dlopen, FFIType } from "bun:ffi";
import { existsSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const repo = process.env.BENCH_REPO!;
const only = (process.env.BENCH_ONLY ?? "").split(",").filter(Boolean);
const want = (group: string) => !only.length || only.includes(group);
const config = process.env.EXOCORTEX_CONFIG_DIR!;
const { socketPath, runtimeDir } = await import(join(repo, "shared/src/paths.ts"));
type Stat = { n: number; p50: number; p95: number; max: number };
const results: Record<string, Stat> = {};
const put = (name: string, values: number[]) => {
  if (!values.length) return;
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number) => +v[Math.min(v.length - 1, Math.floor(v.length * q))]!.toFixed(2);
  results[name] = { n: v.length, p50: at(.5), p95: at(.95), max: at(1) };
  console.log(name.padEnd(46), `p50 ${String(results[name]!.p50).padStart(9)}  p95 ${String(results[name]!.p95).padStart(9)}  max ${String(results[name]!.max).padStart(9)}  n=${v.length}`);
};

// ── Fake model (OpenRouter-shaped, loopback of the sandbox's own network); PROVIDER=claude uses ./fake-claude ──
const claude = process.env.PROVIDER === "claude";
let rounds = 8, tokensPerS = 200, chunks = 40;
const requestAt: number[] = [], requestCpu: Array<{ all: number; main: number }> = [];
const roundStarted = () => { requestAt.push(performance.now()); requestCpu.push({ all: cpu(), main: cpu(`/task/${daemon.pid}`) }); };
/** When the answer that made a tool call had been sent, and how long until the request with its result. */
const calledAt = new Map<string, number>();
let betweenRequests: number[] = [];
let offered = false;
Bun.serve({
  port: 47611, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "nousresearch/hermes-4-70b", context_length: 131072, supported_parameters: ["tools", "reasoning"], top_provider: { max_completion_tokens: 8192 }, architecture: { input_modalities: ["text"] } }] });
    if (url.pathname === "/round") { roundStarted(); offered = true; return Response.json({ rounds, tokensPerS, chunks }); }
    if (!url.pathname.endsWith("/chat/completions")) return Response.json({ data: { label: "fake" } });
    roundStarted();
    const body = await req.json() as { messages: Array<{ role: string; tool_call_id?: string }>; tools?: Array<{ function: { name: string } }> };
    const lastUser = [...body.messages].reverse().findIndex(m => m.role === "user");
    const round = body.messages.slice(body.messages.length - lastUser).filter(m => m.role === "tool").length;
    const called = calledAt.get(body.messages.findLast(m => m.role === "tool")?.tool_call_id ?? "");
    if (called !== undefined && round > 0) betweenRequests.push(requestAt.at(-1)! - called);
    const names = body.tools?.map(t => t.function.name) ?? []; const tool = ["bash", "Bash", "exec_command"].find(n => names.includes(n)); offered = !!tool;
    return new Response(new ReadableStream({
      async start(c) {
        const send = (o: unknown) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(o)}\n\n`));
        for (let i = 0; i < chunks; i++) { send({ choices: [{ delta: { content: `w${round}_${i}@${(performance.timeOrigin + performance.now()).toFixed(2)} ` } }] }); await Bun.sleep(1000 / tokensPerS); }
        const more = tool && round < rounds, id = `call_${crypto.randomUUID()}`;
        if (more) send({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: tool, arguments: JSON.stringify({ [tool === "exec_command" ? "cmd" : "command"]: "seq 1 2000" }) } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: more ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 40 } });
        c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
        if (more) calledAt.set(id, performance.now());
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  },
});

// ── Client: times are to the arrival of the answer's last byte ──
const CAPS = ["targeted-unwind", "sidebar-reorder-delta", "sidebar-state-patch", "history-block-pagination", "token-stats-on-demand", "sidebar-digest-sync", "update-status-push", "sidebar-incremental", "history-folded-elision", "history-chat-ranges", "queue-image-reuse", "history-revisions", "history-push"];
const viewport = { rows: 45, cols: 211, folded: true, chat: true, imageCell: { width: 8, height: 20 } };
let seq = 0;
class Client {
  private chunks: Buffer[] = [];
  private waiters: Array<{ match: (e: any) => boolean; resolve: (r: { event: any; at: number; bytes: number }) => void }> = [];
  listener: ((event: any, at: number) => void) | null = null;
  private constructor(readonly socket: net.Socket) {
    socket.on("data", chunk => {
      const at = performance.now();
      let start = 0, nl: number;
      while ((nl = chunk.indexOf(10, start)) >= 0) {
        const line = Buffer.concat([...this.chunks, chunk.subarray(start, nl)]); this.chunks = []; start = nl + 1;
        const event = JSON.parse(line.toString());
        this.listener?.(event, at);
        const i = this.waiters.findIndex(w => w.match(event));
        if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve({ event, at, bytes: line.length });
      }
      if (start < chunk.length) this.chunks.push(chunk.subarray(start));
    });
  }
  static async open(caps = true): Promise<Client> {
    const socket = net.connect(socketPath());
    await new Promise<void>((res, rej) => { socket.once("connect", res); socket.once("error", rej); });
    const client = new Client(socket);
    if (caps) client.send({ type: "client_capabilities", capabilities: CAPS });
    return client;
  }
  send(command: object): void { this.socket.write(`${JSON.stringify(command)}\n`); }
  wait(match: (e: any) => boolean, ms = 60_000) {
    return new Promise<{ event: any; at: number; bytes: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for the daemon")), ms);
      this.waiters.push({ match, resolve: r => { clearTimeout(timer); resolve(r); } });
    });
  }
  /** Milliseconds to the answer carrying this request's id. */
  async ask(command: Record<string, unknown>, type?: string): Promise<{ ms: number; event: any; bytes: number }> {
    const reqId = `bench_${++seq}`;
    const answer = this.wait(e => e.reqId === reqId && (!type || e.type === type || e.type === "error"));
    const t = performance.now();
    this.send({ ...command, reqId });
    const r = await answer;
    if (r.event.type === "error") throw new Error(`${command.type}: ${r.event.message}`);
    return { ms: r.at - t, event: r.event, bytes: r.bytes };
  }
}

// ── Daemon ──
/** The allocator settings REPO's launcher gives its daemon; one set by hand wins. */
function launcherSettings(): Record<string, string> {
  const launcher = readFileSync(join(repo, "scripts/setup/run-daemon.sh"), "utf8");
  return Object.fromEntries([...launcher.matchAll(/^export (MIMALLOC_\w+)="\$\{\1:-(\w+)\}"$/gm)].map(match => [match[1]!, match[2]!]));
}
let daemon: ReturnType<typeof Bun.spawn>;
async function startDaemon(): Promise<{ socketMs: number; listMs: number }> {
  const t = performance.now();
  daemon = Bun.spawn([...(process.env.SYSCALLS ? ["strace", "-D", "-y", "-T", "-ttt", "-s", "0", "-e", "trace=%file,%desc,ftruncate,fsync,fdatasync", "-o", `${config}/strace`] : []), "bun", ...(process.env.PROF ? ["--cpu-prof", `--cpu-prof-dir=${config}/prof`] : []), "run", ...(process.env.PRELOAD ? ["--preload", process.env.PRELOAD] : []), join(repo, "daemon/src/main.ts"), "--instance", "bench"], { env: { ...launcherSettings(), ...process.env }, cwd: join(repo, "daemon"), stdout: Bun.file(join(config, "daemon.out")), stderr: Bun.file(join(config, "daemon.err")) });
  let client: Client | null = null;
  while (!client) {
    if (daemon.exitCode !== null) throw new Error(`daemon exited (${daemon.exitCode}): ${["err", "out"].map(f => readFileSync(join(config, `daemon.${f}`), "utf8").slice(-2000)).join("\n")}`);
    if (existsSync(socketPath())) client = await Client.open().catch(() => null);
    if (!client) await Bun.sleep(2);
  }
  const socketMs = performance.now() - t;
  await client.ask({ type: "list_conversations" }, "conversations_list");
  const listMs = performance.now() - t;
  client.socket.destroy();
  return { socketMs, listMs };
}
async function stopDaemon(): Promise<number> { const t = performance.now(); daemon.kill("SIGTERM"); await daemon.exited; return performance.now() - t; }
const rss = () => +(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${daemon.pid}/status`, "utf8"))![1]!) / 1024;
const cpu = (thread = "") => { const f = readFileSync(`/proc/${daemon.pid}${thread}/stat`, "utf8").split(") ")[1]!.split(" "); return (+f[11]! + +f[12]!) * 10; };

const db = new Database(process.env.BENCH_DB!, { readonly: true });
const ids = (sql: string) => (db.query(sql).all() as Array<{ id: string }>).map(r => r.id);
const has = "deleted_at IS NULL AND EXISTS (SELECT 1 FROM display_entries d WHERE d.conversation_id=conversations.id)";
const big = ids(`SELECT id FROM conversations WHERE ${has} ORDER BY content_bytes DESC LIMIT 5`);
const typical = ids(`SELECT id FROM conversations WHERE ${has} AND message_count BETWEEN 20 AND 4000 ORDER BY updated_at DESC LIMIT 60`).filter(id => !big.includes(id)).slice(0, 40);
const working = ids(`SELECT id FROM conversations WHERE ${has} AND provider='anthropic' ORDER BY content_bytes DESC LIMIT 24`);
db.close();

/** A Claude chat of 12,000 rows, about 60 MB, as turns of a version without load records stored it. */
const LONG_CHAT = "1700000000000-longch", namedLongChat = only.includes("bigchat");
if (namedLongChat) {
  const { SqliteConversationStore } = await import(join(repo, "daemon/src/sqlite-conversation-store.ts")), { createConversation } = await import(join(repo, "daemon/src/messages.ts"));
  const { conversationWorkspaceDir } = await import(join(repo, "shared/src/paths.ts"));
  const conv = createConversation(LONG_CHAT, "anthropic", "claude-opus-5-6", 0, "bench"), text = readFileSync(join(repo, "daemon/src/orchestrator.ts"), "utf8");
  for (let row = 0; row < 12_000; row++) {
    const content = text.slice(row * 13 % 90_000).slice(0, 5000), at = 1_700_000_000_000 + row;
    conv.messages.push(row % 10 ? {
      role: "assistant", content, metadata: { startedAt: at, endedAt: at, model: conv.model, tokens: 1 },
      providerData: { anthropic: { sessionId: "00000000-0000-4000-8000-000000000000", resumeAt: `00000000-0000-4000-8000-${String(row).padStart(12, "0")}`, cwd: conversationWorkspaceDir(LONG_CHAT) } },
    } : {
      role: "user", content, metadata: { startedAt: at, endedAt: null, model: conv.model, tokens: 0 },
      contextCheckpoint: { version: 1, provider: "anthropic", model: conv.model, windowId: null, transcriptHistoryCount: row, transcriptPrefixHash: "0".repeat(24), contextTokens: 1000 },
    });
  }
  const store = new SqliteConversationStore({ path: process.env.BENCH_DB! });
  store.save(conv); store.close();
}

const starts: Array<{ socketMs: number; listMs: number }> = [await startDaemon()];
if (process.env.STALLS) Bun.spawn(["python3", new URL("../stall-watch.py", import.meta.url).pathname, String(daemon!.pid), "--seconds", "600", "--min-ms", "120"], { stdout: "inherit", stderr: "inherit" });
const probe = new Worker(new URL("./probe.ts", import.meta.url).href);
const said = () => new Promise<any>(res => { probe.onmessage = e => res(e.data); });
const stall = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
  probe.postMessage("start");
  const out = await run();
  const answer = said(); probe.postMessage("stop");
  put(`${name} · other clients wait ms`, await answer);
  return out;
};
// Writes and syncs 32 MB files beside the daemon, like a compile or a recorder does.
if (process.env.IOSTORM) Bun.spawn(["sh", "-c", 'while :; do for i in 1 2 3 4; do dd if=/dev/zero of="$1/storm$i" bs=1M count=32 conv=fsync 2>/dev/null & done; wait; done', "storm", config], { stdout: "ignore", stderr: "ignore" });
let ready = said(); probe.postMessage({ path: socketPath() }); await ready;
const client = await Client.open();
await Bun.sleep(500);

if (want("sidebar")) {
  const t: number[] = [], b: number[] = [];
  await stall("sidebar list", async () => { for (let i = 0; i < 8; i++) { const r = await client.ask({ type: "list_conversations" }, "conversations_list"); t.push(r.ms); b.push(r.bytes / 1024); await Bun.sleep(100); } });
  put("sidebar · list ms", t); put("sidebar · list KB", b);
}
/** The database's pages are not in memory: the usual case on one many times larger. */
const { symbols } = dlopen("libc.so.6", { posix_fadvise: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i32], returns: FFIType.i32 } });
const file = openSync(process.env.BENCH_DB!, "r"), DONTNEED = 4;
const forget = () => symbols.posix_fadvise(file, 0, 0, DONTNEED);
if (want("open")) for (const [kind, set] of [["typical", typical], ["huge", big]] as const) {
  for (const pass of ["first", "again"]) {
    const t: number[] = [], b: number[] = [], back: number[] = [];
    // What is still in memory when a run starts differs from run to run.
    if (pass === "first") forget();
    for (const convId of set) {
      const pageId = `bench_page_${++seq}`;
      const page = client.wait(e => e.reqId === pageId, 20_000).catch(() => null);
      const started = performance.now();
      const r = await client.ask({ type: "load_conversation", convId, turns: 15, viewport, requestedAt: Date.now(), initialBackfill: { reqId: pageId, turns: 15 } }, "conversation_loaded");
      t.push(r.ms); b.push(r.bytes / 1024);
      if (r.event.initialBackfillReqId) { const p = await page; if (p) back.push(p.at - started); }
      client.send({ type: "unsubscribe", convId });
      await Bun.sleep(15);
    }
    put(`open ${kind} · ${pass} ms`, t); if (pass === "first") put(`open ${kind} · KB`, b);
    put(`open ${kind} · ${pass}, with older page ms`, back);
  }
}
if (want("cold")) {
  const t: number[] = [], back: number[] = [];
  await stall("open cold", async () => {
    for (let pass = 0; pass < 3; pass++) for (const convId of [...big, ...typical.slice(0, 15)]) {
      forget();
      const { ms, event } = await client.ask({ type: "load_conversation", convId, turns: 15, viewport }, "conversation_loaded");
      t.push(ms);
      if (event.hasOlderHistory) {
        forget();
        back.push((await client.ask({ type: "load_conversation_history", convId, requestSource: "viewport", turns: 15, folded: true, viewport, beforeEntryIndex: event.historyStartIndex, beforeBlockIndex: event.historyStartBlockIndex ?? 0 }, "conversation_history_loaded")).ms);
      }
      client.send({ type: "unsubscribe", convId });
      await Bun.sleep(15);
    }
  });
  put("open cold · ms", t); put("open cold · older page ms", back);
}
if (want("scroll")) {
  const t: number[] = [];
  for (const convId of [...big, ...typical.slice(0, 10)]) {
    let { event } = await client.ask({ type: "load_conversation", convId, turns: 15, viewport }, "conversation_loaded");
    for (let i = 0; i < 8 && event.hasOlderHistory; i++) {
      const r = await client.ask({ type: "load_conversation_history", convId, requestSource: "viewport", turns: 15, folded: true, viewport, beforeEntryIndex: event.historyStartIndex, beforeBlockIndex: event.historyStartBlockIndex ?? 0 }, "conversation_history_loaded");
      t.push(r.ms); event = r.event;
    }
    client.send({ type: "unsubscribe", convId });
  }
  put("scroll back · page ms", t);
}
if (want("full")) {
  const t: number[] = [], b: number[] = [];
  await stall("exo history", async () => { for (const convId of big) { const c = await Client.open(false); const r = await c.ask({ type: "load_conversation", convId }, "conversation_loaded"); t.push(r.ms); b.push(r.bytes / 1048576); c.socket.destroy(); } });
  put("exo history · whole huge chat ms", t); put("exo history · MB", b);
}
if (want("tools")) {
  const t: number[] = [];
  for (const convId of typical.slice(0, 15)) t.push((await client.ask({ type: "load_tool_outputs", convId }, "tool_outputs_loaded")).ms);
  put("tool outputs · load all ms", t);
}
if (want("edit")) {
  const t: Record<string, number[]> = { rename: [], mark: [], queue: [], clone: [] };
  for (const convId of typical.slice(0, 12)) {
    t.rename!.push((await client.ask({ type: "rename_conversation", convId, title: `bench ${seq++}` }, "ack")).ms);
    const marked = client.wait(e => e.type === "conversation_marked" && e.convId === convId);
    const s = performance.now(); client.send({ type: "mark_conversation", convId, marked: true }); t.mark!.push((await marked).at - s);
    const queueId = `bench-${seq++}`;
    t.queue!.push((await client.ask({ type: "queue_message", convId, queueId, text: "bench", timing: "message-end", source: "global-idle", waitTarget: { type: "delay", delayMs: 3_600_000, label: "1h" } }, "ack")).ms);
    await client.ask({ type: "unqueue_message", convId, queueId }, "ack");
    t.clone!.push((await client.ask({ type: "clone_conversation", convId }, "conversation_restored")).ms);
  }
  for (const [key, values] of Object.entries(t)) put(`edit · ${key} ms`, values);
}
if (want("move")) {
  // Ten programs that asked for one thing (llm_complete) and wait, while the owner sorts the sidebar.
  const programs = await Promise.all(Array.from({ length: 10 }, () => Client.open(false)));
  let received = 0;
  for (const program of programs) program.socket.on("data", chunk => { received += chunk.length; });
  const t: number[] = [], main = `/task/${daemon!.pid}`, c0 = cpu(main);
  for (const convId of typical.slice(0, 20)) {
    const patched = client.wait(e => e.type === "sidebar_state_patched"), s = performance.now();
    client.send({ type: "pin_conversation", convId, pinned: true });
    t.push((await patched).at - s);
    await Bun.sleep(50);
  }
  put("move in the sidebar · shown ms", t); put("move in the sidebar · main-thread CPU ms each", [(cpu(main) - c0) / t.length]);
  put("move in the sidebar · KB to each waiting program", [received / 1024 / programs.length / t.length]);
  for (const program of programs) program.socket.destroy();
}
if (want("queue")) {
  const t: number[] = [];
  await stall("queue into a cold chat", async () => {
    for (const convId of [...typical, ...big]) {
      forget();
      const queueId = `bench-${seq++}`;
      t.push((await client.ask({ type: "queue_message", convId, queueId, createdAt: Date.now(), text: "bench", timing: "message-end", source: "global-idle", waitTarget: { type: "delay", delayMs: 3_600_000, label: "1h" } }, "ack")).ms);
    }
  });
  put("queue into a cold chat · ms", t);
}
const turn = async (c: Client, convId: string) => {
  const delta: number[] = [];
  c.listener = (event, at) => {
    const text = event.type === "text_chunk" ? String(event.text ?? event.chunk ?? "") : "";
    for (const m of text.matchAll(/@([\d.]+) /g)) delta.push(performance.timeOrigin + at - Number(m[1]));
  };
  const done = c.wait(e => e.type === "message_complete" && e.convId === convId, 300_000);
  const before = requestAt.length, t = performance.now();
  const ack = await c.ask({ type: "send_message", convId, text: "benchmark prompt", startedAt: Date.now(), acceptAck: true }, "ack");
  const end = await done;
  return { ack: ack.ms, first: requestAt[before]! - t, total: end.at - t, delta };
};
const fresh = async (c: Client) => { const convId = `${Date.now()}-${(seq++).toString(36).padStart(6, "b")}`; await c.ask({ type: "new_conversation", convId, ...(claude ? { provider: "anthropic", model: "claude-opus-5-6" } : { provider: "openrouter", model: "nousresearch/hermes-4-70b" }), title: "bench" }, "conversation_created"); c.send({ type: "subscribe", convId }); return convId; };
if (want("turn") || want("watch") || want("long") || want("quiet") || want("faults") || want("restart")) {
  // The catalog that says this model takes tools arrives once every provider's refresh settled.
  for (let i = 0; i < 30 && !offered; i++) { rounds = 0; await turn(client, await fresh(client)); if (!offered) await Bun.sleep(500); }
  if (!offered) throw new Error("the fake model was never offered a shell tool");
}
if (want("turn")) {
  const ack: number[] = [], first: number[] = [], delta: number[] = [], over: number[] = [];
  rounds = 8;
  const own = await fresh(client), c0 = cpu();
  betweenRequests = [];
  for (let i = 0; i < 3; i++) {
    const r = await turn(client, own);
    ack.push(r.ack); first.push(r.first); delta.push(...r.delta); over.push((r.total - (rounds + 1) * 40 * 1000 / tokensPerS) / (rounds + 1));
  }
  const between = betweenRequests, cpuPerTurn = (cpu() - c0) / 3;
  // Prompts alone, one after another: three do not make a median.
  rounds = 0; chunks = 2;
  for (let i = 0; i < 40; i++) { const r = await turn(client, own); ack.push(r.ack); first.push(r.first); }
  chunks = 40;
  put("turn · a tool call to the next request ms", between);
  put("turn · prompt saved ms", ack); put("turn · send to model request ms", first);
  put("turn · token to client ms", delta); put("turn · overhead per round ms", over); put("turn · daemon CPU per turn ms", [cpuPerTurn]);
  // What the owner has open while agents work: 12 busy chats, opens on top.
  rounds = 12;
  const clients = await Promise.all(Array.from({ length: 12 }, () => Client.open()));
  const convs = await Promise.all(clients.map(fresh));
  const opens: number[] = [], busyDelta: number[] = [], c1 = cpu();
  await stall("12 agents busy", async () => {
    let running = true;
    const all = Promise.all(clients.map(async (c, i) => { const r = await turn(c, convs[i]!); busyDelta.push(...r.delta); })).finally(() => { running = false; });
    while (running) { for (const convId of [...typical.slice(0, 20), ...big]) { if (!running) break; opens.push((await client.ask({ type: "load_conversation", convId, turns: 15, viewport }, "conversation_loaded")).ms); await Bun.sleep(60); } }
    await all;
  });
  put("12 agents busy · daemon CPU per turn ms", [(cpu() - c1) / 12]);
  put("12 agents busy · open ms", opens); put("12 agents busy · token to client ms", busyDelta);
}
if (want("watch")) {
  // Going to and from a chat whose agent is working: it changes while its page is read.
  rounds = 40; tokensPerS = 1000;
  const convId = await fresh(client), other = await Client.open(), t: number[] = [];
  let running = true;
  const done = turn(client, convId).finally(() => { running = false; });
  while (running) {
    t.push((await other.ask({ type: "load_conversation", convId, turns: 15, viewport }, "conversation_loaded")).ms);
    other.send({ type: "unsubscribe", convId });
    await Bun.sleep(7);
  }
  await done;
  put("working chat · open ms", t);
  // The chats of agents at work, kept current for a client that looks at none of them.
  const agents = await Promise.all(Array.from({ length: 8 }, () => Client.open())), chats = await Promise.all(agents.map(fresh));
  let pushes = 0;
  rounds = 0; await Promise.all(agents.map((agent, i) => turn(agent, chats[i]!)));
  other.listener = event => { if (event.type === "history_push" && event.loaded) pushes++; };
  for (const convId of chats) await other.ask({ type: "load_conversation", convId, turns: 15, viewport, peek: true, watch: true, initialBackfill: { reqId: `bench_page_${++seq}`, turns: 10 } }, "conversation_loaded");
  rounds = 60; tokensPerS = 200;
  const from = performance.now();
  await stall("8 watched agents", () => Promise.all(agents.map((agent, i) => turn(agent, chats[i]!))));
  put("8 watched agents · updated pages per s", [pushes / (performance.now() - from) * 1000]);
  rounds = 8;
}
if (want("faults")) {
  // Pages the daemon asks the kernel for: when memory is short, the main thread frees some first, by writing to disk.
  const faults = (thread = "") => Number(readFileSync(`/proc/${daemon.pid}${thread}/stat`, "utf8").split(") ")[1]!.split(" ")[7]);
  const main = `/task/${daemon!.pid}`;
  const count = async (label: string, per: number, run: () => Promise<unknown>) => {
    const all = faults(), own = faults(main), c = cpu();
    await run();
    put(`faults · ${label}`, [(faults() - all) / per]); put(`faults · ${label}, main thread`, [(faults(main) - own) / per]); put(`faults · ${label}, CPU ms`, [(cpu() - c) / per]);
  };
  const chats = [...typical, ...big];
  const open = async () => { for (const convId of chats) { await client.ask({ type: "load_conversation", convId, turns: 15, viewport }, "conversation_loaded"); client.send({ type: "unsubscribe", convId }); await Bun.sleep(30); } };
  const agents = await Promise.all(Array.from({ length: 6 }, () => Client.open())), convs = await Promise.all(agents.map(fresh));
  rounds = 8;
  const work = async (turns: number) => { for (let i = 0; i < turns; i++) await Promise.all(agents.map((c, n) => turn(c, convs[n]!))); };
  await Promise.all([open(), work(1)]);
  // The kernel's own count of time lost waiting for memory, in the daemon's and this benchmark's cgroup.
  const group = `/sys/fs/cgroup${readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]}/memory.pressure`;
  const lost = () => { try { return Number(/some .*total=(\d+)/.exec(readFileSync(group, "utf8"))![1]) / 1000; } catch { return NaN; } };
  const lostBefore = lost();
  await stall("faults", async () => {
    await count("per open", chats.length * 2, async () => { await open(); await open(); });
    await count("per turn, 6 agents", 18, () => work(3));
  });
  put("faults · waiting for memory ms", [lost() - lostBefore]);
  await count("per s, idle", 10, () => Bun.sleep(10_000));
  put("faults · memory at the end MB", [rss()]); put("faults · most memory held MB", [+/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${daemon.pid}/status`, "utf8"))![1]! / 1024]);
}
if (want("quiet")) {
  // One agent alone, many turns: small differences in a turn's cost show here.
  rounds = 8;
  const own = await fresh(client);
  await turn(client, own);
  await Bun.sleep(3000);
  // Run time in ns by thread; the process's own clock only ticks every 10 ms.
  const threads = () => new Map(readdirSync(`/proc/${daemon.pid}/task`).flatMap(id => {
    const read = (file: string) => readFileSync(`/proc/${daemon.pid}/task/${id}/${file}`, "utf8");
    try { return [[id === String(daemon.pid) ? "main" : `${read("comm").trim()} ${id}`, Number(read("schedstat").split(" ")[0]) / 1e6] as const]; } catch { return []; }
  }));
  const measure = async (label: string, per: number, run: () => Promise<unknown>) => {
    const before = threads();
    await run();
    const spent = [...threads()].map(([name, ms]) => [name, (ms - (before.get(name) ?? 0)) / per] as const).sort((a, b) => b[1] - a[1]);
    console.log(`${label} by thread:`, spent.filter(([, ms]) => ms >= 0.05).map(([name, ms]) => `${name}: ${ms.toFixed(2)}`).join(", "));
    put(label, [spent.reduce((sum, [, ms]) => sum + ms, 0)]); put(`${label}, main thread`, [spent.find(([name]) => name === "main")![1]]);
  };
  await measure("idle · CPU ms per s", 15, () => Bun.sleep(15_000));
  await measure("quiet agent · CPU per turn ms", 14, async () => { for (let i = 0; i < 14; i++) await turn(client, own); });
}
if (want("long")) {
  // One agent working through many tool rounds: what a round costs must not grow with the chat.
  const last = rounds = Number(process.env.ROUNDS ?? 160); tokensPerS = 4000;
  const from = requestCpu.length, convId = await fresh(client);
  await stall("long turn", () => turn(client, convId));
  const at = (round: number) => requestCpu[from + round]!;
  for (const [what, of] of [["CPU", "all"], ["main-thread CPU", "main"]] as const) {
    put(`long turn · ${what} per round, first 40 ms`, [(at(40)[of] - at(0)[of]) / 40]);
    put(`long turn · ${what} per round, last 40 ms`, [(at(last)[of] - at(last - 40)[of]) / 40]);
  }
  rounds = 8; tokensPerS = 200;
}
put("memory · daemon MB", [rss()]);
if (namedLongChat) {
  // Each message comes to a daemon that does not have the chat in memory, nor its rows' pages.
  rounds = 0;
  const first: number[] = [], held: number[] = [];
  for (let i = 0; i < 4; i++) {
    await stopDaemon(); await startDaemon();
    const [c, p] = [await Client.open(), said()]; probe.postMessage({ path: socketPath() }); await p;
    c.send({ type: "subscribe", convId: LONG_CHAT });
    await Bun.sleep(3000);
    forget();
    const before = rss();
    await stall(`long chat, message ${i + 1}`, async () => { first.push((await turn(c, LONG_CHAT)).first); });
    await Bun.sleep(500);
    held.push(rss() - before); c.socket.destroy();
    // Its process would be taken over after the restart; the sandbox has process ids of its own.
    for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) try { if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("fake-claude")) process.kill(+pid); } catch {}
    await Bun.sleep(500);
  }
  put("long chat · first message to model request ms", first.slice(0, 1)); put("long chat · later ones ms", first.slice(1));
  put("long chat · memory after the first MB", held.slice(0, 1)); put("long chat · after later ones MB", held.slice(1));
}
if (want("restart") && claude) {
  // The live daemon restarts with 40 chats at work: their turns are cut off and saved before it may go.
  rounds = 1000;
  const c = await Client.open();
  for (const convId of working) await c.ask({ type: "send_message", convId, text: "benchmark prompt", startedAt: Date.now(), acceptAck: true }, "ack");
  await Bun.sleep(8000);
  const t = performance.now();
  await stall("restart", async () => put("restart · winding down ms", [(await c.ask({ type: "prepare_shutdown", mode: "restart", interruptForReplay: true }, "shutdown_prepared")).ms]));
  await stopDaemon(); put("restart · old daemon gone ms", [performance.now() - t]);
  starts.push(await startDaemon()); put("restart · sidebar back ms", [performance.now() - t]);
  // Prompts to chats whose turns go on: each is told so, and no turn is lost to it.
  const early = await Client.open();
  const verdicts = await Promise.all(working.slice(0, 6).map(async convId => { const sent = performance.now(); const said = await early.ask({ type: "send_message", convId, text: "early prompt", startedAt: Date.now(), acceptAck: true }).then(() => "accepted", error => String(error)); return { said, ms: performance.now() - sent }; }));
  put("restart · prompt answered ms", verdicts.map(verdict => verdict.ms));
  const taken = verdicts.filter(({ said }) => !said.includes("Already streaming")).length + readFileSync(join(runtimeDir(), "exocortex.log"), "utf8").split("stopping a Claude Code process left for").length - 1;
  if (taken) throw new Error(`${taken} prompts sent at the start took the place of a running turn`);
  rounds = 8;
}
if (want("start")) {
  const stops: number[] = [];
  for (let i = 0; i < 3; i++) { stops.push(await stopDaemon()); starts.push(await startDaemon()); }
  put("start · socket ms", starts.slice(1).map(s => s.socketMs)); put("start · sidebar ready ms", starts.slice(1).map(s => s.listMs)); put("stop ms", stops);
}
const reads: Record<string, number> = {};
for (const [, from] of readFileSync(join(runtimeDir(), "exocortex.log"), "utf8").matchAll(/"pageRead":"([^"]+)"/g)) reads[from!] = (reads[from!] ?? 0) + 1;
console.log("pages read", JSON.stringify(reads));
const lags = existsSync(join(runtimeDir(), "exocortex.log")) ? [...readFileSync(join(runtimeDir(), "exocortex.log"), "utf8").matchAll(/event_loop_lag \{"lagMs":([\d.]+)/g)].map(m => +m[1]!) : [];
put("daemon-logged freezes ms", lags);
await stopDaemon();
if (process.env.SYSCALLS) writeFileSync(process.env.BENCH_OUT!.replace(/json$/, "strace"), readFileSync(join(config, "strace")));
if (process.env.PROF) for (const f of new Bun.Glob("*.cpuprofile").scanSync(join(config, "prof"))) writeFileSync(process.env.BENCH_OUT!.replace(/json$/, "cpuprofile"), readFileSync(join(config, "prof", f)));
writeFileSync(process.env.BENCH_OUT!.replace(/json$/, "err"), readFileSync(join(config, "daemon.err")));
writeFileSync(process.env.BENCH_OUT!.replace(/json$/, "log"), readFileSync(join(runtimeDir(), "exocortex.log")));
writeFileSync(process.env.BENCH_OUT!, JSON.stringify({ label: process.env.BENCH_LABEL, repo, at: new Date().toISOString(), load: loadavg(), results }, null, 1));
process.exit(0);
