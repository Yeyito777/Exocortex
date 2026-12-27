import { heapStats } from "bun:jsc";
import { describe, expect, spyOn, test } from "bun:test";
import * as highlighting from "./markdown/highlight";
import * as mathparse from "./markdown/mathparse";
import * as formatting from "./markdown/formatting";
import * as ansiwrap from "./ansiwrap";
import * as textwidth from "./textwidth";
import {
  renderAdaptiveUserMessageRows,
  renderBlockCached,
  renderSystemMessage,
  renderUserMessage,
  userMessageFlowMetadataCached,
  userMessageTextRowOffsets,
} from "./blockrenderer";
import type { Block, ToolDisplayInfo, ExternalToolStyle } from "./messages";
import { theme } from "./theme";
import { termWidth } from "./textwidth";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function userBubbleWidth(line: string): number {
  const backgroundStart = line.indexOf(theme.userBg);
  expect(backgroundStart).toBeGreaterThanOrEqual(0);
  const contentStart = backgroundStart + theme.userBg.length;
  const backgroundEnd = line.indexOf(theme.reset, contentStart);
  expect(backgroundEnd).toBeGreaterThanOrEqual(contentStart);
  return termWidth(stripAnsi(line.slice(contentStart, backgroundEnd)));
}

describe("rehydrated block render caching", () => {
  const registry: ToolDisplayInfo[] = [];
  const styles: ExternalToolStyle[] = [];
  const paint = (block: Block, width = 80, expanded = false, errored = false) =>
    renderBlockCached(block, width, registry, styles, expanded, errored);

  // Reproduce the large-message spread limit cheaply with
  // BUN_JSC_maxPerThreadStackUsage=163840 bun test tui/src/blockrenderer.test.ts -t "bounded stack"
  test("a large reply keeps rows and copy offsets aligned with bounded stack use", () => {
    const n = 4096;
    const body = "x\n".repeat(n);
    const result = paint({ type: "text", text: body + "\n" + body + "[last](https://example.org)\n```\n" + body + "```" });
    expect(result.lines).toHaveLength(3 * n + 2);
    expect(result.links?.[2 * n + 1]).toEqual([{ start: 2, end: 6, target: "https://example.org" }]);
    expect(result.copy?.at(-1)?.text).toBe("x");
    expect(result.cont).toHaveLength(result.lines.length);
    expect(result.join).toHaveLength(result.lines.length);
  });

  test("long internal blank runs survive trimming in thinking and expanded results", () => {
    const gap = "\n".repeat(8192);
    const text = "\nfirst" + gap + "last\n\n";
    const thought = paint({ type: "thinking", text }).lines;
    expect(thought).toHaveLength(gap.length + 1);
    expect(stripAnsi(thought[0]!)).toBe("  first");
    expect(stripAnsi(thought.at(-1)!)).toBe("  last");
    const result = paint({ type: "tool_result", toolCallId: "run", toolName: "bash", output: text, isError: false }, 80, true).lines;
    expect(result).toHaveLength(gap.length + 2);
    expect(stripAnsi(result[0]!)).toBe("  ↳ ");
    expect(stripAnsi(result.at(-1)!)).toBe("    last");
  });

  test("long plain and styled notices wrap with bounded stack use", () => {
    for (const prefix of ["", "\x1b[31m"]) {
      const result = renderSystemMessage(prefix + "x".repeat(4096) + "\ny", 3);
      expect(result.lines).toHaveLength(4097);
      expect(result.cont.slice(-2)).toEqual([true, false]);
      expect(stripAnsi(result.lines.at(-1)!)).toBe("  y");
    }
  });

  test("a narrow user bubble advances whole flags and accented wide letters", () => {
    const text = "🇵🇦 中\u0301b";
    const bubble = renderUserMessage(text, 6);
    expect(bubble.lines.map(line => stripAnsi(line).trim())).toEqual(["🇵🇦", "中\u0301", "b"]);
    expect(bubble.join).toEqual(["", " ", ""]);
    expect(userMessageTextRowOffsets(text, 6)?.starts.map(cursor => cursor.offset)).toEqual([0, 5, 7]);
  });

  test("a complete user bubble measures its width from the rows it just wrapped", () => {
    const wrap = spyOn(textwidth, "fitWrappedRow");
    try {
      const result = renderUserMessage("reply 🦋\n".repeat(100), 100);
      expect(result.lines).toHaveLength(101);
      expect(wrap.mock.calls.length).toBe(100); // The final empty line needs no measurement.
    } finally {
      wrap.mockRestore();
    }
  });

  test("keeps a row as one string, not the pieces it was put together from", () => {
    const strings = () => { Bun.gc(true); return heapStats().objectTypeCounts.string ?? 0; };
    const before = strings();
    const kept = Array.from({ length: 20 }, (_, block) => paint({
      type: "thinking",
      text: Array.from({ length: 50 }, (_, line) => `Row ${line} of file-${block}.ts with some words and more of them, so that it wraps at the width of this view`).join("\n"),
    }));
    const rows = kept.reduce((count, { lines }) => count + lines.length, 0);
    expect(rows).toBeGreaterThan(1_500);
    expect((strings() - before) / rows).toBeLessThan(2);
    expect(kept).toHaveLength(20);
  });

  for (const [kind, head, append, count = 280] of [
    ["paragraph", "", (i: number) => `Paragraph ${i} ${"plain text ".repeat(10)}ends.\n\n`],
    ["linked list", "", (i: number) => `- [report ${i}](https://example.org/${i}) ${"plain text ".repeat(7)}\n`],
    ["Unicode list", "", (i: number) => "- 🧮\\row" + i + "a".repeat(110) + "\n", 140],
    ["fence", "```js\n", (i: number) => `const value${i} = "${"abc".repeat(35)}";\n`],
    ["single wrapped code line", "```txt\n", (i: number) => `value=${i} ${"abc".repeat(38)}; `],
    ["table", "| Key | Value |\n|---|---|\n", (i: number) => `| ${i} | ${"value ".repeat(17)} |\n`],
  ] as const) {
    test(`streaming ${kind} rows release old copies of the growing block`, () => {
      const bytes = () => { Bun.gc(true); return heapStats().extraMemorySize; };
      const block: Block = { type: "text", text: head };
      paint(block, 150);
      const start = bytes();
      for (let i = 0; i < count; i++) {
        block.text += append(i);
        paint(block, 150);
      }
      // A slice into each intermediate source retains roughly count / 2
      // copies of the final text. Leave room for the actual output, cache and GC.
      const retained = bytes() - start;
      expect(retained).toBeLessThan(50 * block.text.length);
      expect(paint(block, 150)).toEqual(renderBlockCached({ ...block }, 150, [], [], false));
    });
  }

  test("streaming reuses only completed paragraphs and preserves copy and link metadata", () => {
    const block: Block = { type: "text", text: "" };
    paint(block, 34);
    const update = (text: string, width = 34) => {
      block.text = text;
      const next = paint(block, width);
      // Fresh registry identities also bypass the rehydrated cache.
      expect(next).toEqual(renderBlockCached({ ...block }, width, [], [], false));
      return next;
    };
    const lead = "> See [this link](https://example.com) for **details**.\n\n";
    const first = update(lead + "A *new");
    const next = update(block.text + "\nline*");
    expect(first.links?.[0]?.length).toBeGreaterThan(0);
    expect(next.links?.[0]).toBe(first.links?.[0]);
    expect(next.copy?.[0]).toBe(first.copy?.[0]);
    for (const chunk of [
      "\n", "\n", "~~~\n", "\n", "```ts\nconst x = 1;\n\n", "x++;\n", "```\n\n",
      "| Name | Value |\n", "| --- | --- |\n| 🙂 | two |\n\n", "Next\r", "\n\r\nlast",
    ]) update(block.text + chunk);
    update(block.text + " resized", 18);
    update(block.text.replace("this link", "that link"), 18);
    update(lead + "rewritten");
    update(lead + "$$x\n\n");
    update(block.text + "y$$");
    update(lead + "```math\nx^2\n\n");
    update(block.text + "```\n\n");
    update(block.text + "after math");
  });

  test("prices, paths and inline math keep completed streaming paragraphs reusable", () => {
    const block: Block = { type: "text", text: "" };
    const update = (text: string) => {
      block.text = text;
      const result = paint(block, 50);
      expect(result).toEqual(renderBlockCached({ ...block }, 50, [], [], false));
      return result;
    };
    const lead = "> [A quote](https://example.com) costs $38.\n\nC:\\work\\test uses $x^2$ and \\(y\\).\n\n";
    paint(block, 50);
    const start = update(lead + "further");
    const next = update(block.text + " text");
    expect(start.links?.[0]?.length).toBeGreaterThan(0);
    expect(next.links?.[0]).toBe(start.links?.[0]);
    for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"], ["\\begin{align}", "\\end{align}"]]) {
      update(lead + open + "\nx\n\n");
      update(block.text + "y\n" + close);
    }
  });

  test("a completed rule or formula ends a streaming paragraph even without a blank line", () => {
    const block: Block = { type: "text", text: "" };
    const update = (text: string) => {
      block.text = text;
      const live = paint(block);
      expect(live).toEqual(renderBlockCached({ ...block }, 80, [], [], false));
      return live;
    };
    paint(block);
    for (const separator of ["---", "$$x^2$$", "```math\nx^2\n```"]) {
      const lead = "> [View](https://example.org/)\n" + separator;
      update(lead);
      update(lead + " still changing");
      const first = update(lead + "\nafter");
      const next = update(block.text + " more");
      expect(first.links?.[0]).toHaveLength(1);
      expect(next.links?.[0]).toBe(first.links?.[0]);
      update(lead.replace("x^2", "x^3") + "\nnew");
    }
  });

  test("a streaming table or fence settles prior blocks only while its boundary still matches", () => {
    const block: Block = { type: "text", text: "" };
    const update = (text: string) => {
      block.text = text;
      const live = paint(block);
      expect(live).toEqual(renderBlockCached({ ...block }, 80, [], [], false));
      return live;
    };
    paint(block);
    const list = "- [Report](https://example.org/)\n";
    const table = "| Test | Result |\n|---|---|\n| one | yes |\n";
    for (const next of ["```ts\nconst n =", table, table + "Conclusion\nText"]) {
      const first = update(list + next);
      const later = update(block.text + " 1");
      expect(later.links?.[0]).toBe(first.links?.[0]);
      // Without the fence or table this emphasis can span the newline.
      update(list + "*next\nline*");
    }
    update(table + "Following\ntext");
    update(table + "| another test | no |\nFollowing\ntext");
    update(table + "| partial");
    update(block.text + " | yes |\n");
    update("**First\n```ts\nx");
    update("**First\nlast**");
  });

  test("display math reuses settled text rows until a placeholder or its formula changes", () => {
    const block: Block = { type: "text", text: "" };
    paint(block);
    const update = (text: string) => {
      block.text = text;
      const live = paint(block);
      expect(live).toEqual(renderBlockCached({ ...block }, 80, [], [], false));
      return live;
    };
    for (const source of ["$$x^2$$.", "> \\[x^2\\]", "\\begin{align}\nx^2\n\\end{align}", "```math\nx^2\n```"]) {
      const lead = source + "\n\n[Link](https://example.com)\n\n";
      const first = update(lead + "text");
      const next = update(block.text + " after");
      expect(first.copy?.[0]?.source).toContain("x^2");
      expect(next.copy?.[0]).toBe(first.copy?.[0]);
      expect(next.links?.[2]).toBe(first.links?.[2]);
      update(block.text.replace("x^2", "y^3"));
      update(block.text.replace("$$.", "$$!"));
      update(lead + "\\[\nx\n\ny");
      update(block.text + "\n\\]\n\nend");
    }
    update("\uE0F00\uE0F1\n\nliteral");
    update("$$x^2$$\n\nmath");
    update("\uE0F00\uE0F1\n\nliteral");
  });

  test("streaming wraps only changed list items but still formats across hard newlines", () => {
    const block: Block = { type: "text", text: "" };
    paint(block, 40);
    const update = (text: string) => {
      block.text = text;
      const fresh = renderBlockCached({ ...block }, 40, [], [], false);
      const measure = spyOn(formatting, "stripMarkdown");
      try {
        expect(paint(block, 40)).toEqual(fresh);
        return measure.mock.calls.length;
      } finally {
        measure.mockRestore();
      }
    };
    const list = Array.from({ length: 40 }, (_, i) =>
      "- Task " + i + " needs **two passes** before the report can be completed.").join("\n");
    const lead = list + "\n- The final item contains **emphasis that crosses into the next line\n";
    update(lead);
    expect(update(lead + "here**")).toBe(0);
    // Identical body with less room for the text after a deeper bullet.
    update(block.text.replace("- Task 2 ", "        - Task 2 "));
    update(block.text.replace("two passes", "one remaining pass"));
    update(block.text + "\n- " + "長".repeat(42) + "  trailing\twords\n- " + "long".repeat(32));
    update(block.text + "\n- more");
    update(block.text + " [link](https://example.org)");

    // Both bodies are shorter than 38 code units. The first fits on one
    // row while the second still wraps because of full-width characters.
    const measured = "- **測定中** 🔬\n- **長文** " + "長".repeat(23) + "\n";
    update(measured + "- Started");
    expect(update(measured + "- Started typing")).toBe(0);
    update(measured.replace("測定中", "設定済") + "- Started typing");
    const spaced = measured.replace(" 🔬", "   🔬").replace(" 長", "\t長");
    update(spaced + "- Another");
    expect(update(spaced + "- Another check")).toBe(0);
  });

  test("a streaming linked list reuses closed items and revisits unfinished markup", () => {
    const block: Block = { type: "text", text: "" };
    paint(block, 36);
    const update = (text: string) => {
      block.text = text;
      const fresh = renderBlockCached({ ...block }, 36, [], [], false);
      const wrap = spyOn(ansiwrap, "wrapAnsiLine");
      try {
        expect(paint(block, 36)).toEqual(fresh);
        return wrap.mock.calls.length;
      } finally {
        wrap.mockRestore();
      }
    };
    const list = Array.from({ length: 35 }, (_, i) =>
      `- **API ${i}** measured 🔬. See [report ${i}](https://example.org/${i}) for details.\n`).join("");
    update(list + "- The **last");
    expect(update(list + "- The **last\nitem**")).toBeLessThan(4);
    update(block.text.replace("- **API 2", "       - **API 2"));
    update(block.text.replace("example.org/5", "example.org/other"));
    const tasks = Array.from({ length: 35 }, (_, i) =>
      "- [x] **Checked `module" + i + ".ts`** using [report](https://example.org/" + i + ")\n").join("");
    update(tasks + "- Next");
    expect(update(tasks + "- Next check")).toBeLessThan(4);
    update(tasks.replace("[x]", "[ ]") + "- Later");
    update(tasks + "[x](\nhttps://example.org");
    update(block.text + ")");
    for (const [opening, closing] of [
      ["[cross", "line](https://example.org)"],
      ["[x\\] cross", "line](https://example.org)"],
      ["[cross](<https://example.org>", "\"title\")"],
      ["***higher**", "priority***"],
      ["**strong `inside**", "code` ends**"],
      ["**strong ``inside`**", "code`` ends**"],
      ["``longer`", "code``"],
    ]) {
      update(list + opening + "\nmore");
      update(block.text + " " + closing);
    }
  });

  test("a cold reply lays out each inline formula once while keeping the original delimiters", () => {
    const text = "- For $r^2$ compare $s$.\n- Check \\(r^2\\) and $s$.\n\nAt $s$ see `$r^2$` and $r^2$.";
    const parse = spyOn(mathparse, "parseMath");
    try {
      const reply = paint({ type: "text", text });
      expect(reply.copy?.map(row => row?.source)).toEqual([
        "- For $r^2$ compare $s$.", "- Check \\(r^2\\) and $s$.", undefined, "At $s$ see $r^2$ and $r^2$.",
      ]);
      expect(reply.lines.map(stripAnsi)).toEqual([
        "  - For r² compare s.", "  - Check r² and s.", "  ", "  At s see $r^2$ and r².",
      ]);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  test("a streaming list rechecks delimiters but lays out only new inline formulas", () => {
    const block: Block = { type: "text", text: "" };
    paint(block);
    const update = (text: string) => {
      block.text = text;
      const fresh = renderBlockCached({ ...block }, 80, [], [], false);
      const parse = spyOn(mathparse, "parseMath");
      try {
        expect(paint(block)).toEqual(fresh);
        return parse.mock.calls.length;
      } finally {
        parse.mockRestore();
      }
    };
    const list = Array.from({ length: 45 }, (_, i) => "- Check $x_{" + i + "}(t)$ against $r^2$.\n").join("");
    update(list);
    expect(update(list + "- For \\(a")).toBe(0);
    expect(update(block.text + "\n+b\\) with $r^2$.")).toBe(1);
    expect(update(block.text.replace("x_{14}", "y_{14}"))).toBe(1);
    update(block.text.replace("$x_{1}(t)$", "\\$5"));
    update("**A** new paragraph $z^2$\n" + block.text);
  });

  test("punctuation moving off the final display leaves earlier formulas settled", () => {
    const block: Block = { type: "text", text: "" };
    paint(block);
    const update = (text: string) => {
      block.text = text;
      const live = paint(block);
      expect(live).toEqual(renderBlockCached({ ...block }, 80, [], [], false));
      return live;
    };
    const first = update("\\[a\\], then \\[b\\],");
    const more = update(block.text + " then \\[c\\],");
    expect(first.copy?.[0]?.source).toBe("\\[a\\]");
    expect(more.copy?.[0]).toBe(first.copy?.[0]);
    update(block.text.replace("a", "x"));
    update(block.text.replace("b", "y"));
  });

  test("a streaming fence highlights only changed chunks and settles at its closing newline", () => {
    const block: Block = { type: "text", text: "\n" };
    paint(block, 36);
    const body = Array.from({ length: 150 }, (_, i) => "  const value" + i + " = 10;\n").join("");
    const lead = "  ```ts\n" + body;
    const update = (text: string, width = 36) => {
      block.text = text;
      const expected = renderBlockCached({ ...block }, width, [], [], false);
      const highlight = spyOn(highlighting, "highlightLine");
      try {
        expect(paint(block, width)).toEqual(expected);
        return highlight.mock.calls.length;
      } finally {
        highlight.mockRestore();
      }
    };
    update(lead + "  const tail");
    expect(update(block.text + " = 1;")).toBe(1);
    expect(update(block.text + "\n  ```\n")).toBe(0);
    expect(update(block.text + "next paragraph")).toBe(0);
    update(lead.replace("ts", "py") + "  # Changed language");
    update(block.text.replace("value9", "different"), 14);
    update(block.text + " and width", 14);
  });

  test("a growing fence measures just the new tail, including a grapheme straddling a wrap", () => {
    const block: Block = { type: "text", text: "" };
    paint(block, 34);
    const body = Array.from({ length: 70 }, (_, i) => "  " + i + " 界".repeat(48)).join("\n");
    block.text = "  ```txt\n" + body + "\n  " + "a".repeat(1023) + "👩";
    paint(block, 34);
    block.text += "\u200d💻 next";
    const expected = renderBlockCached({ ...block }, 34, [], [], false);
    const widths = spyOn(textwidth, "termWidth");
    try {
      expect(paint(block, 34)).toEqual(expected);
      expect(widths.mock.calls.length).toBeLessThan(5);
      expect(widths.mock.calls.every(([text]) => text.length < 100)).toBe(true);
    } finally {
      widths.mockRestore();
    }
    block.text = block.text.replace(" 界", " longer, now").replace("👩\u200d💻", "☑️") + "\n  ```\n";
    expect(paint(block, 34)).toEqual(renderBlockCached({ ...block }, 34, [], [], false));
  });

  test("a streaming table measures only new rows and rewraps when columns change", () => {
    const block: Block = { type: "text", text: "\n" };
    paint(block, 60);
    const header = "| Name | Documentation |\n|---|---|\n";
    const row = (i: number) => `| **item ${i}** | [file ${i}](https://example.org/${i}) |\n`;
    const update = (text: string, width = 60) => {
      block.text = text;
      const expected = renderBlockCached({ ...block }, width, [], [], false);
      const measure = spyOn(formatting, "stripMarkdown");
      try {
        expect(paint(block, width)).toEqual(expected);
        return measure.mock.calls.length;
      } finally {
        measure.mockRestore();
      }
    };
    update(header + Array.from({ length: 80 }, (_, i) => row(i)).join(""));
    expect(update(block.text + row(80))).toBe(2);
    update(block.text + "| growing |");
    update(block.text + " and changing");
    update(block.text + " | third column |\n");
    update(block.text.replace("item 14", "a longer name [replacement](file.md)"));
    update(block.text, 24);
    update(header + row(1) + "\n" + header + row(1) + row(2));
  });

  test("reuses presentation after JSON reload without reusing mutable blocks", () => {
    const block: Block = { type: "text", text: "Reloaded **markdown** with [a link](https://example.com/cache)." };
    const rendered = paint(block);
    const reloaded: Block = JSON.parse(JSON.stringify(block));
    expect(reloaded).not.toBe(block);
    expect(paint(reloaded)).toBe(rendered);
    if (reloaded.type === "text") reloaded.text = "Canonical edited text";
    expect(paint(reloaded)).not.toBe(rendered);
    expect(paint(block)).toBe(rendered);
  });

  test("unchanged conversation references reuse reloaded rows and completed stream paragraphs", () => {
    const id = "1798159615080-g8259x";
    const block: Block = { type: "text", text: "See " + id + "\n\nNext" };
    const draw = (source: Block, title = "First") =>
      renderBlockCached(source, 80, registry, styles, false, false, false, {}, false, new Map([[id, title]]));
    const first = draw(block);
    expect(first.copy?.[0]?.refs?.[0]?.id).toBe(id);
    expect(draw({ ...block }) === first).toBe(true);
    block.text += " section";
    const streaming = draw(block);
    block.text += " continues";
    expect(draw(block).copy?.[0] === streaming.copy?.[0]).toBe(true);
    const changed = draw(block, "Renamed");
    expect(stripAnsi(changed.lines[0]!)).toContain("[Renamed]");
    expect(changed.copy?.[0]).not.toBe(streaming.copy?.[0]);
  });

  test("respects width, block type, registries and tool-output visibility", () => {
    const block: Block = { type: "text", text: "Context-sensitive cached block" };
    const rendered = paint(block);
    expect(paint({ ...block }, 40)).not.toBe(rendered);
    expect(paint({ type: "thinking", text: block.text })).not.toBe(rendered);
    expect(renderBlockCached({ ...block }, 80, [], styles, false)).not.toBe(rendered);
    const result: Block = { type: "tool_result", toolCallId: "result-cache", toolName: "bash", output: "Output", isError: false };
    expect(paint({ ...result }, 80, true).lines.length).toBeGreaterThan(paint(result).lines.length);
  });

  test("toggling tool output reuses unchanged Markdown and thinking rows across reloads", () => {
    const blocks: Block[] = [
      { type: "text", text: "See [details](https://example.org)\n\n```ts\nconst answer = 42;\n```" },
      { type: "thinking", text: "An unchanged thought." },
    ];
    for (const block of blocks) {
      const collapsed = paint(block);
      expect(paint(block, 80, true)).toBe(collapsed);
      expect(paint({ ...block }, 80, true)).toBe(collapsed);
      expect(paint(block)).toBe(collapsed);
    }
  });

  test("includes tool name and error status in content identity", () => {
    const block: Block = { type: "tool_call", toolCallId: "call-cache", toolName: "bash", input: {}, summary: "cached command" };
    const rendered = paint(block);
    expect(paint({ ...block, toolName: "browse" })).not.toBe(rendered);
    expect(paint({ ...block }, 80, false, true)).not.toBe(rendered);
    block.toolName = "browse";
    expect(paint(block)).not.toBe(rendered);

    const result: Block = { type: "tool_result", toolCallId: "error-cache", toolName: "bash", output: "same output", isError: false };
    const success = paint(result, 80, true);
    result.isError = true;
    const failure = paint(result, 80, true);
    expect(failure).not.toBe(success);
    expect(stripAnsi(failure.lines[0])).toBe("  ✗ same output");
    expect(stripAnsi(success.lines[0])).toBe("  ↳ same output");
    expect(paint({ ...result }, 80, true)).toBe(failure);
    expect(paint({ ...result, isError: false }, 80, true)).toBe(success);
  });
});

describe("thinking block rendering", () => {
  test("drops edge newlines but keeps paragraph breaks", () => {
    const rendered = renderBlockCached({ type: "thinking", text: "\nFirst.\n\nSecond.\n\n" }, 80, [], [], false);
    expect(rendered.lines.map(line => stripAnsi(line).trimEnd())).toEqual(["  First.", "", "  Second."]);
  });
});

describe("adaptive user message rendering", () => {
  test("sizes a partially visible bubble from the longest line in the complete message", () => {
    const cols = 80;
    const text = "this wider line has already scrolled outside the viewport\nshort";
    const fullMessage = renderUserMessage(text, cols);
    const visibleRows = renderAdaptiveUserMessageRows(
      text,
      { lineIndex: 1, offset: 0 },
      { lineIndex: 2, offset: 0 },
      () => cols,
    );

    expect(visibleRows).toHaveLength(1);
    expect(userBubbleWidth(visibleRows[0].line)).toBe(userBubbleWidth(fullMessage.lines[0]));
  });

  test("lays out the same rows as the canonical bubble, including exact-width rows and attachment badges", () => {
    // "abcd efgh ijkl mnopq" fills a 20-column interior exactly; the break must
    // land after "mnopq" in both layouts, not at the previous space.
    const text = "abcd efgh ijkl mnopq rest of the words keep going here\n\nsecond paragraph with several more words to wrap";
    const images = [{ mediaType: "image/png" as const, base64: "", sizeBytes: 19_150 }];
    for (let cols = 12; cols <= 90; cols++) {
      for (const attachments of [undefined, images]) {
        const canonical = renderUserMessage(text, cols, attachments).lines;
        const flow = userMessageTextRowOffsets(text, cols, attachments)!;
        const adaptive = renderAdaptiveUserMessageRows(
          userMessageFlowMetadataCached({}, text, cols, attachments)!.document,
          flow.starts[0],
          flow.end,
          () => cols,
        );
        expect(flow.starts, `cols=${cols}`).toHaveLength(canonical.length);
        expect(adaptive.map(row => row.line), `cols=${cols}`).toEqual(canonical);
      }
    }
  });
});

describe("assistant display math rendering", () => {
  test("renders the piecewise counterexample from conversation 1791391190536-s3rmv2", () => {
    const block: Block = {
      type: "text",
      text: String.raw`Exactly—the key is **continuity of the outer function at the inner limit**.

If \(f(x)\to L\) and \(g\) is continuous at \(L\), then
\[
g(f(x))\to g(L).
\]
This applies to \(g(t)=e^t\).

But knowing only \(\lim_{t\to L}g(t)\) says **nothing about \(g(L)\)**. The inner function might equal \(L\) repeatedly.

For example, take \(a=0\):
\[
f(x)=
\begin{cases}
1,&x\le0,\\
1+x,&x>0,
\end{cases}
\qquad
g(t)=
\begin{cases}
0,&t=1,\\
2,&t\ne1.
\end{cases}
\]
Then \(f(x)\to1\) and \(\lim_{t\to1}g(t)=2\), but
\[
g(f(x))=
\begin{cases}
0,&x\le0,\\
2,&x>0.
\end{cases}
\]
So the composition has **no limit** at \(0\).`,
    };
    const rendered = renderBlockCached(block, 120, [], [], false);
    const plain = rendered.lines.map(line => stripAnsi(line).replace(/\u00A0/g, " "));
    expect(plain).toContain("  But knowing only lim_(t→L) g(t) says nothing about g(L). The inner function might equal L repeatedly.");
    expect(plain).toContain("  Then f(x) → 1 and lim_(t→1) g(t) = 2, but");
    const definitions = plain.findIndex(line => line.includes("f(x) = ⎧"));
    expect(plain.slice(definitions, definitions + 2)).toEqual([
      "    f(x) = ⎧ 1,      x ≤ 0,     g(t) = ⎧ 0,  t = 1,",
      "           ⎩ 1 + x,  x > 0,            ⎩ 2,  t ≠ 1.",
    ]);
    // Display rows indent by two inside the block's own two-column margin;
    // a whole-line copy yields the TeX source.
    expect(rendered.copy?.[definitions]).toMatchObject({ text: plain[definitions].slice(4), displayStart: 4 });
    expect(rendered.copy?.[definitions]?.source).toStartWith(String.raw`\[` + "\nf(x)=");
    expect(rendered.copy?.[definitions + 1]).toMatchObject({ text: plain[definitions + 1].slice(4), displayStart: 4, source: null });
    const composition = plain.findIndex(line => line.includes("g(f(x)) = ⎧"));
    expect(plain.slice(composition, composition + 2)).toEqual([
      "    g(f(x)) = ⎧ 0,  x ≤ 0,",
      "              ⎩ 2,  x > 0.",
    ]);
    expect(plain.join("\n")).not.toMatch(/[\uE003\uE004]/);
  });

  test("renders math after prose and preserves the indented copy projection", () => {
    const block: Block = {
      type: "text",
      text: [
        "Triangle inequality gives:",
        String.raw`\[`,
        String.raw`|x_1+\cdots+x_{n+1}|`,
        String.raw`\le |x_1+\cdots+x_n|+|x_{n+1}|.`,
        String.raw`\]`,
        "The missing term is necessary.",
      ].join("\n"),
    };
    const rendered = renderBlockCached(block, 100, [], [], false);

    expect(rendered.lines.map(stripAnsi)).toEqual([
      "  Triangle inequality gives:",
      "    |x₁ + ⋯ + xₙ₊₁| ≤ |x₁ + ⋯ + xₙ| + |xₙ₊₁|.",
      "  The missing term is necessary.",
    ]);
    expect(rendered.copy?.[1]).toEqual({
      text: "|x₁ + ⋯ + xₙ₊₁| ≤ |x₁ + ⋯ + xₙ| + |xₙ₊₁|.",
      displayStart: 4,
      source: [String.raw`\[`, String.raw`|x_1+\cdots+x_{n+1}|`, String.raw`\le |x_1+\cdots+x_n|+|x_{n+1}|.`, String.raw`\]`].join("\n"),
    });
  });
});

describe("tool-call presentation", () => {
  const exoRegistry: ToolDisplayInfo[] = [{ name: "exo", label: "Exocortex", color: "#1d9bf0" }];

  test("a wrapped heredoc counts visible rows when collapsed and source lines when folded", () => {
    const body = JSON.stringify(Array.from({ length: 100 }, (_, value) => ({ value })));
    const cmd = `cat > file.json <<EOF\n${body}\nEOF`;
    const block: Block = { type: "tool_call", toolName: "exec_command", toolCallId: "json", input: { cmd }, summary: cmd };
    const render = (expanded: boolean, folded = false) =>
      renderBlockCached(block, 68, [], [], expanded, false, false, {}, folded);
    const full = render(true);
    const collapsed = render(false);
    expect(full.lines.length).toBeGreaterThan(14);
    expect(collapsed.lines.slice(0, 9)).toEqual(full.lines.slice(0, 9));
    expect(collapsed.cont.slice(0, 9)).toEqual(full.cont.slice(0, 9));
    expect(collapsed.join.slice(0, 9)).toEqual(full.join.slice(0, 9));
    expect(collapsed.lines.slice(9).map(stripAnsi)).toEqual([
      `    ▎ … +${full.lines.length - 10} more lines (ctrl+i to expand)`,
      "    ▎ EOF",
    ]);

    const folded = render(false, true);
    expect(folded.lines).toHaveLength(1);
    expect(stripAnsi(folded.lines[0])).toEndWith("+ 1 line of input");
    expect(folded.copy?.[0]?.source).toBe(cmd);
  });

  test("a long subagent prompt is the call's body, capped behind the tool-output toggle", () => {
    const steps = Array.from({ length: 10 }, (_, i) => `Step ${i + 1}.`);
    const prompt = ["Small TUI fix in Exocortex: inline images disappear while the queue prompt is open.", "", "Repo: /tmp/x", ...steps, "Report back."].join("\n");
    const block: Block = {
      type: "tool_call",
      toolCallId: "exo-1",
      toolName: "exo",
      input: { subagent: prompt, args: { model: "opus" } },
      // History persisted older summaries cut at 100 characters; the input is complete.
      summary: `subagent: ${prompt.replace(/\s+/g, " ").slice(0, 100)}`,
    };

    const collapsed = renderBlockCached(block, 60, exoRegistry, [], false).lines.map(stripAnsi);
    expect(collapsed).toEqual([
      "  Exocortex subagent (opus)",
      "    ▎ Small TUI fix in Exocortex: inline images disappear",
      "    ▎ while the queue prompt is open.",
      "    ▎ ",
      "    ▎ Repo: /tmp/x",
      "    ▎ Step 1.",
      "    ▎ Step 2.",
      "    ▎ Step 3.",
      "    ▎ Step 4.",
      "    ▎ … +7 more lines (ctrl+i to expand)",
    ]);

    const expanded = renderBlockCached(block, 60, exoRegistry, [], true).lines.map(stripAnsi);
    expect(expanded).toHaveLength(16);
    expect(expanded.slice(-2)).toEqual(["    ▎ Step 10.", "    ▎ Report back."]);
  });

  test("a subagent prompt of moderate length shows in full under its header", () => {
    const prompt = "Fix the overlay crop.\n\nRepo: /tmp/x\nReport back.";
    const block: Block = { type: "tool_call", toolCallId: "exo-2", toolName: "exo", input: { subagent: prompt }, summary: `subagent: ${prompt}` };
    const lines = renderBlockCached(block, 60, exoRegistry, [], false).lines.map(stripAnsi);
    expect(lines).toEqual(["  Exocortex subagent", "    ▎ Fix the overlay crop.", "    ▎ ", "    ▎ Repo: /tmp/x", "    ▎ Report back."]);
  });

  test("a long exo message wraps in full as the call's body, capped like a heredoc's", () => {
    const text = [
      "Two more from the owner for the same build (Oct 21 ~13:50Z):",
      "",
      ...Array.from({ length: 12 }, (_, i) => `${i + 1}. "We probably don't need item ${i + 1}."`),
    ].join("\n");
    const block: Block = {
      type: "tool_call",
      toolCallId: "exo-3",
      toolName: "exo",
      input: { message: { conversation: "1792550206710-ixtxlt", text } },
      // What an older daemon recorded: flattened and cut at 100 characters.
      summary: `message: 1792550206710-ixtxlt: ${text.replace(/\s+/g, " ").slice(0, 100)}`,
    };

    const collapsed = renderBlockCached(block, 60, exoRegistry, [], false).lines.map(stripAnsi);
    expect(collapsed).toEqual([
      "  Exocortex message: 1792550206710-ixtxlt",
      "    ▎ Two more from the owner for the same build (Oct 21",
      "    ▎ ~13:50Z):",
      "    ▎ ",
      "    ▎ 1. \"We probably don't need item 1.\"",
      "    ▎ 2. \"We probably don't need item 2.\"",
      "    ▎ 3. \"We probably don't need item 3.\"",
      "    ▎ 4. \"We probably don't need item 4.\"",
      "    ▎ 5. \"We probably don't need item 5.\"",
      "    ▎ … +7 more lines (ctrl+i to expand)",
    ]);
    const expanded = renderBlockCached(block, 60, exoRegistry, [], true).lines.map(stripAnsi);
    expect(expanded).toHaveLength(16);
    expect(expanded.at(-1)).toBe("    ▎ 12. \"We probably don't need item 12.\"");

    // One long line wraps under the header instead of stopping mid-word.
    const long = { ...block, toolCallId: "exo-4", input: { message: { conversation: "c1", text: "word ".repeat(40).trim() } } };
    const wrapped = renderBlockCached(long, 60, exoRegistry, [], false).lines.map(stripAnsi);
    expect(wrapped[0]).toBe("  Exocortex message: c1");
    expect(wrapped.slice(1).join(" ").replace(/ {4}▎ /g, "").split(/\s+/).filter(Boolean)).toHaveLength(40);
  });

  test("short exo calls stay on one line", () => {
    const render = (input: Record<string, unknown>) => renderBlockCached(
      { type: "tool_call", toolCallId: `exo-${JSON.stringify(input)}`, toolName: "exo", input, summary: "" },
      60, exoRegistry, [], false,
    ).lines.map(stripAnsi);
    expect(render({ message: { conversation: "c1", text: "Thanks, merged." } })).toEqual(["  Exocortex message: c1: Thanks, merged."]);
    expect(render({ subagent: "Fix the typo." })).toEqual(["  Exocortex subagent: Fix the typo."]);
    expect(render({ status: "c1" })).toEqual(["  Exocortex status: c1"]);
    expect(render({ restart: "deploy fix" })).toEqual(["  Exocortex restart: deploy fix"]);
  });

  test("shell commands always render in full", () => {
    const command = Array.from({ length: 8 }, (_, i) => `echo ${i}`).join("\n");
    const block: Block = { type: "tool_call", toolCallId: "sh-1", toolName: "Bash", input: { command }, summary: command };
    expect(renderBlockCached(block, 60, [], [], false).lines).toHaveLength(8);
  });

  test("uses invocation-local styles for conversation-scoped internal tools", () => {
    const block: Block = {
      type: "tool_call",
      toolCallId: "custom-1",
      toolName: "minecraft_grep",
      input: { query: "copper" },
      summary: "copper",
      presentation: {
        toolStyle: { name: "minecraft_grep", label: "Minecraft Grep", color: "#12abef" },
      },
    };

    const rendered = renderBlockCached(block, 80, [], [], false);

    expect(stripAnsi(rendered.lines[0] ?? "")).toBe("  Minecraft Grep copper");
  });

  test("uses snapshotted Bash styles before the global external-tool registry", () => {
    const block: Block = {
      type: "tool_call",
      toolCallId: "local-1",
      toolName: "bash",
      input: { command: "./scripts/exo-deploy production" },
      summary: "./scripts/exo-deploy production",
      presentation: {
        bashStyles: [{ cmd: "./scripts/exo-deploy", label: "Deploy", color: "#7aa2f7" }],
      },
    };

    const rendered = renderBlockCached(
      block,
      80,
      [{ name: "bash", label: "$", color: "#d19a66" }],
      [{ cmd: "./scripts/exo-deploy", label: "Global", color: "#ffffff" }],
      false,
    );

    expect(stripAnsi(rendered.lines[0] ?? "")).toBe("  Deploy production");
  });

  test("keeps an attached redirection visible after a local command match", () => {
    const block: Block = {
      type: "tool_call",
      toolCallId: "local-redirection",
      toolName: "bash",
      input: { command: "./scripts/exo-deploy>result.txt" },
      summary: "./scripts/exo-deploy>result.txt",
      presentation: {
        bashStyles: [{ cmd: "./scripts/exo-deploy", label: "Deploy", color: "#7aa2f7" }],
      },
    };

    const rendered = renderBlockCached(
      block,
      80,
      [{ name: "bash", label: "$", color: "#d19a66" }],
      [],
      false,
    );

    expect(stripAnsi(rendered.lines[0] ?? "")).toBe("  Deploy >result.txt");
  });

  test("shows multiline stdin as its external tool's input block, parameters apart", () => {
    const stdin = "first line\n\nprintf 'data, not bash'\nlast line";
    const block: Block = {
      type: "tool_call",
      toolCallId: "external-stdin",
      toolName: "bash",
      input: { command: "image generate", stdin, timeout: 30_000 },
      summary: `image generate --stdin ${stdin} --timeout 30000`,
    };

    const rendered = renderBlockCached(
      block,
      120,
      [{ name: "bash", label: "$", color: "#d19a66" }],
      [{ cmd: "image", label: "Image", color: "#ff79c6" }],
      false,
    );

    expect(rendered.lines.map(stripAnsi)).toEqual([
      "  Image generate  --timeout 30000",
      "    ▎ Image input",
      "    ▎ first line",
      "    ▎ ",
      "    ▎ printf 'data, not bash'",
      "    ▎ last line",
    ]);
  });

  test("rejects malformed persisted presentation metadata", () => {
    const block = {
      type: "tool_call" as const,
      toolCallId: "local-2",
      toolName: "bash",
      input: { command: "./exo-bad" },
      summary: "./exo-bad",
      presentation: {
        bashStyles: [{ cmd: "./exo-bad", label: "Bad\nLabel", color: "not-a-color" }],
      },
    } as Block;

    const rendered = renderBlockCached(
      block,
      80,
      [{ name: "bash", label: "$", color: "#d19a66" }],
      [],
      false,
    );

    expect(stripAnsi(rendered.lines[0] ?? "")).toBe("  $ ./exo-bad");
  });
});
