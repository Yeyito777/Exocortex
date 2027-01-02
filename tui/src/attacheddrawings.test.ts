import { afterEach, beforeEach, expect, test } from "bun:test";
import type { DrawingRef } from "@exocortex/shared/messages";
import { paintDrawings, receiveAttachedDrawing, resetAttachedDrawingsForTest, wantedDrawings } from "./attacheddrawings";
import { buildMessageLines } from "./conversation";
import { inlineImageGeneration, inlineImagesInternalsForTest, setInlineImageMode } from "./inlineimages";
import { createInitialState } from "./state";
import { stripAnsi } from "./historymotions";

beforeEach(() => {
  inlineImagesInternalsForTest.reset();
  resetAttachedDrawingsForTest();
  setInlineImageMode("kitty");
});
afterEach(() => {
  inlineImagesInternalsForTest.reset();
  resetAttachedDrawingsForTest();
});

const drawing = (attachedAt: number, over: Partial<DrawingRef> = {}): DrawingRef =>
  ({ id: String(attachedAt).padStart(64, "0"), sizeBytes: 10, width: 4, height: 2, path: "/w/plan.ansi", attachedAt, ...over });

/** A conversation whose messages each attached one of `refs`. */
function history(...refs: DrawingRef[]) {
  const state = createInitialState();
  state.convId = "c1";
  state.messages = refs.map((ref, index) => ({
    role: "assistant",
    blocks: [
      { type: "text", text: `message ${index}` },
      { type: "tool_result", toolCallId: `t${index}`, toolName: "attach", output: "", isError: false,
        images: [{ id: "a".repeat(64), mediaType: "image/png", width: 10, height: 10, sizeBytes: 1, name: "plan.ansi", drawing: ref }] },
    ],
    metadata: null,
  })) as unknown as typeof state.messages;
  const show = () => {
    const built = buildMessageLines(state, 40);
    const rows = built.lines.map((line, lineIndex) => ({ line, lineIndex }));
    const painted = paintDrawings(built, rows, () => 40);
    const drawn = painted.filter((_, index) => built.lineAnchors[index].drawing).map(row => stripAnsi(row.line));
    return { ...built, drawn };
  };
  return show;
}

const keyOf = (ref: DrawingRef) => `${ref.path}#${ref.id}`;
const arrive = (key: string, content: string | null) => receiveAttachedDrawing({ type: "attached_drawing", key, content, hash: content ?? "" });

test("a drawing keeps its rows until it comes, then shows as drawn in them without another layout", () => {
  const ref = drawing(1);
  const show = history(ref);
  expect(show().drawn).toEqual(["  ", "  "]);
  expect(wantedDrawings()).toEqual([{ key: keyOf(ref), id: ref.id, path: "/w/plan.ansi" }]);
  const generation = inlineImageGeneration();
  arrive(keyOf(ref), "ab\ncd");
  const { drawn, copyLines, lineAnchors } = show();
  expect(drawn).toEqual(["  ab", "  cd"]);
  const row = lineAnchors.findIndex(anchor => anchor.drawing);
  expect(copyLines[row]).toEqual({ text: "ab", displayStart: 2 });
  arrive(keyOf(ref), "ef\ngh");
  expect(show().drawn).toEqual(["  ef", "  gh"]);
  expect(inlineImageGeneration()).toBe(generation);
  expect(wantedDrawings()).toEqual([{ key: keyOf(ref), id: ref.id, path: "/w/plan.ansi", have: "ef\ngh" }]);
});

test("a taller drawing gets its rows at once, a shorter one gives them back after a while", async () => {
  const ref = drawing(1);
  const show = history(ref);
  show();
  arrive(keyOf(ref), "1\n2\n3");
  expect(show().drawn).toEqual(["  1", "  2", "  3"]);
  arrive(keyOf(ref), "1");
  expect(show().drawn).toEqual(["  1", "  ", "  "]);
  await Bun.sleep(1_100);
  expect(show().drawn).toEqual(["  1"]);
});

test("only the newest attachment of a file follows it", () => {
  const [first, second] = [drawing(1), drawing(2)];
  const show = history(first, second);
  show();
  show();
  expect(wantedDrawings()).toEqual([{ key: first.id, id: first.id }, { key: keyOf(second), id: second.id, path: "/w/plan.ansi" }]);
  arrive(first.id, "then\n");
  arrive(keyOf(second), "now\n");
  expect(show().drawn.map(line => line.trim()).filter(Boolean)).toEqual(["then", "now"]);
});

test("a row is cut to the columns there are, and a missing drawing says so", () => {
  const wide = drawing(1, { width: 100, height: 1, path: "/w/wide.ansi" });
  const gone = drawing(2, { height: 1, path: "" });
  const show = history(wide, gone);
  show();
  arrive(keyOf(wide), "x".repeat(100));
  arrive(gone.id, null);
  const [cut, notice] = show().drawn;
  expect(cut).toMatch(/^ {2}x+$/);
  expect(cut.length).toBeLessThanOrEqual(40);
  expect(notice).toBe("  drawing unavailable");
});
