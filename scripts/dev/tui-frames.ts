#!/usr/bin/env bun
/**
 * Replay what a TUI wrote to its terminal frame by frame: each synchronized
 * update (ESC[?2026h … ESC[?2026l) is one frame, timed by when its last byte
 * arrived. Input comes from scripts/dev/tui-stall-profile.ts --st
 * --save-output OUT --output-timing TIMING.
 *
 *   bun scripts/dev/tui-frames.ts OUT TIMING [--cols 200] [--rows 50] [--from MS] [--to MS]
 *     [--lines A-B] [--grep TEXT]
 *
 * Prints every frame in the window as plain screen rows (--lines picks rows,
 * 1-based); --grep prints only frames whose screen contains TEXT.
 */
import { readFileSync } from "node:fs";
import { TerminalScreen } from "../../tui/src/testhelpers/terminalscreen";

const args = process.argv.slice(2);
const option = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const [outPath, timingPath] = args;
if (!outPath || !timingPath) {
  console.error("usage: tui-frames.ts OUT TIMING [--cols N] [--rows N] [--from MS] [--to MS] [--lines A-B] [--grep TEXT]");
  process.exit(2);
}
const cols = Number(option("--cols") ?? 200);
const rows = Number(option("--rows") ?? 50);
const from = Number(option("--from") ?? 0);
const to = Number(option("--to") ?? Infinity);
const [firstLine, lastLine] = (option("--lines") ?? `1-${rows}`).split("-").map(Number);
const grep = option("--grep");

const bytes = readFileSync(outPath).toString("latin1");
const timing = readFileSync(timingPath, "utf8").trim().split("\n").map(line => line.split(" ").map(Number) as [number, number]);
/** When the byte at `offset` arrived. */
const arrival = (offset: number): number => {
  let at = 0;
  for (const [ms, start] of timing) {
    if (start > offset) break;
    at = ms;
  }
  return at;
};

const screen = new TerminalScreen(rows, cols);
const END = "\x1b[?2026l";
let cursor = 0;
let frame = 0;
for (let end = bytes.indexOf(END); end >= 0; end = bytes.indexOf(END, end + 1)) {
  const stop = end + END.length;
  // The terminal state is in UTF-8; bytes were read as latin1 to keep offsets.
  screen.feed(Buffer.from(bytes.slice(cursor, stop), "latin1").toString("utf8"));
  cursor = stop;
  frame++;
  const at = arrival(end);
  if (at < from || at > to) continue;
  const plain = screen.plainRows();
  if (grep && !plain.some(row => row.includes(grep))) continue;
  console.log(`── frame ${frame} at ${at} ms ${"─".repeat(40)}`);
  for (let row = firstLine; row <= lastLine; row++) console.log(`${String(row).padStart(3)} ${plain[row - 1]?.trimEnd() ?? ""}`);
}
