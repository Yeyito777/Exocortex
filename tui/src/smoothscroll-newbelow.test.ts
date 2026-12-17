import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createInitialState, type RenderState } from "./state";
import { setScrollRegionsEnabled } from "./frame";
import { SmoothScroller, markScrollIntent, setSmoothScroller } from "./smoothscroll";
import { noteChatMessageBelow } from "./chatnewbelow";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { captureRender as capture, glides } from "./testhelpers/smoothframes";

// The chat's "↓ N new messages" row (chatnewbelow.ts) is drawn over the
// history pane's last row. With st's app-driven smooth scrolling (mode 2032)
// it must stay put while the history glides under it: never inside a moving
// rectangle (st would slide it with the history and then snap it back, and
// keep a copy of it in the strip a glide uncovers) and never under an image.

let now = 0;
let screen: TerminalScreen;

function chatState(): RenderState {
  const state = createInitialState();
  state.cols = 100;
  state.rows = 30;
  state.convId = "conv-chat";
  state.sidebar.open = false;
  state.sidebar.conversations = [{
    id: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: false,
    unread: false, sortOrder: 0, ownerChat: true,
  }];
  for (let i = 0; i < 30; i++) {
    state.messages.push(
      { role: "user", text: `question ${i}`, metadata: { startedAt: 500 + i, endedAt: 500 + i, model: "m", tokens: 0 } },
      { role: "assistant", blocks: [{ type: "text", text: `answer ${i}: ${"words that wrap ".repeat(i % 4 + 1)}` }], metadata: { startedAt: 600 + i, endedAt: 700 + i, model: "m", tokens: 10, ownerReply: true } },
    );
  }
  const smooth = new SmoothScroller(100, () => now);
  smooth.useImageClip(true);
  setSmoothScroller(state, smooth);
  screen = new TerminalScreen(state.rows, state.cols);
  return state;
}

interface Rect { top: number; left: number; bottom: number; right: number }
const parseRects = (payload: string): Rect[] => payload.split(";").filter(Boolean).map(spec => {
  const [top, left, bottom, right] = spec.split(",").map(Number);
  return { top: top!, left: left!, bottom: bottom!, right: right! };
});

/** What st holds: the moving rectangles and image clip regions last declared. */
let rects: Rect[] = [];
let clips: Rect[] = [];
/** Every frame's check: the overlay's row (1-based) and whether a moving rectangle covered it. */
let violations: string[] = [];

function feed(out: string): void {
  // Inside one frame st applies sequences in order: a region scroll before the
  // frame's rectangles captures departing lines for the old ones.
  for (const match of out.matchAll(/\x1b\]2032;([rk])((?:;[\d,]+)*)\x1b\\/g)) {
    if (match[1] === "r") rects = parseRects(match[2]!);
    else clips = parseRects(match[2]!);
  }
  screen.feed(out);
  const rows = screen.plainRows();
  const overlay = rows.flatMap((row, index) => /↓ \d+ new messages?/.test(row) ? [index + 1] : []);
  if (overlay.length > 1) violations.push(`the row shows on rows ${overlay.join(",")}`);
  for (const row of overlay) {
    if (rects.some(rect => rect.top <= row && row <= rect.bottom)) violations.push(`row ${row} is inside a moving rectangle`);
    if (clips.some(rect => rect.top <= row && row <= rect.bottom)) violations.push(`row ${row} is inside an image clip region`);
  }
}

/** Renders like main.ts for a while (each row a glide crosses); returns everything sent. */
function frames(state: RenderState, ms = 300): string {
  let out = "";
  for (let t = 0; t <= ms; t += 4) {
    const next = capture(state);
    feed(next);
    out += next;
    now += 4;
  }
  return out;
}

const overlayRows = () => screen.plainRows().flatMap((row, index) => /↓ \d+ new messages?/.test(row) ? [index + 1] : []);
const landBelow = (state: RenderState) =>
  noteChatMessageBelow(state, { summary: { id: state.convId!, ownerChat: true }, ownerMessage: true });

beforeEach(() => {
  now = 1000;
  rects = [];
  clips = [];
  violations = [];
  setScrollRegionsEnabled(true);
});
afterEach(() => setScrollRegionsEnabled(null));

describe("the new-message row while the history glides", () => {
  test("scrolling up and down under it: it never moves with the history", () => {
    const state = chatState();
    state.scrollOffset = 12;
    frames(state);
    const paneBottom = Math.max(...rects.map(rect => rect.bottom));
    landBelow(state);
    frames(state);
    const row = overlayRows();
    expect(row).toEqual([paneBottom]);

    for (const step of [3, 3, -3, -3, 6, -6]) {
      markScrollIntent(state);
      state.scrollOffset += step;
      expect(glides(frames(state)).length).toBe(1);
      expect(overlayRows()).toEqual(row);
    }
    expect(violations).toEqual([]);
    // The rows above it still glide.
    expect(rects.length).toBeGreaterThan(0);
    expect(Math.max(...rects.map(rect => rect.bottom))).toBe(row[0]! - 1);
  });

  test("landing mid-glide: the rectangles stop short of it in the frame it appears, before that frame's region scroll", () => {
    const state = chatState();
    state.scrollOffset = 12;
    frames(state);
    const paneBottom = Math.max(...rects.map(rect => rect.bottom));
    markScrollIntent(state);
    state.scrollOffset += 6;
    frames(state, 24);
    landBelow(state);
    const out = capture(state);
    feed(out);
    expect(overlayRows()).toEqual([paneBottom]);
    const rectAt = out.indexOf("\x1b]2032;r");
    expect(rectAt).toBeGreaterThanOrEqual(0);
    const scrollAt = out.search(/\x1b\[\d+;\d+r/);
    if (scrollAt >= 0) expect(rectAt).toBeLessThan(scrollAt);
    frames(state);
    expect(violations).toEqual([]);
  });

  test("reaching the bottom: it goes, and the last row glides with the rest again", () => {
    const state = chatState();
    state.scrollOffset = 6;
    frames(state);
    const full = Math.max(...rects.map(rect => rect.bottom));
    landBelow(state);
    frames(state);
    markScrollIntent(state);
    state.scrollOffset = 0;
    const out = frames(state);
    expect(glides(out).length).toBe(1);
    expect(overlayRows()).toEqual([]);
    expect(violations).toEqual([]);
    expect(Math.max(...rects.map(rect => rect.bottom))).toBe(full);
    expect(Math.max(...clips.map(rect => rect.bottom))).toBe(full);
  });
});
