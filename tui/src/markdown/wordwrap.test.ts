import { describe, expect, spyOn, test } from "bun:test";
import * as formatting from "./formatting";
import { markdownWordWrap } from "./wordwrap";
import { renderDisplayMath } from "./math";
import { termWidth, visibleLength } from "../textwidth";

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("markdown inline formatting across wraps", () => {
  test("streaming rechecks image renderers for pending display blocks and math fences", () => {
    const source = "Intro\n\n$$x=1$$\n\n```math\ny=2\n```\n\nMore";
    const checked: string[] = [];
    const options = {
      trackPrefix: true,
      displayMath: (tex: string) => { checked.push(tex); return null; },
    };
    for (const text of [source, source.slice(source.indexOf("`"))]) {
      checked.length = 0;
      const first = markdownWordWrap(text, 60, "", options);
      const observed = checked.slice();
      checked.length = 0;
      markdownWordWrap(text + " text", 60, "", { ...options, previousPrefix: first.prefix });
      expect(observed.length).toBeGreaterThan(0);
      expect(checked).toEqual(observed);
    }
  });

  test("a one-column hard wrap keeps a wide glyph intact in prose and code", () => {
    const text = "a 🦋🇵🇦中\u0301b";
    const result = markdownWordWrap(text, 1, "\x1b[0m");
    expect(result.lines).toEqual(["a", "🦋", "🇵🇦", "中\u0301", "b"]);
    expect(result.join).toEqual(["", " ", "", "", ""]);
    const code = markdownWordWrap("```\n🦋🇵🇦中\u0301b\n```", 3, "\x1b[0m");
    expect(code.copy?.map(row => row?.text)).toEqual(result.lines.slice(1));
  });

  test("a narrow table cannot split an emoji into lone surrogates", () => {
    const table = "| a | b |\n|---|---|\n| 🦋 | x |";
    const result = markdownWordWrap(table, 9, "\x1b[0m");
    expect(result.lines.join("\n")).toContain("🦋");
    expect(result.lines.every(line => visibleLength(line) <= 9)).toBe(true);
  });

  test("short ASCII list items skip measuring individual words before formatting", () => {
    const lines = Array.from({ length: 80 }, (_, i) => "- check **response " + i + "** now");
    const measure = spyOn(formatting, "stripMarkdown");
    try {
      const wrapped = markdownWordWrap(lines.join("\n"), 32, "\x1b[0m");
      expect(wrapped.lines.map(stripAnsi)).toEqual(lines.map(line => line.replaceAll("**", "")));
      expect(measure).not.toHaveBeenCalled();
    } finally {
      measure.mockRestore();
    }
    expect(markdownWordWrap("a  b\tc", 20).lines).toEqual(["a b c"]);
    expect(markdownWordWrap("中文 中文", 6).lines).toEqual(["中文", "中文"]);
  });

  test("keeps bold formatting when a span crosses a soft wrap", () => {
    const result = markdownWordWrap("**this should be bold**", 16, "\x1b[0m");

    expect(result.lines.map(stripAnsi)).toEqual(["this should be", "bold"]);
    expect(result.lines[0]).toContain("\x1b[1m");
    expect(result.lines[1]).toContain("\x1b[1m");
    expect(result.lines.join("\n")).not.toContain("**");
  });

  test("keeps bold formatting when a span crosses a hard newline", () => {
    const result = markdownWordWrap("**this should be bold\n**", 80, "\x1b[0m");

    expect(result.lines.map(stripAnsi)).toEqual(["this should be bold", ""]);
    expect(result.lines[0]).toContain("\x1b[1m");
    expect(result.lines.join("\n")).not.toContain("**");
  });

  test("does not treat adjacent star bullet lines as cross-line italic", () => {
    const result = markdownWordWrap("* one\n* two", 80, "\x1b[0m");

    expect(result.lines.map(stripAnsi)).toEqual(["* one", "* two"]);
    expect(result.lines.join("\n")).not.toContain("\x1b[3m");
  });

  test("keeps table cell formatting when a span crosses wrapped cell lines", () => {
    const input = [
      "| A | B |",
      "|---|---|",
      "| **this should be bold** | ok |",
    ].join("\n");

    const result = markdownWordWrap(input, 25, "\x1b[0m");

    expect(result.lines.map(stripAnsi)).toEqual([
      "┌─────────────────┬─────┐",
      "│ A               │ B   │",
      "├─────────────────┼─────┤",
      "│ this should     │ ok  │",
      "│ be bold         │     │",
      "└─────────────────┴─────┘",
    ]);
    expect(result.lines[3]).toContain("\x1b[1m");
    expect(result.lines[4]).toContain("\x1b[1m");
    expect(result.lines.join("\n")).not.toContain("**");
    const widths = result.lines.map(line => stripAnsi(line).length);
    expect(widths.every(width => width === widths[0])).toBe(true);
  });
});

describe("markdown paragraphs with links", () => {
  test("break at the same spaces as paragraphs without links", () => {
    const text = "alpha beta gamma, see https://example.com/x";
    const result = markdownWordWrap(text, 10, "\x1b[0m");
    const plain = result.lines.map(stripAnsi);

    expect(plain.slice(0, 2)).toEqual(["alpha beta", "gamma, see"]);
    expect(plain.every(line => !line.startsWith(" "))).toBe(true);
    expect(plain.map((line, index) => result.join[index] + line).join("")).toBe(text);
  });
});

describe("markdown pipe lines that do not render as a table", () => {
  const fits = (lines: string[], width: number) => lines.every(line => visibleLength(line) <= width);

  test("wraps prose that starts and ends with a pipe like a paragraph", () => {
    const text = "|a + b| is always **at most** the sum of the two magnitudes |a| + |b|";
    const result = markdownWordWrap(text, 30, "\x1b[0m");

    expect(fits(result.lines, 30)).toBe(true);
    expect(result.lines.map(stripAnsi).join(" ")).toBe("|a + b| is always at most the sum of the two magnitudes |a| + |b|");
    expect(result.lines.join("")).toContain("\x1b[1m");
    expect(result.cont).toEqual(result.lines.map((_, index) => index > 0));
  });

  test("wraps a table header that is still waiting for its separator row", () => {
    const result = markdownWordWrap("| Name | Description | Default value | Notes about the option |", 30, "\x1b[0m");

    expect(fits(result.lines, 30)).toBe(true);
    expect(result.lines.map(stripAnsi).join(" ")).toBe("| Name | Description | Default value | Notes about the option |");
  });

  test("wraps a table with too many columns for the width, keeping its rows apart", () => {
    const rows = [
      "| a | b | c | d | e | f | g | h | i | j | k | l | m | n | o |",
      "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 |",
    ];
    const result = markdownWordWrap(rows.join("\n"), 40, "\x1b[0m");

    expect(fits(result.lines, 40)).toBe(true);
    expect(result.cont.filter(cont => !cont)).toHaveLength(3);
    expect(stripAnsi(result.lines[0]).startsWith("| a | b |")).toBe(true);
  });
});

describe("markdown fenced code block wrapping", () => {
  test("distinguishes padded inline code from a padded fence without rechecking every split of the spaces", () => {
    const pad = " \t".repeat(1024);
    const rendered = markdownWordWrap([
      "```" + pad + "value```",
      "```" + pad + "bash   ",
      "pwd",
      "```" + pad,
    ].join("\n"), 80, "\x1b[0m").lines.map(stripAnsi);
    expect(rendered).toEqual([" value", "▎ bash", "▎ pwd"]);
  });

  test("renders fenced code blocks nested under list items", () => {
    const input = [
      "3. **Build a local CLI tool**",
      "   - Probably at:",
      "     ```bash",
      "     ~/Workspace/Exocortex/external-tools/router-cli",
      "     ```",
      "   - Exposed as:",
      "     ```bash",
      "     router",
      "     ```",
    ].join("\n");

    const rendered = markdownWordWrap(input, 80, "\x1b[0m").lines.map(stripAnsi);

    expect(rendered).toEqual([
      "3. Build a local CLI tool",
      "   - Probably at:",
      "▎ bash",
      "▎ ~/Workspace/Exocortex/external-tools/router-cli",
      "   - Exposed as:",
      "▎ bash",
      "▎ router",
    ]);
  });

  test("marks hard-wrapped code lines as continuations", () => {
    const path = "/home/yeyito/Workspace/research/teto-tts/teto-tts-v3/outputs/teto_normal_kasane_teto_teto_dayo.wav";
    const result = markdownWordWrap(["```text", path, "```"].join("\n"), 60, "\x1b[0m");

    expect(result.lines.map(stripAnsi)).toEqual([
      "▎ text",
      "▎ /home/yeyito/Workspace/research/teto-tts/teto-tts-v3/outpu",
      "▎ ts/teto_normal_kasane_teto_teto_dayo.wav",
    ]);
    expect(result.cont).toEqual([false, false, true]);
    expect(result.join).toEqual(["", "", ""]);
  });
});

const plain = (line: string) => stripAnsi(line).replace(/\u00A0/g, " ");

describe("markdown math rendering", () => {
  test("renders the exponential limit from conversation 1791391190536-s3rmv2", () => {
    const rendered = markdownWordWrap(String.raw`Since the exponential function is continuous, if \(\lim_{x\to a}f(x)=L\), then
\[
\lim_{x\to a}e^{f(x)}=e^L.
\]`, 140, "\x1b[0m");
    expect(rendered.lines.map(plain)).toEqual([
      "Since the exponential function is continuous, if lim_(x→a) f(x) = L, then",
      "  lim eᶠ⁽ˣ⁾ = eᴸ.",
      "  x→a",
    ]);
    expect(rendered.copy?.[1]?.text).toBe("lim eᶠ⁽ˣ⁾ = eᴸ.");
    expect(rendered.copy?.[1]?.source).toBe("\\[\n\\lim_{x\\to a}e^{f(x)}=e^L.\n\\]");
    expect(rendered.copy?.[0]?.source).toBe(String.raw`Since the exponential function is continuous, if \(\lim_{x\to a}f(x)=L\), then`);
  });

  test("preserves currency and bold formatting in the shop example", () => {
    const rendered = markdownWordWrap([
      "- Customers pay you **$100k**.",
      "- You pay **$60k** for rent, supplies, and employee wages.",
      "- You have **$40k left**: your **accounting profit**.",
    ].join("\n"), 100, "\x1b[0m");
    expect(rendered.lines.map(stripAnsi)).toEqual([
      "- Customers pay you $100k.",
      "- You pay $60k for rent, supplies, and employee wages.",
      "- You have $40k left: your accounting profit.",
    ]);
    for (const line of rendered.lines) expect(line).toContain("\x1b[1m");

    const inline = markdownWordWrap("Prices: **$100k** and **$60k**; math: $2*3$.", 80, "\x1b[0m");
    expect(inline.lines.map(plain)).toEqual(["Prices: $100k and $60k; math: 2 × 3."]);
  });

  test("renders inline math inside prose and tables", () => {
    const prose = markdownWordWrap(String.raw`For \(P\land Q\), use **both** statements.`, 80, "\x1b[0m");
    expect(prose.lines.map(plain)).toEqual(["For P ∧ Q, use both statements."]);
    expect(prose.lines.join("\n")).toContain("\x1b[1m");

    const table = markdownWordWrap([
      String.raw`| \(P\) | \(\neg P\) |`,
      "|---|---|",
      "| T | F |",
    ].join("\n"), 30, "\x1b[0m");
    expect(table.lines.map(stripAnsi)).toEqual([
      "┌───┬────┐",
      "│ P │ ¬P │",
      "├───┼────┤",
      "│ T │ F  │",
      "└───┴────┘",
    ]);
  });

  test("renders standalone display math with a Unicode projection and TeX source", () => {
    const rendered = markdownWordWrap([
      String.raw`\[`,
      String.raw`\neg(P\land Q)\iff(\neg P\lor\neg Q)`,
      String.raw`\]`,
    ].join("\n"), 60, "\x1b[0m");

    expect(rendered.lines.map(plain)).toEqual(["  ¬(P ∧ Q) ⇔ (¬P ∨ ¬Q)"]);
    expect(rendered.copy?.[0]).toEqual({
      text: "¬(P ∧ Q) ⇔ (¬P ∨ ¬Q)",
      displayStart: 2,
      source: String.raw`\[` + "\n" + String.raw`\neg(P\land Q)\iff(\neg P\lor\neg Q)` + "\n" + String.raw`\]`,
    });
  });

  test("renders the screenshot equation immediately after prose", () => {
    const source = String.raw`|x_1+\cdots+x_{n+1}|
\le |x_1+\cdots+x_n|+|x_{n+1}|.`;
    for (const [open, close] of [[String.raw`\[`, String.raw`\]`], ["$$", "$$"]]) {
      const rendered = markdownWordWrap([
        "Triangle inequality gives:",
        open,
        source,
        close,
        "**The missing term is necessary.**",
      ].join("\n"), 100, "\x1b[0m");

      expect(rendered.lines.map(plain)).toEqual([
        "Triangle inequality gives:",
        "  |x₁ + ⋯ + xₙ₊₁| ≤ |x₁ + ⋯ + xₙ| + |xₙ₊₁|.",
        "The missing term is necessary.",
      ]);
      expect(rendered.copy?.[1]?.text).toBe("|x₁ + ⋯ + xₙ₊₁| ≤ |x₁ + ⋯ + xₙ| + |xₙ₊₁|.");
      expect(rendered.cont).toEqual([false, false, false]);
      expect(rendered.lines[2]).toContain("\x1b[1m");
    }
  });

  test("renders adjacent single-line and structured display blocks after prose", () => {
    const rendered = markdownWordWrap([
      "First:",
      String.raw`\[x^2\]`,
      String.raw`\[`,
      String.raw`\begin{aligned}x &= 1 \\ y &= 2\end{aligned}`,
      String.raw`\]`,
      "$$z_1$$",
      "After.",
    ].join("\n"), 80, "\x1b[0m");

    expect(rendered.lines.map(plain)).toEqual([
      "First:", "  x²", "  x = 1", "  y = 2", "  z₁", "After.",
    ]);
    expect(rendered.copy?.slice(1, 5).map(line => line?.text)).toEqual([
      "x²", "x = 1", "y = 2", "z₁",
    ]);
    expect(rendered.cont.slice(1, 5)).toEqual([false, false, true, false]);
  });

  test("allows blank lines inside display math that follows prose", () => {
    const rendered = markdownWordWrap([
      "Equation:",
      String.raw`\[`,
      "x^2",
      "",
      "+ y^2",
      String.raw`\]`,
      "After.",
    ].join("\n"), 80, "\x1b[0m");

    expect(rendered.lines.map(plain)).toEqual(["Equation:", "  x² + y²", "After."]);
  });

  test("keeps display-looking blocks inside multiline inline code literal", () => {
    for (const ticks of ["`", "``"]) {
      for (const [open, close] of [[String.raw`\[`, String.raw`\]`], ["$$", "$$"]]) {
        const rendered = markdownWordWrap([
          `Code ${ticks}literal`,
          ticks === "``" ? "a single ` is still code" : "literal",
          open,
          "x^2",
          close,
          `ends here${ticks}.`,
          String.raw`\[y^2\]`,
        ].join("\n"), 80, "\x1b[0m");

        expect(rendered.lines.map(stripAnsi)).toEqual([
          "Code literal",
          ticks === "``" ? "a single ` is still code" : "literal",
          open,
          "x^2",
          close,
          "ends here.",
          "  y²",
        ]);
        expect(rendered.copy?.[6]?.text).toBe("y²");
      }
    }
  });

  test("does not let an unmatched backtick hide a display block", () => {
    const rendered = markdownWordWrap([
      "A lone ` is literal.",
      String.raw`\[x^2\]`,
    ].join("\n"), 80, "\x1b[0m");

    expect(rendered.lines.map(plain)).toEqual(["A lone ` is literal.", "  x²"]);
    expect(rendered.copy?.[1]?.text).toBe("x²");
  });

  test("preserves incomplete streaming math and renders it once closed", () => {
    for (const [open, close] of [[String.raw`\[`, String.raw`\]`], ["$$", "$$"]]) {
      const lines = ["Equation:", open, "x^2"];
      const incomplete = markdownWordWrap(lines.join("\n"), 80, "\x1b[0m");
      expect(incomplete.lines.map(stripAnsi)).toEqual(lines);
      expect(markdownWordWrap([...lines, close].join("\n"), 80, "\x1b[0m").lines.map(stripAnsi))
        .toEqual(["Equation:", "  x²"]);
    }
  });

  test("retains display wrapping and copy metadata after adjacent prose", () => {
    const source = String.raw`|x_1+\cdots+x_{n+1}|\le |x_1+\cdots+x_n|+|x_{n+1}|.`;
    const math = renderDisplayMath(source, 12, { source: ["\\[", source, "\\]"].join("\n") });
    const rendered = markdownWordWrap([
      "Equation:",
      String.raw`\[`,
      source,
      String.raw`\]`,
      "After.",
    ].join("\n"), 12, "\x1b[0m");

    expect(rendered.lines.map(stripAnsi)).toEqual(["Equation:", ...math.lines, "After."]);
    expect(rendered.cont).toEqual([false, ...math.cont, false]);
    expect(rendered.join).toEqual(["", ...math.join, ""]);
    expect(rendered.copy?.slice(1, -1)).toEqual(math.copy);
    expect(rendered.lines.every(line => termWidth(line) <= 12)).toBe(true);
  });

  test("leaves display source plain when markdown mode is disabled", () => {
    const lines = ["Equation:", String.raw`\[`, "x^2", String.raw`\]`, "After."];
    expect(markdownWordWrap(lines.join("\n"), 80).lines).toEqual(lines);
  });

  test("treats pretty-printed display source as one expression", () => {
    const rendered = markdownWordWrap([
      String.raw`\[`,
      String.raw`\forall x\exists y\Big(`,
      String.raw`(y\times y\times y=x)`,
      String.raw`\land`,
      String.raw`\forall z\big((z\times z\times z=x)\Rightarrow(z=y)\big)`,
      String.raw`\Big).`,
      String.raw`\]`,
    ].join("\n"), 100, "\x1b[0m");

    expect(rendered.lines.map(plain)).toEqual([
      "  ∀x∃y((y × y × y = x) ∧ ∀z((z × z × z = x) ⇒ (z = y))).",
    ]);
  });

  test("does not render math delimiters inside fenced or inline code", () => {
    const rendered = markdownWordWrap([
      String.raw`Inline \(x^2\), but ` + "`" + String.raw`\(x^2\)` + "`.",
      "```text",
      String.raw`\[x^2\]`,
      "```",
    ].join("\n"), 80, "\x1b[0m");

    expect(rendered.lines.map(stripAnsi)).toEqual([
      "Inline x², but \\(x^2\\).",
      "▎ text",
      "▎ \\[x^2\\]",
    ]);
  });

  test("does not render math inside an inline code span crossing a hard newline", () => {
    const rendered = markdownWordWrap([
      "Code `literal \\(x^2\\)",
      "continues here`, then \\(y^2\\).",
    ].join("\n"), 80, "\x1b[0m");

    expect(rendered.lines.map(stripAnsi)).toEqual([
      "Code literal \\(x^2\\)",
      "continues here, then y².",
    ]);
  });
});

describe("markdown block shapes in replies", () => {
  const plain = (text: string, width = 40) => markdownWordWrap(text, width, "\x1b[49m").lines.map(stripAnsi);

  test("a heading drops its hashes and is bold", () => {
    const result = markdownWordWrap("## Monday\nThe plan.", 40, "\x1b[49m");
    expect(result.lines.map(stripAnsi)).toEqual(["Monday", "The plan."]);
    expect(result.lines[0]).toContain("\x1b[1m");
    expect(plain("#hashtag stays")).toEqual(["#hashtag stays"]);
  });

  test("padded headings preserve interior words and attached hashes", () => {
    const gap = " ".repeat(16_384);
    expect(plain("# Heading" + gap + "next ###\t")).toEqual(["Heading next"]);
    expect(plain("  ## Heading###  ")).toEqual(["Heading###"]);
    expect(plain("##   ###")).toEqual(["###"]);
    expect(plain("# text # ## ")).toEqual(["text #"]);
    expect(plain("#\tTitle ##\t")).toEqual(["Title"]);
  });

  test("list items keep their nesting, and wrapped items hang under their text", () => {
    expect(plain([
      "1. First",
      "2. Second item long enough to wrap twice here",
      "   - bring the HDMI cable to the lab",
      "3. Third",
    ].join("\n"), 30)).toEqual([
      "1. First",
      "2. Second item long enough to",
      "   wrap twice here",
      "   - bring the HDMI cable to",
      "     the lab",
      "3. Third",
    ]);
    expect(plain("- top\n  - nested")).toEqual(["- top", "  - nested"]);
  });

  test("a quote is drawn with a bar, also on its wrapped rows", () => {
    expect(plain("> quoted line long enough to wrap around\n> second", 24)).toEqual([
      "┃ quoted line long",
      "┃ enough to wrap around",
      "┃ second",
    ]);
    expect(plain("> > nested")).toEqual(["┃ ┃ nested"]);
  });

  test("copies leave the hanging indent and the bar out of wrapped rows", () => {
    const result = markdownWordWrap("- an item long enough to wrap", 16, "\x1b[49m");
    expect(result.lines.map(stripAnsi)).toEqual(["- an item long", "  enough to wrap"]);
    expect(result.copy?.[1]).toMatchObject({ text: "enough to wrap", displayStart: 2 });
    const quote = markdownWordWrap("> a quote long enough", 16, "\x1b[49m");
    expect(quote.copy?.[1]).toMatchObject({ text: "enough", displayStart: 2 });
  });

  test("links inside list items and quotes keep the shape", () => {
    expect(plain("- see https://example.com/a for it\n> and [this](https://example.com/b) too", 80)).toEqual([
      "- see https://example.com/a for it",
      "┃ and this too",
    ]);
  });

  test("his own messages stay plain", () => {
    expect(markdownWordWrap("## not a heading\n> not a quote", 40).lines).toEqual(["## not a heading", "> not a quote"]);
  });
});
