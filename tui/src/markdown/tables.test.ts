import { describe, expect, test } from "bun:test";
import type { LinkSpan } from "../links";
import { renderTableBlock } from "./tables";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("markdown table cells", () => {
  test("an escaped pipe stays inside its cell and renders unescaped", () => {
    const rows = renderTableBlock([
      "| Command | Meaning |",
      "|---|---|",
      "| `ls \\| wc -l` | count \\| files |",
    ], 60, "\x1b[0m")!.map(stripAnsi);

    expect(rows).toEqual([
      "┌────────────┬───────────────┐",
      "│ Command    │ Meaning       │",
      "├────────────┼───────────────┤",
      "│ ls | wc -l │ count | files │",
      "└────────────┴───────────────┘",
    ]);
  });

  test("a link after plain wide text and styled cells keeps its UTF-16 offsets", () => {
    const links: LinkSpan[][] = [];
    const rows = renderTableBlock([
      "| A | B | C |",
      "|---|---|---|",
      "| 漢字 | **one** | [go](https://example.org) |",
      "| short | `two` | plain |",
    ], 52, "\x1b[0m", links)!;

    expect(stripAnsi(rows[3])).toBe("│ 漢字  │ one │ go    │");
    expect(rows[3]).toContain("\x1b[1mone");
    expect(links[3]).toEqual([{ start: 14, end: 16, target: "https://example.org" }]);
    expect(stripAnsi(rows[4])).toBe("│ short │ two │ plain │");
    expect(links[4]).toEqual([]);
  });

  test("a row ending in an escaped pipe keeps it as cell text", () => {
    const rows = renderTableBlock(["| a | b |", "|---|---|", "| 1 | 2 \\|"], 60)!;

    expect(rows[3]).toBe("│ 1 │ 2 | │");
  });
});
