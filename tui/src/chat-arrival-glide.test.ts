import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createInitialState, type RenderState } from "./state";
import { setScrollRegionsEnabled } from "./frame";
import { SmoothScroller, setSmoothScroller, smoothScrollerFor } from "./smoothscroll";
import { createPendingAI, type Message, type MessageMetadata } from "./messages";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { scratchpadHash } from "@exocortex/shared/scratchpad";
import { captureRender, glides } from "./testhelpers/smoothframes";

let now = 0;
let screen: TerminalScreen;
const T = Date.UTC(2026, 11, 31, 8, 0, 0);
const meta = (at: number, extra: Partial<MessageMetadata> = {}): MessageMetadata => ({ startedAt: at, endedAt: at, model: "claude-opus-5-6", tokens: 10, ...extra });
const user = (text: string, at: number): Message => ({ role: "user", text, metadata: { ...meta(at), tokens: 0 } });
const sent = (text: string, at: number): Message => ({ role: "system", text, color: "muted", metadata: meta(at, { kind: "sent_message", sent: { route: "terminal" } }) } as Message);
const para = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name} line ${i} ${i % 3 === 1 ? "and words that wrap beside the panel ".repeat(3) : ""}`).join("\n\n");

function chat(working: boolean): RenderState {
  const state = createInitialState();
  state.cols = 120; state.rows = 44; state.convId = "c0";
  state.sidebar.open = false;
  state.sidebar.conversations = [{
    id: "c0", provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 1, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: working,
    unread: false, sortOrder: 0, tasks: [], ownerChat: true,
  }];
  state.messages = [];
  for (let i = 0; i < 8; i++) state.messages.push(user(`Question ${i}`, T - 900_000 + i * 60_000), sent(para(`Old${i}`, 4), T - 880_000 + i * 60_000));
  state.messages.push(user("how does the CPU compare?", T - 60_000), sent(para("Cpu", 8), T - 30_000));
  if (working) { state.pendingAI = createPendingAI(T - 60_000, state.model); state.pendingAI.metadata = { ...state.pendingAI.metadata!, ownerReply: true }; }
  setSmoothScroller(state, new SmoothScroller(100, () => now));
  screen = new TerminalScreen(state.rows, state.cols);
  return state;
}
function withScratchpad(state: RenderState): void {
  const pad = ["# List", ...Array.from({ length: 9 }, (_, i) => `- [ ] a thing to do number ${i}`)].join("\n");
  const hash = scratchpadHash(pad);
  state.scratchpads.put(hash, pad);
  state.sidebar.conversations[0]!.scratchpad = hash;
}

/** Lays out every 4 ms sample; the drawn row (offset included) of each history line that carries a name. */
function arrive(state: RenderState, text: string): { out: string; drawn: Map<string, number[]> } {
  const drawn = new Map<string, number[]>();
  const smooth = smoothScrollerFor(state)!;
  let out = "";
  const sample = () => {
    const frame = captureRender(state);
    out += frame;
    screen.feed(frame);
    screen.plainRows().forEach((row, index) => {
      const name = /(?:Old\d|Cpu|New) line \d+/.exec(row)?.[0];
      if (name) drawn.set(name, [...drawn.get(name) ?? [], index + smooth.drawnOffset()]);
    });
  };
  sample();
  state.messages.push(sent(text, T));
  for (let t = 0; t < 700; t += 4) { sample(); now += 4; }
  sample();
  return { out, drawn };
}
const steps = (rows: number[]) => rows.slice(1).map((row, i) => row - rows[i]!);

beforeEach(() => { now = 1000; setSystemTime(new Date(T)); setScrollRegionsEnabled(true); });
afterEach(() => { setSystemTime(); setScrollRegionsEnabled(null); });

describe("a message landing in the chat while he reads the last one", () => {
  for (const working of [true, false]) for (const pad of [false, true]) for (const [size, n] of [["short", 1], ["half a pane", 8], ["taller than the pane", 30]] as const) {
    test(`${size}, turn ${working ? "running" : "over"}${pad ? ", scratchpad open" : ""}: what he read slides up in one slow move`, () => {
      const state = chat(working);
      if (pad) withScratchpad(state);
      for (let i = 0; i < 3; i++) screen.feed(captureRender(state));
      const { out, drawn } = arrive(state, para("New", n));
      const moves = glides(out);
      // One move of two parts (addTerm): slow, and starting at rest.
      expect(moves).toHaveLength(2);
      expect(Number(/;(\d+)\x1b/.exec(moves[0]![0]!)![1])).toBeGreaterThanOrEqual(340);
      const way = drawn.get("Cpu line 7")!;
      expect(way[1]! - way[7]!).toBeLessThan(0.1 * (n === 30 ? 36 : 2 * n) + 0.1);
      // The line he was on starts where it was and never jumps.
      for (const name of ["Cpu line 0", "Cpu line 7", "New line 0"]) {
        const move = steps(drawn.get(name)!);
        expect(Math.max(...move.map(Math.abs))).toBeLessThan(2.2);
        expect(Math.max(...move)).toBeLessThan(0.3);
      }
      const rows = screen.plainRows();
      if (n === 30) expect(rows[2]).toContain("New line 0");
      else expect(rows.some(row => row.includes(`New line ${n - 1}`))).toBe(true);
      expect(captureRender(state)).not.toContain("2032;m");
    });
  }

  test("scrolled up, nothing moves", () => {
    const state = chat(true);
    screen.feed(captureRender(state));
    state.scrollOffset = 12;
    screen.feed(captureRender(state));
    const before = screen.plainRows()[4];
    const { out } = arrive(state, para("New", 8));
    expect(glides(out)).toEqual([]);
    expect(screen.plainRows()[4]).toBe(before);
  });
});
