#!/usr/bin/env bun
/**
 * Text frames of each view on the owner's real path: the TUI of WT talking to
 * WT's daemon (private config CFG, see daemon.sh) through `--ssh fakehost`,
 * where `ssh` is WT's scripts/dev/ssh-wan-sim.ts (100 ms RTT, 20 Mbit/s), in a
 * pty that answers like his st (Kitty graphics, 20x10 cells, DECRQM 2032/2033)
 * and with kitty-protocol key bytes. Adapted from scripts/dev/tui-stall-profile.ts
 * (which writes tui-state.json into the checkout; this keeps it in CFG).
 *
 *   bun capture.ts --worktree WT --config CFG --focus CONV --out DIR --prefix before \
 *     --views 'default=;ctrl-o=1b5b3131313b3575;ctrl-i=1b5b3131313b3575+1b5b3130353b3575'
 *
 * Each view's keys are sent 300 ms apart, then it waits --settle ms (default
 * 3000) and records the screen. Writes DIR/PREFIX-NAME.txt per view, plus
 * DIR/PREFIX.out (raw terminal bytes), PREFIX.timing (ms offset per chunk, for
 * WT's scripts/dev/tui-frames.ts) and PREFIX.marks.json.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string, fallback?: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1]! : fallback; };
const worktree = resolve(option("--worktree")!);
const configDir = resolve(option("--config")!);
const focus = option("--focus")!;
const outDir = resolve(option("--out")!);
const prefix = option("--prefix")!;
const cols = Number(option("--cols", "200"));
const rows = Number(option("--rows", "50"));
const loadMs = Number(option("--load", "7000"));
const settleMs = Number(option("--settle", "3000"));
const rttMs = Number(option("--rtt-ms", "100"));
const views = option("--views")!.split(";").filter(Boolean).map(spec => {
  const [name, keys = ""] = spec.split("=");
  return { name: name!, keys: keys.split("+").filter(Boolean).map(hex => Buffer.from(hex, "hex")) };
});
const { TerminalScreen } = await import(join(worktree, "tui/src/testhelpers/terminalscreen.ts"));

mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `${prefix}.out`);
const timingFile = join(outDir, `${prefix}.timing`);
rmSync(outFile, { force: true });
rmSync(timingFile, { force: true });

// Start state: focused conversation, sidebar open, default view.
writeFileSync(join(configDir, "storage", "tui-state.json"), JSON.stringify({
  version: 2, focusedConversationId: focus,
  sidebar: { open: true, currentFolderId: null, selectedItem: { type: "conversation", id: focus }, scrollOffset: 0 },
  conversationScrollPositions: {},
}));
const configPath = join(configDir, "config.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
config.tui = { hideSensitiveInfo: true };
writeFileSync(configPath, JSON.stringify(config, null, 2));

const bin = join(configDir, "fake-ssh-bin");
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "ssh"), `#!/bin/sh\nexec bun ${JSON.stringify(join(worktree, "scripts/dev/ssh-wan-sim.ts"))} "$@"\n`);
chmodSync(join(bin, "ssh"), 0o755);

const shell = `stty cols ${cols} rows ${rows}; exec bun run src/launch.ts --ssh fakehost`;
const tui = Bun.spawn(["script", "-q", "-E", "never", "-c", shell, "/dev/null"], {
  cwd: join(worktree, "tui"),
  stdin: "pipe", stdout: "pipe", stderr: Bun.file(join(outDir, `${prefix}.stderr`)),
  // Clean environment: no inherited socket, account or key.
  env: {
    HOME: process.env.HOME!, USER: process.env.USER!, LANG: "C.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor",
    PATH: `${bin}:${process.env.PATH}`, EXOCORTEX_CONFIG_DIR: configDir, WAN_ONE_WAY_MS: String(rttMs / 2),
  },
});
const started = performance.now();
const now = () => Math.round(performance.now() - started);
let bytes = 0;
const write = (data: Buffer | string) => { tui.stdin.write(data); tui.stdin.flush(); };
void (async () => {
  let tail = "";
  for await (const chunk of tui.stdout as ReadableStream<Uint8Array>) {
    appendFileSync(outFile, chunk);
    appendFileSync(timingFile, `${now()} ${bytes}\n`);
    bytes += chunk.length;
    const text = tail + Buffer.from(chunk).toString("latin1");
    const seen = tail.length;
    tail = text.slice(-64);
    const asked = (query: string) => {
      for (let i = text.indexOf(query); i >= 0; i = text.indexOf(query, i + 1)) if (i + query.length > seen) return true;
      return false;
    };
    if (asked("\x1b_Ga=q")) write(`\x1b_Gi=${0x7ffffff0};OK\x1b\\`);
    if (asked("\x1b[16t")) write("\x1b[6;20;10t");
    if (asked("\x1b[?2032$p")) write("\x1b[?2032;1$y");
    if (asked("\x1b[?2033$p")) write("\x1b[?2033;1$y");
    if (asked("\x1b[c")) write("\x1b[?62;22c");
  }
})();

const marks: Array<{ name: string; at: number; byte: number }> = [];
await Bun.sleep(loadMs);
write("\x1b[I"); // st reports focus-in once the TUI enables focus events
for (const view of views) {
  for (const key of view.keys) { write(key); await Bun.sleep(300); }
  await Bun.sleep(settleMs);
  marks.push({ name: view.name, at: now(), byte: bytes });
}
writeFileSync(join(outDir, `${prefix}.marks.json`), JSON.stringify(marks, null, 2));

const children = Bun.spawnSync(["pgrep", "-P", String(tui.pid)]).stdout.toString().trim().split("\n").filter(Boolean);
for (const pid of children) try { process.kill(Number(pid), "SIGTERM"); } catch { /* gone */ }
const deadline = setTimeout(() => tui.kill("SIGKILL"), 5_000);
await tui.exited;
clearTimeout(deadline);

// Replay frame by frame; each view's screen is the state after the last
// complete synchronized update before its mark.
const raw = readFileSync(outFile).toString("latin1");
const screen = new TerminalScreen(rows, cols);
const END = "\x1b[?2026l";
let cursor = 0;
for (const mark of marks) {
  let end = raw.lastIndexOf(END, mark.byte);
  if (end >= cursor) {
    const stop = end + END.length;
    screen.feed(Buffer.from(raw.slice(cursor, stop), "latin1").toString("utf8"));
    cursor = stop;
  }
  const plain: string[] = screen.plainRows();
  writeFileSync(join(outDir, `${prefix}-${mark.name}.txt`), plain.map((row: string) => row.trimEnd()).join("\n") + "\n");
  console.log(`${prefix}-${mark.name}.txt at ${mark.at} ms`);
}
process.exit(0);
