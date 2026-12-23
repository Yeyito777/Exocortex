// Runs inside the sandbox made by ./run (through ./run-tui): a real TUI in a pty. See docs/perfbench.md.
import net from "node:net";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { TerminalScreen } from "../../../tui/src/testhelpers/terminalscreen";

const repo = process.env.BENCH_REPO!;
const only = (process.env.BENCH_ONLY ?? "").split(",").filter(Boolean);
const want = (group: string) => !only.length || only.includes(group);
const config = process.env.EXOCORTEX_CONFIG_DIR!;
const OUT = process.env.BENCH_OUT!;
const { socketPath, runtimeDir, storageDir } = await import(join(repo, "shared/src/paths.ts"));
const COLS = 211, ROWS = 45;
const results: Record<string, { n: number; p50: number; p95: number; max: number }> = {};
const put = (name: string, values: number[]) => {
  if (!values.length) return;
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number) => +v[Math.min(v.length - 1, Math.floor(v.length * q))]!.toFixed(2);
  results[name] = { n: v.length, p50: at(.5), p95: at(.95), max: at(1) };
  console.log(name.padEnd(52), `p50 ${String(at(.5)).padStart(9)}  p95 ${String(at(.95)).padStart(9)}  max ${String(at(1)).padStart(9)}  n=${v.length}`);
};

// ── Fixture: the benchmarked chats come first in the sidebar, under titles the screen can be searched for ──
const db = new Database(process.env.BENCH_DB!);
const has = "deleted_at IS NULL AND EXISTS (SELECT 1 FROM display_entries d WHERE d.conversation_id=conversations.id)";
const ids = (sql: string) => (db.query(sql).all() as Array<{ id: string }>).map(r => r.id);
const huge = ids(`SELECT id FROM conversations WHERE ${has} ORDER BY content_bytes DESC LIMIT 5`);
const typical = ids(`SELECT id FROM conversations WHERE ${has} AND message_count BETWEEN 20 AND 4000 ORDER BY updated_at DESC LIMIT 60`).filter(id => !huge.includes(id)).slice(0, 24);
const longest = ids(`SELECT id FROM conversations WHERE id IN (${typical.map(id => `'${id}'`).join()}) ORDER BY content_bytes DESC LIMIT 1`)[0]!;
const title = (index: number) => `BENCH${String(index).padStart(3, "0")}`;
db.run("UPDATE conversations SET pinned=0 WHERE pinned=1"); db.run("UPDATE folders SET pinned=0 WHERE pinned=1");
[...typical, ...huge].forEach((id, i) => db.run("UPDATE conversations SET pinned=1, folder_id=NULL, sort_order=?, title=? WHERE id=?", [-1e12 + i, title(i), id]));
db.close();
const titleOf = (id: string) => title([...typical, ...huge].indexOf(id));

// ── Fake model: a prompt starting with "talk N" gets N words of markdown, "work N" N tool rounds ──
const WORDS = "The **quick** brown fox reads `config.json`, then writes a [link](https://example.com) and some plain words to fill the line ".split(" ");
Bun.serve({
  port: 47611, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "nousresearch/hermes-4-70b", context_length: 131072, supported_parameters: ["tools", "reasoning"], top_provider: { max_completion_tokens: 8192 }, architecture: { input_modalities: ["text"] } }] });
    if (!path.endsWith("/chat/completions")) return Response.json({ data: { label: "fake" } });
    const body = await req.json() as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
    const users = body.messages.filter(m => m.role === "user");
    const [, kind, count] = /(talk|work) (\d+)/.exec(JSON.stringify(users.at(-1)?.content ?? "")) ?? ["", "talk", "5"];
    const round = body.messages.slice(body.messages.lastIndexOf(users.at(-1)!)).filter(m => m.role === "tool").length;
    const tool = body.tools?.map(t => t.function.name).find(n => ["bash", "Bash", "exec_command"].includes(n));
    const more = kind === "work" && !!tool && round < Number(count);
    const words = kind === "talk" ? Number(count) : 20;
    return new Response(new ReadableStream({
      async start(c) {
        const send = (o: unknown) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(o)}\n\n`));
        for (let i = 0; i < words; i++) {
          const code = i % 200 > 150;
          const gap = i % 200 === 150 ? "\n\n```ts\n" : i % 200 === 199 ? "\n```\n\n" : i % 60 === 59 ? "\n\n" : code && i % 8 === 0 ? "\n" : " ";
          send({ choices: [{ delta: { content: (code ? `const v${i} = ${i};` : WORDS[i % WORDS.length]) + gap } }] });
          await Bun.sleep(8);
        }
        if (more) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, function: { name: tool, arguments: JSON.stringify({ [tool === "exec_command" ? "cmd" : "command"]: "seq 1 300" }) } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: more ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1000, completion_tokens: words } });
        c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  },
});

// ── Daemon and a plain client for it ──
const daemon = Bun.spawn(["bun", "run", join(repo, "daemon/src/main.ts"), "--instance", "bench"], { cwd: join(repo, "daemon"), stdout: Bun.file(join(config, "daemon.out")), stderr: Bun.file(join(config, "daemon.err")) });
async function connect(): Promise<net.Socket> {
  for (;;) {
    if (daemon.exitCode !== null) throw new Error(`daemon exited: ${readFileSync(join(config, "daemon.err"), "utf8").slice(-2000)}`);
    const socket = existsSync(socketPath()) ? await new Promise<net.Socket | null>(resolve => { const s = net.connect(socketPath(), () => resolve(s)); s.once("error", () => resolve(null)); }) : null;
    if (socket) return socket;
    await Bun.sleep(20);
  }
}
const client = await connect();
const listeners = new Set<(event: any) => void>();
{
  let rest = "";
  client.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n"); rest = lines.pop()!;
    for (const line of lines) if (line) { const event = JSON.parse(line); for (const l of [...listeners]) l(event); }
  });
}
let seq = 0;
const heard = (match: (e: any) => boolean, ms = 60_000) => new Promise<any>((resolve, reject) => {
  const timer = setTimeout(() => { listeners.delete(on); reject(new Error("timed out waiting for the daemon")); }, ms);
  const on = (e: any) => { if (match(e)) { listeners.delete(on); clearTimeout(timer); resolve(e); } };
  listeners.add(on);
});
const ask = async (command: Record<string, unknown>) => {
  const reqId = `bench_${++seq}`;
  const answer = heard(e => e.reqId === reqId);
  client.write(`${JSON.stringify({ ...command, reqId })}\n`);
  const event = await answer;
  if (event.type === "error") throw new Error(`${command.type}: ${event.message}`);
  return event;
};
const fresh = async (name: string) => {
  const convId = `${Date.now()}-${(seq++).toString(36).padStart(6, "b")}`;
  await ask({ type: "new_conversation", convId, provider: "openrouter", model: "nousresearch/hermes-4-70b", title: name });
  client.write(`${JSON.stringify({ type: "subscribe", convId })}\n`);
  return convId;
};
const say = (convId: string, text: string) => {
  const done = heard(e => e.type === "message_complete" && e.convId === convId, 180_000);
  return { sent: ask({ type: "send_message", convId, text, startedAt: Date.now(), acceptAck: true }), done };
};

// ── The TUI, seen from its terminal: every frame with the time its last byte arrived ──
const END = "\x1b[?2026l";
const env = { ...process.env, ...(process.env.STALLS ? { EXOCORTEX_PROFILE_STALLS: OUT.replace(/json$/, "stalls.json") } : {}) };
class Tui {
  screen = new TerminalScreen(ROWS, COLS);
  private chunks: Array<{ at: number; text: string }> = [];
  private pending = "";
  private readonly decoder = new TextDecoder();
  lastOutput = performance.now();
  bytes = 0;
  frames = 0;
  readonly startedAt = performance.now();
  readonly proc: ReturnType<typeof Bun.spawn>;
  constructor(profile = false) {
    this.proc = Bun.spawn(["bun", ...(profile ? ["--cpu-prof", "--cpu-prof-md", `--cpu-prof-dir=${config}/prof`] : []), "run", join(repo, "tui/src/launch.ts")], {
      cwd: repo, env: { ...env, TERM: "xterm-256color" }, stderr: Bun.file(join(config, "tui.err")),
      terminal: { cols: COLS, rows: ROWS, data: (_t: unknown, data: Uint8Array) => {
        const at = performance.now();
        this.lastOutput = at; this.bytes += data.length;
        const text = this.decoder.decode(data, { stream: true });
        this.chunks.push({ at, text }); this.frames += text.split(END).length - 1;
        // Same answers as a terminal without images, so startup never waits for one.
        if (text.includes("\x1b[c")) this.write("\x1b[?62;22c");
      } },
    } as never);
  }
  write(bytes: string): number { const at = performance.now(); (this.proc as any).terminal.write(bytes); return at; }
  /** Draw what arrived, one frame at a time, until `seen`; returns when that frame's last byte arrived. */
  private take(seen: (screen: TerminalScreen) => boolean): number | null {
    while (this.chunks.length) {
      const { at, text } = this.chunks.shift()!;
      this.pending += text;
      for (let end = this.pending.indexOf(END); end >= 0; end = this.pending.indexOf(END)) {
        this.screen.feed(this.pending.slice(0, end + END.length)); this.pending = this.pending.slice(end + END.length);
        if (seen(this.screen)) { if (this.pending) this.chunks.unshift({ at, text: "" }); return at; }
      }
    }
    return null;
  }
  /** When the first frame satisfying `seen` had arrived. */
  async until(seen: (screen: TerminalScreen) => boolean, ms = 10_000, what = "a frame"): Promise<number> {
    const deadline = performance.now() + ms;
    for (;;) {
      const at = this.take(seen);
      if (at !== null) return at;
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(3);
    }
  }
  /** Wait for a quiet terminal and draw everything; returns when the last byte arrived. */
  async quiet(ms = 120, cap = 5_000): Promise<number> {
    const deadline = performance.now() + cap;
    while (performance.now() - this.lastOutput < ms && performance.now() < deadline) await Bun.sleep(5);
    this.take(() => false);
    return this.lastOutput;
  }
  rows(): string[] { return this.screen.plainRows(); }
  cpu(): number { const f = readFileSync(`/proc/${this.proc.pid}/stat`, "utf8").split(") ")[1]!.split(" "); return (+f[11]! + +f[12]!) * 10; }
  rss(): number { return +(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${this.proc.pid}/status`, "utf8"))![1]!) / 1024; }
  async stop() { this.proc.kill("SIGTERM"); await this.proc.exited; }
}
const click = (tui: Tui, name: string) => {
  const row = tui.rows().findIndex(line => line.slice(0, 40).includes(name));
  if (row < 0) throw new Error(`${name} is not in the sidebar`);
  return tui.write(`\x1b[<0;12;${row + 1}M\x1b[<0;12;${row + 1}m`);
};
/** The chat with this title is open with its messages drawn. */
const shows = (name: string) => (screen: TerminalScreen) => {
  const rows = screen.plainRows();
  return rows[0]!.slice(33).includes(name) && !rows.some(row => row.includes("Loading conversation"));
};
const saveState = (convId: string | null) => {
  mkdirSync(storageDir(), { recursive: true });
  writeFileSync(join(storageDir(), "tui-state.json"), JSON.stringify({ version: 2, focusedConversationId: convId, sidebar: { open: true, currentFolderId: null, selectedItem: convId ? { type: "conversation", id: convId } : null, scrollOffset: 0 }, conversationScrollPositions: {} }));
};
const dump = (tui: Tui, name: string) => { if (process.env.DUMP) appendFileSync(OUT.replace(/json$/, "screens.txt"), `── ${name}\n${tui.rows().map(r => r.trimEnd()).join("\n")}\n`); };

if (want("start")) {
  const first: number[] = [], usable: number[] = [];
  for (let i = 0; i < 4; i++) {
    saveState(typical[i]!);
    const tui = new Tui();
    const frame = await tui.until(() => true, 20_000, "the first frame");
    const ready = await tui.until(screen => shows(titleOf(typical[i]!))(screen) && screen.plainRows().some(row => row.slice(0, 40).includes(title(1))), 20_000, "the first chat and sidebar");
    await tui.quiet();
    if (i) { first.push(frame - tui.startedAt); usable.push(ready - tui.startedAt); }
    dump(tui, "start");
    await tui.stop();
  }
  put("start · first frame ms", first); put("start · chat and sidebar ms", usable);
}
saveState(typical[0]!);
const live = want("type") || want("stream") || want("agents") ? await fresh("BENCHLIVE") : null;
if (live) client.write(`${JSON.stringify({ type: "pin_conversation", convId: live, pinned: true })}\n`);
const tui = new Tui(!!process.env.PROF);
await tui.until(shows(titleOf(typical[0]!)), 20_000, "startup"); await tui.quiet(500);
const cpuOf = async (name: string, n: number, run: () => Promise<void>) => { const c = tui.cpu(), b = tui.bytes; await run(); put(`${name} · CPU ms each`, [(tui.cpu() - c) / n]); put(`${name} · KB each`, [(tui.bytes - b) / 1024 / n]); };

/** One group failing must not lose the others' numbers. */
const group = async (name: string, run: () => Promise<void>) => {
  if (!want(name)) return;
  try { await run(); } catch (error) { failed.push(`${name}: ${(error as Error).message}`); console.error(`FAILED ${failed.at(-1)}`); dump(tui, `FAILED ${name}`); }
};
const failed: string[] = [];

await group("switch", async () => {
  for (const [kind, set] of [["typical", typical.slice(1)], ["huge", huge]] as const) for (const pass of ["first", "again"]) {
    const paint: number[] = [], settled: number[] = [];
    await cpuOf(`switch ${kind} ${pass}`, set.length, async () => {
      for (const id of set) {
        const pressed = click(tui, titleOf(id));
        paint.push(await tui.until(shows(titleOf(id)), 10_000, `the switch to ${titleOf(id)}`) - pressed);
        settled.push(await tui.quiet() - pressed);
        dump(tui, `switch ${titleOf(id)}`);
      }
    });
    put(`switch ${kind} ${pass} · press to paint ms`, paint); put(`switch ${kind} ${pass} · press to settled ms`, settled);
  }
});
/** What a press is meant to change: the marked sidebar rows (open and selected), or the chat's text. */
const selected = (screen: TerminalScreen) => screen.plainRows().map((row, at) => row.startsWith("▸") || at === 4 || at === 30 ? at + row.slice(0, 27) : "").join("");
const chat = (screen: TerminalScreen) => screen.plainRows().slice(1, -6).map(row => row.slice(28)).join("\n");
/** Press a key repeatedly at a fixed pace; each press is timed to the frame that shows its effect. */
const presses = async (name: string, look: (screen: TerminalScreen) => string, key: (i: number) => string, n: number, paceMs: number) => {
  const times: number[] = [];
  await cpuOf(name, n, async () => {
    for (let i = 0; i < n; i++) {
      await tui.quiet(0);
      const next = performance.now() + paceMs, before = look(tui.screen);
      const pressed = tui.write(key(i));
      const at = await tui.until(screen => look(screen) !== before, 2_000).catch(() => null);
      if (at === null) break; // The end of the list or the chat.
      times.push(at - pressed);
      await Bun.sleep(Math.max(0, next - performance.now()));
    }
  });
  if (times.length < n) console.error(`${name}: only ${times.length} of ${n} presses had an effect`);
  put(`${name} · press to frame ms`, times);
  await tui.quiet();
};
await group("sidebar", async () => {
  click(tui, title(0)); await tui.until(shows(title(0))); await tui.quiet();
  const before = selected(tui.screen);
  tui.write("j"); await tui.quiet();
  if (selected(tui.screen) === before) { tui.write("\n"); await tui.quiet(); } // The click left the focus in the chat.
  for (const place of ["top level", "big folder"]) {
    if (place === "big folder") { click(tui, "subagents/"); await tui.quiet(300); }
    await presses(`sidebar down, ${place}`, selected, () => "j", 25, 33);
    await presses(`sidebar up, ${place}`, selected, () => "k", 20, 33);
    if (place === "big folder") {
      await presses(`sidebar half page down, ${place}`, selected, () => "\x04", 60, 50);
      await presses(`sidebar half page up, ${place}`, selected, () => "\x15", 60, 50);
    }
    dump(tui, `sidebar ${place}`);
  }
  tui.write("\x02".repeat(6)); await tui.quiet(300);
  click(tui, "subagents/"); await tui.quiet(300); // Closed again.
});
await group("scroll", async () => { for (const [name, id] of [["typical", longest], ["huge", huge[0]!]] as const) {
  click(tui, titleOf(id)); await tui.until(shows(titleOf(id))); await tui.quiet();
  await presses(`wheel up ${name}`, chat, () => "\x1b[<64;120;20M", 150, 25);
  await presses(`wheel down ${name}`, chat, () => "\x1b[<65;120;20M", 100, 25);
  await presses(`fast wheel up ${name}`, chat, () => "\x1b[<64;120;20M".repeat(8), 100, 25);
  dump(tui, `scrolled ${name}`);
} });
await group("views", async () => { for (const [name, set] of [["typical", typical.slice(1, 9)], ["huge", huge]] as const) {
  const times: Record<string, number[]> = {};
  for (const id of set) {
    click(tui, titleOf(id)); await tui.until(shows(titleOf(id))); await tui.quiet();
    // Each twice, there and back. A chat with nothing hidden doesn't change.
    for (const [view, key] of [["Ctrl+O", "\x0f"], ["Ctrl+I", "\x1b[105;5u"]] as const) for (const way of ["on", "off"]) {
      const before = chat(tui.screen), pressed = tui.write(key);
      const at = await tui.until(screen => chat(screen) !== before, 600).catch(() => null);
      if (at !== null) (times[`${view} ${way}, ${name}`] ??= []).push(at - pressed);
      await tui.quiet();
    }
  }
  for (const [view, list] of Object.entries(times)) put(`${view} · press to frame ms`, list);
} });
const inPrompt = (text: string) => (screen: TerminalScreen) => screen.plainRows().slice(-24).some(row => row.slice(28).includes(text));
/** Type at the prompt's end, timing each character to the frame that shows it. */
const typing = async (name: string, n: number, paceMs: number) => {
  const times: number[] = []; let text = " ";
  tui.write(text);
  await cpuOf(name, n, async () => {
    for (let i = 0; i < n; i++) {
      const next = performance.now() + paceMs;
      // Five-letter words that never repeat: only the frame with this key can show the tail.
      text += i % 6 === 5 ? " " : "abcdefghij"[Number(String((12_345 + Math.floor(i / 6) * 7_919) % 100_000).padStart(5, "0")[i % 6])]!;
      const tail = text.slice(-18).trim();
      const pressed = tui.write(text.at(-1)!);
      if (i > 5 && !text.endsWith(" ")) times.push(await tui.until(inPrompt(tail), 5_000, `"${tail}" in the prompt`) - pressed);
      if (times.at(-1)! < 0) throw new Error(`"${tail}" was in the prompt before its key`);
      await Bun.sleep(Math.max(0, next - performance.now()));
    }
  });
  put(`${name} · key to glyph ms`, times);
  // Gone again before the next case types the same letters.
  const typed = text.slice(1, 19).trim();
  tui.write("\x7f".repeat(n + 1)); await tui.until(screen => !inPrompt(typed)(screen), 10_000, "an empty prompt");
};
/** What drawing costs while something streams, with nobody typing. */
const watching = async (name: string, ms: number) => {
  await tui.quiet(0);
  const cpu = tui.cpu(), bytes = tui.bytes, frames = tui.frames, at = performance.now();
  await Bun.sleep(ms); await tui.quiet(0);
  const seconds = (performance.now() - at) / 1000, drawn = tui.frames - frames;
  put(`${name} · CPU ms per frame`, [(tui.cpu() - cpu) / drawn]); put(`${name} · CPU ms per second`, [(tui.cpu() - cpu) / seconds]);
  put(`${name} · frames per second`, [drawn / seconds]); put(`${name} · KB per frame`, [(tui.bytes - bytes) / 1024 / drawn]);
};
await group("type", async () => {
  click(tui, "BENCHLIVE"); await tui.until(shows("BENCHLIVE")); await tui.quiet();
  tui.write("i"); await Bun.sleep(100); tui.write("\x7f"); await Bun.sleep(100);
  await typing("type", 80, 60);
  const long = Array.from({ length: 300 }, (_, i) => `line ${i}: ${WORDS.slice(0, 12 + i % 9).join(" ")}`).join("\n");
  tui.write(`\x1b[200~${long}\n\x1b[201~`); await tui.quiet(300);
  await typing("type in a 300-line prompt", 80, 60);
  dump(tui, "long prompt");
  tui.write("\x1b"); await Bun.sleep(100); tui.write("Vggdi"); await tui.quiet(300);
  const { sent, done } = say(live!, "talk 1500"); await sent; await Bun.sleep(1500);
  await typing("type while a reply streams", 60, 60);
  await watching("a reply streams", 4_000);
  dump(tui, "typing");
  await done; await tui.quiet();
});
/** Chat shows a running reply as one Working row; under Ctrl+I its text is drawn as it comes, until it fills the screen (the view then stays at its start). */
await group("stream", async () => {
  click(tui, "BENCHLIVE"); await tui.until(shows("BENCHLIVE")); await tui.quiet();
  tui.write("\x1b[105;5u"); await tui.quiet(300);
  tui.write("i"); await Bun.sleep(100); tui.write("\x7f"); await Bun.sleep(100);
  const { sent, done } = say(live!, "talk 1500"); await sent;
  const text = (screen: TerminalScreen) => chat(screen).split("\n").filter(row => !row.includes("Working")).join("\n");
  const gaps: number[] = [];
  for (let shown = text(tui.screen), last = 0;;) {
    const at = await tui.until(screen => text(screen) !== shown, last ? 1_000 : 5_000).catch(() => null);
    if (at === null) break;
    if (last) gaps.push(at - last);
    last = at; shown = text(tui.screen);
  }
  put("a reply's text streams · ms between frames with new text", gaps);
  await watching("a reply streams below the screen", 3_000);
  await typing("type while a reply streams below the screen", 40, 60);
  dump(tui, "stream");
  await done; await tui.quiet();
  tui.write("\x1b[105;5u"); await tui.quiet(300);
});
/** Switches to split into stages once the logs are complete (epoch ms). */
const busySwitches: Array<{ pass: string; id: string; pressed: number; painted: number }> = [];
await group("agents", async () => {
  click(tui, "BENCHLIVE"); await tui.until(shows("BENCHLIVE")); await tui.quiet();
  tui.write("i"); await Bun.sleep(100); tui.write("\x7f"); await Bun.sleep(100);
  const agents = await Promise.all(Array.from({ length: 10 }, (_, i) => fresh(`agent ${i}`)));
  const turns = [say(live!, "talk 9000"), ...agents.map(id => say(id, "work 200"))];
  for (const turn of turns) turn.done.catch(() => {}); // Still running when the group ends.
  await Promise.all(turns.map(t => t.sent)); await Bun.sleep(1000);
  await typing("type while 10 agents work", 80, 60);
  await watching("10 agents work", 3_000);
  for (const pass of ["first", "again"]) {
    const paint: number[] = [];
    for (const id of [...typical.slice(1), ...huge]) {
      const pressed = click(tui, titleOf(id)), painted = await tui.until(shows(titleOf(id)));
      paint.push(painted - pressed); busySwitches.push({ pass, id, pressed: performance.timeOrigin + pressed, painted: performance.timeOrigin + painted });
      await Bun.sleep(150);
    }
    put(`switch while 10 agents work, ${pass} · press to paint ms`, paint);
  }
});
/** The same chats opened for the first time in a TUI just started and in one that has opened 20 others. */
if (only.includes("warm")) await group("warm", async () => {
  const measured = typical.slice(16), others = [...typical.slice(1, 16), ...huge], times: Record<string, number[]> = {};
  const round = async (kind: string | null, before: string[]) => {
    saveState(typical[0]!);
    const tui = new Tui(), opened = new Map<string, number>();
    await tui.until(shows(titleOf(typical[0]!)), 20_000, "startup"); await tui.quiet(500);
    for (const id of [...before, ...measured]) {
      const note = (what: string, ms: number) => { if (kind && measured.includes(id)) (times[`${what}, ${kind}`] ??= []).push(ms); };
      const pressed = click(tui, titleOf(id));
      note("open · press to paint ms", await tui.until(shows(titleOf(id))) - pressed); opened.set(id, performance.timeOrigin + pressed);
      await tui.quiet();
      for (const way of ["on", "off"]) {
        const was = chat(tui.screen), at = tui.write("\x1b[105;5u");
        const shown = await tui.until(screen => chat(screen) !== was, 600).catch(() => null);
        if (shown !== null) note(`Ctrl+I ${way} · press to frame ms`, shown - at);
        await tui.quiet();
      }
    }
    await tui.stop();
    for (const line of kind ? readFileSync(join(runtimeDir(), "exocortex-tui.log"), "utf8").split("\n") : []) {
      const [, at, json] = /^\[([^\]]+)\].*perf: conversation_open tui_applied (\{.*\})/.exec(line) ?? [];
      const open = at ? JSON.parse(json!) : null, pressed = measured.includes(open?.convId) ? opened.get(open.convId) : undefined;
      if (pressed && Date.parse(at!) >= pressed - 2) (times[`open · apply and draw ms, ${kind}`] ??= []).push(open.totalMs);
    }
  };
  await round(null, []); // The daemon reads the measured chats for the first time.
  for (let i = 0; i < 2; i++) { await round("just started", []); await round("after 20 others", others); }
  for (const [name, list] of Object.entries(times).sort(([a], [b]) => a.localeCompare(b))) put(name, list);
});
put("memory · TUI MB", [tui.rss()]);
await tui.stop();
const log = join(runtimeDir(), "exocortex-tui.log");
if (existsSync(log)) writeFileSync(OUT.replace(/json$/, "tui.log"), readFileSync(log));
const daemonLog = readFileSync(join(runtimeDir(), "exocortex.log"), "utf8");
writeFileSync(OUT.replace(/json$/, "log"), daemonLog);
if (busySwitches.length) {
  // Where a switch's time went, from both processes' logs (one clock): the request that belongs to it is the first after its press.
  const events = `${existsSync(log) ? readFileSync(log, "utf8") : ""}\n${daemonLog}`.split("\n").flatMap(line => {
    const [, at, name, json] = /^\[([^\]]+)\].*perf: (?:conversation_open )?(tui_request|daemon_complete|tui_received|tui_applied|event_loop_lag) (\{.*\})/.exec(line) ?? [];
    return at ? [{ at: Date.parse(at), name: name!, data: JSON.parse(json!) }] : [];
  });
  const stages = ["key to request", "waits for the daemon", "daemon answers", "answer to TUI", "apply and draw"];
  const split = busySwitches.flatMap(({ pass, id, pressed, painted }) => {
    const request = events.find(e => e.name === "tui_request" && e.data.convId === id && e.at >= pressed - 2);
    const of = (name: string) => events.find(e => e.name === name && e.data.reqId === request?.data.reqId);
    const answered = of("daemon_complete"), received = of("tui_received"), applied = of("tui_applied");
    if (!request || !answered || !received) return [];
    const got = request.at + received.data.elapsedMs, sent = request.at + answered.data.queueDelayMs + answered.data.durationMs;
    // Painted before the answer came: from the copy in memory.
    const ms = [request.at - pressed, answered.data.queueDelayMs, answered.data.durationMs, got - sent, applied?.data.totalMs ?? 0];
    const freezes = events.filter(e => e.name === "event_loop_lag" && e.at > pressed && e.at - e.data.lagMs - 1_000 < painted).flatMap(e => e.data.freezes);
    return [{ pass, id, total: painted - pressed, fromCopy: painted < got, ms, answered: answered.data, freezes }];
  });
  for (const pass of ["first", "again"]) stages.forEach((stage, i) => put(`  ${pass}, ${stage} ms`, split.filter(s => s.pass === pass).map(s => Math.max(0, s.ms[i]!))));
  console.log(`  painted from the copy in memory: ${split.filter(s => s.fromCopy).length} of ${split.length}. The slowest, stage by stage (${stages.join(" / ")}):`);
  for (const s of split.toSorted((a, b) => b.total - a.total).slice(0, 8)) console.log(`  ${titleOf(s.id)} ${s.pass}${s.fromCopy ? " (copy)" : ""}: ${s.total.toFixed(0)} = ${s.ms.map(ms => ms.toFixed(0)).join(" / ")}; page read ${s.answered.snapshot.displayPageReadMs.toFixed(0)}, page hit ${s.answered.snapshot.displayPageHit}; freezes near it: ${s.freezes.map((f: { job: string; ms: number; running: number; waitingForCpu: number; blocked: number; parts?: object }) => `${f.job} ${f.ms} (running ${f.running}, waiting for a CPU ${f.waitingForCpu}, blocked ${f.blocked}) ${JSON.stringify(f.parts ?? {})}`).join("; ") || "none"}`);
}
if (process.env.STALLS) {
  const { stalls, spans } = JSON.parse(readFileSync(OUT.replace(/json$/, "stalls.json"), "utf8")) as { stalls: Array<{ ms: number; at: number; labels: string[] }>; spans: Array<{ ms: number; label: string }> };
  put("TUI blocked 16 ms or more", stalls.filter(s => s.at > 0).map(s => s.ms));
  const by = Map.groupBy(spans, s => s.label);
  for (const [label, list] of by) put(`span ${label} (8 ms or more)`, list.map(s => s.ms));
}
if (process.env.PROF) for (const f of new Bun.Glob("*.md").scanSync(join(config, "prof"))) writeFileSync(OUT.replace(/json$/, "prof.md"), readFileSync(join(config, "prof", f)));
if (failed.length) console.error(`${failed.length} groups failed`);
writeFileSync(OUT, JSON.stringify({ label: process.env.BENCH_LABEL, repo, at: new Date().toISOString(), load: loadavg(), results }, null, 1));
daemon.kill("SIGTERM"); await daemon.exited;
process.exit(failed.length ? 1 : 0);
