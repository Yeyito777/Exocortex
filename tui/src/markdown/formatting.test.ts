import { describe, expect, test } from "bun:test";
import { formatMarkdown, formatMarkdownChunksWithLinks, stripMarkdown } from "./formatting";

describe("markdown inline code formatting", () => {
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
