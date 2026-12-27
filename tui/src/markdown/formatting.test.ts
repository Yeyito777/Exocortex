import { describe, expect, spyOn, test } from "bun:test";
import * as links from "../links";
import { formatMarkdown, formatMarkdownChunksWithLinks, stripMarkdown } from "./formatting";
import { inlineLinkAt } from "../links";

describe("markdown inline code formatting", () => {
  test("a long unmatched run uses its longest matching suffix without retrying each tick", () => {
    const ticks = "`".repeat(4096);
    const lookup = spyOn(links, "inlineLinkAt");
    try {
      const source = "**literal " + ticks + "a`b`` end**";
      const expected = "literal " + ticks.slice(2) + "a`b end";
      expect(formatMarkdown(source, "X").plain).toBe(expected);
      expect(lookup.mock.calls.length).toBeLessThan(10);
      expect(stripMarkdown("before " + ticks + " after")).toBe("before " + ticks + " after");
    } finally {
      lookup.mockRestore();
    }
  });

  test("supports triple-backtick inline code spans without mangling content", () => {
    const input = "foo ```js bar ``` baz";

    expect(stripMarkdown(input)).toBe("foo js bar  baz");
    expect(formatMarkdown(input, "X").plain).toBe("foo js bar  baz");
  });

  test("supports multi-backtick inline code spans", () => {
    const input = "foo ``code with ` inside`` baz";

    expect(stripMarkdown(input)).toBe("foo code with ` inside baz");
    expect(formatMarkdown(input, "X").plain).toBe("foo code with ` inside baz");
  });

  test("supports longer inline code spans around triple backticks", () => {
    const input = "Use `````js````` literally";

    expect(stripMarkdown(input)).toBe("Use js literally");
    expect(formatMarkdown(input, "X").plain).toBe("Use js literally");
  });
});

describe("inline spans across visual rows", () => {
  const plain = (lines: string[]) => lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));

  test("one label scan resolves the rest of a log with unclosed color codes and a nested link", () => {
    const log = "\\u001b[31m**error** \\u001b[0m";
    const link = "[see [notes] and \\]](https://example.com)";
    const lines = [...Array<string>(60).fill(log), link];
    const src = lines.join("\n");
    const labels = new Map<number, number>();
    expect(inlineLinkAt(src, src.indexOf("["), src.length, labels)).toBeNull();
    expect(labels.get(src.lastIndexOf("[0m"))).toBe(-1);
    expect(labels.get(src.indexOf("[see"))).toBe(src.indexOf("]("));
    const formatted = formatMarkdownChunksWithLinks(lines, lines.map((_, i) => i ? "\n" : ""), "\x1b[0m");
    expect(plain(formatted.lines)[0]).toBe("\\u001b[31merror \\u001b[0m");
    expect(plain(formatted.lines).at(-1)).toBe("see [notes] and \\]");
    expect(formatted.links.flat().map(span => span.target)).toEqual(["https://example.com"]);
  });

  test("unfinished destinations share a scan and keep later balanced links clickable", () => {
    const link = "[ok](https://example.com/a_(b))";
    for (const fragment of ["array[0](", "[file](<logs\\> part "]) {
      const head = fragment.repeat(80);
      const src = head + link;
      const ends = new Map<number, number>();
      expect(inlineLinkAt(src, src.indexOf("["), src.length, ends)).toBeNull();
      const opener = fragment.includes("<") ? "<" : "(";
      expect(ends.get(head.lastIndexOf(opener))).toBe(src.length);
      if (opener === "(") expect(ends.get(src.indexOf("(https"))).toBe(src.length - 1);
      const formatted = formatMarkdownChunksWithLinks([src], [""], "\x1b[0m");
      expect(plain(formatted.lines)).toEqual([head + "ok"]);
      expect(formatted.links[0]).toEqual([{ start: head.length, end: head.length + 2, target: "https://example.com/a_(b)" }]);
    }
  });

  test("preserves link offsets through emphasis, code, Unicode and invisible joins", () => {
    const target = "https://example.com";
    const chunks = ["See [**🦉 alpha", "beta** and `x", "y`](https://example.com) now"];
    const { lines, links } = formatMarkdownChunksWithLinks(chunks, ["", "\n", " "], "\x1b[0m");
    expect(plain(lines)).toEqual(["See 🦉 alpha", "beta and x", "y now"]);
    expect(links).toEqual([
      [{ start: 4, end: 12, target }],
      [{ start: 0, end: 10, target }],
      [{ start: 0, end: 1, target }],
    ]);
  });

  test("recognizes bare links split at a hard wrap after ordinary prose", () => {
    const { lines, links } = formatMarkdownChunksWithLinks(["**a** note HT", "TPS://example.com."], ["", ""], "\x1b[0m");
    expect(plain(lines)).toEqual(["a note HT", "TPS://example.com."]);
    const target = "HTTPS://example.com";
    expect(links).toEqual([[{ start: 7, end: 9, target }], [{ start: 0, end: 17, target }]]);
  });
});
