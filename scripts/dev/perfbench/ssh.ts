#!/usr/bin/env bun
/**
 * The TUI over the simulated SSH link, run by ./tui-ssh: switching chats (first
 * open, again, left scrolled up, after a restart), start to usable, and typing
 * while the TUI starts. REPOS=a,b does each checkout in turn, its own daemon
 * and TUI on the same database. ROWS names the sidebar rows clicked (default
 * 4-9) and FOCUS the chat opened at the start. Prints times only, no chat text.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const config = process.env.EXOCORTEX_CONFIG_DIR!;
const { dataDir, runtimeDir, socketPath } = await import(join(process.env.BENCH_REPO!, "shared/src/paths.ts")) as typeof import("../../../shared/src/paths");
const repos = (process.env.REPOS ?? process.env.BENCH_REPO!).split(",");
const rows = (process.env.ROWS ?? "4,5,6,7,8,9").split(",").map(Number);
const [first, last] = [rows[0]!, rows.at(-1)!];

const at = (bytes: string, ms: number) => `${Buffer.from(bytes).toString("hex")}@${ms}`;
const click = (row: number, ms: number) => at(`\x1b[<0;10;${row}M\x1b[<0;10;${row}m`, ms);
const scrollUp = (ms: number) => Array.from({ length: 80 }, (_, i) => at("\x1b[<64;100;20M", ms + i * 12));
const type = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / 60) }, (_, i) => at("a", from + i * 60));

const clicks = [...rows, ...rows].map((row, i) => click(row, 2_500 + i * 650));
const after = 2_600 + clicks.length * 650;
const switches = [...clicks, click(first, after), ...scrollUp(after + 700), ...scrollUp(after + 1_800),
  ...[last, first, last, first].map((row, i) => click(row, after + 3_000 + i * 700))];
const focus = process.env.FOCUS ? ["--focus", process.env.FOCUS] : [];
const screen = ["--st", "--cols", "230", "--rows", "60"];

/** The daemon answers: opening a large database can take it a while. */
async function ready(): Promise<void> {
  const deadline = Date.now() + 100_000;
  while (!existsSync(socketPath())) {
    if (Date.now() > deadline) throw new Error(`no daemon: ${readFileSync(join(config, "daemon.err"), "utf8").slice(-1_500)}`);
    await Bun.sleep(20);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the daemon does not answer")), deadline - Date.now());
    let received = "";
    void Bun.connect({ unix: socketPath(), socket: {
      open(socket) { socket.write('{"type":"ping","reqId":"ready","updateStatusOnly":true}\n'); },
      data(socket, data) {
        received += data;
        if (received.includes('"ready"')) { clearTimeout(timer); socket.end(); resolve(); }
      },
      error(_socket, error) { reject(error); },
    } });
  });
}

const times = new Map<string, number[]>();
const add = (name: string, ms: number) => times.set(name, [...times.get(name) ?? [], ms]);

/** Run one of the TUI scripts and collect what it and the TUI's log say. */
async function run(repo: string, group: string, script: string, args: string[]): Promise<void> {
  const log = join(runtimeDir(), "exocortex-tui.log");
  writeFileSync(log, "");
  const child = Bun.spawn(["bun", join(repo, "scripts/dev", script), "--ssh", ...args], { cwd: repo, stdout: "pipe", stderr: "inherit" });
  const output = await new Response(child.stdout).text();
  if (process.env.VERBOSE) console.log(output);
  for (const [, longest] of output.matchAll(/ms blocked in .*max ([\d.]+) ms/g)) add(`${group}: longest freeze`, Number(longest));
  for (const [, frames] of output.matchAll(/first frame with: (.*)/g)) {
    for (const [, part, ms] of frames!.matchAll(/(\w+) ([\d.]+)/g)) {
      if (["conversation", "sidebar", "sidebarComplete"].includes(part!)) add(`${group}: ${part}`, Number(ms));
    }
  }
  for (const [, json] of readFileSync(log, "utf8").matchAll(/conversation_switch (\{.*?\})/g)) {
    const { copy, paintMs } = JSON.parse(json!) as { copy: string; paintMs: number };
    add(`${group}: open, copy ${copy}`, paintMs);
  }
}

mkdirSync(runtimeDir(), { recursive: true });
for (const repo of repos) {
  // Paths are per checkout: all share the sandbox's one database and runtime directory.
  for (const [own, shared] of [[join(config, "data/instances", basename(repo)), dataDir()], [join(config, "runtime", basename(repo)), runtimeDir()]]) {
    if (own !== shared && !existsSync(own!)) symlinkSync(shared!, own!);
  }
  rmSync(socketPath(), { force: true });
  rmSync(join(runtimeDir(), "ssh-view-cache"), { recursive: true, force: true });
  const daemon = Bun.spawn(["bun", "run", join(repo, "daemon/src/main.ts"), "--instance", "bench"],
    { cwd: join(repo, "daemon"), stdout: "ignore", stderr: Bun.file(join(config, "daemon.err")) });
  await ready();
  times.clear();
  await run(repo, "switch", "tui-stall-profile.ts", [...screen, "--seconds", String(Math.ceil(after / 1000) + 7), "--runs", "2", "--keys", switches.join(",")]);
  await run(repo, "start", "tui-startup-timeline.ts", ["--handshake-rtts", "6", "--runs", "3", ...focus]);
  await run(repo, "type", "tui-stall-profile.ts", [...screen, "--seconds", "6", "--runs", "3", ...focus, "--keys", type(900, 4_500).join(",")]);
  daemon.kill();
  await daemon.exited;
  console.log(`\n${basename(repo)}`);
  for (const [name, values] of times) {
    values.sort((a, b) => a - b);
    const pick = (share: number) => values[Math.min(values.length - 1, Math.floor(values.length * share))]!.toFixed(0).padStart(6);
    console.log(`  ${name.padEnd(30)} n=${String(values.length).padStart(3)}  p50 ${pick(0.5)}  p90 ${pick(0.9)}  max ${pick(1)} ms`);
  }
}
process.exit(0);
