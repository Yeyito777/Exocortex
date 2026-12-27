import { describe, expect, test } from "bun:test";
import type { DisplayEntry } from "./protocol";
import { decodeKeptBlocks, jsonSize, keptSize, sameEntries, shownEntries } from "./shownentries";

type AI = Extract<DisplayEntry, { type: "ai" }>;
const kept = (): DisplayEntry[] => [
  { type: "user", text: "question", metadata: null },
  { type: "ai", metadata: null, blocks: [
    { type: "text", text: "answer" },
    { type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false },
  ] },
];

describe("entries the UI shows", () => {
  test("keep their block objects from one opening to the next, never the kept ones", () => {
    const entries = kept();
    const first = shownEntries(entries)[1] as AI, again = shownEntries(entries)[1] as AI;
    expect(first).toEqual(entries[1] as AI);
    expect(again.blocks[0]).toBe(first.blocks[0]!);
    expect(again.blocks).not.toBe(first.blocks);
    expect(first.blocks[0]).not.toBe((entries[1] as AI).blocks[0]!);
  });

  test("each view owns its empty tool results even when it reuses rendered text", () => {
    const entries = kept();
    const first = shownEntries(entries)[1] as AI;
    const next = shownEntries(entries)[1] as AI;
    (first.blocks[1] as { output: string }).output = "loaded after the switch";
    expect(next.blocks[1]).toEqual((entries[1] as AI).blocks[1]!);
    expect(next.blocks[0]).toBe(first.blocks[0]!);
    expect(sameEntries([first], [next])).toBe(true);
  });

  test("start over from the kept ones where the UI changed a block", () => {
    const entries = kept();
    const first = shownEntries(entries)[1] as AI;
    (first.blocks[1] as { output: string }).output = "loaded later";
    first.blocks.length = 1;
    const again = shownEntries(entries)[1] as AI;
    expect(entries).toEqual(kept());
    expect(again).toEqual(entries[1] as AI);
    expect(again.blocks[0]).toBe(first.blocks[0]!);
  });

  test("are compared as they were kept, by content when the objects differ", () => {
    const entries = kept();
    const shown = shownEntries(entries);
    ((shown[1] as AI).blocks[1] as { output: string }).output = "loaded later";
    expect(sameEntries(shown, entries)).toBe(true);
    expect(sameEntries(kept(), entries)).toBe(true);
    expect(sameEntries(shownEntries(kept()).slice(1), entries)).toBe(false);
    const changed = kept();
    (changed[0] as { text: string }).text = "other";
    expect(sameEntries(changed, entries)).toBe(false);
  });

  test("are sized close to their JSON", () => {
    const actual = JSON.stringify(kept()).length;
    expect(Math.abs(jsonSize(kept()) - actual)).toBeLessThan(actual * 0.2);
  });

  test("count UTF-8 bytes for a long turn in the cache", () => {
    const body = "進捗を確認 👩🏽‍🔬 ".repeat(240);
    expect(jsonSize(body)).toBe(Buffer.byteLength(JSON.stringify(body)));
  });

  test("count live extensions like the complete text, including a split emoji", () => {
    let blocks: AI["blocks"] = [{ type: "text", text: "start" }, { type: "thinking", text: "調べた" }];
    for (const extend of [" \uD83D", "\uDC69🏾‍", "🔬", "中", "\uDC00", "done"]) {
      blocks = decodeKeptBlocks(blocks, { keep: 1, extend }, []);
      expect(keptSize(blocks[1]!)).toBe(jsonSize(blocks[1]));
    }
  });
});
