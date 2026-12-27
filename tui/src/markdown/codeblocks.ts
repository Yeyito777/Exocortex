import { highlightLine, isLanguageSupported, FG_WHITE } from "./highlight";
import { termWidth, hardBreak, independentText } from "./formatting";
import type { WrapCopyLine } from "../textwrap";
import { hexToAnsi } from "../theme";

export interface CodeBlockRenderResult {
  lines: string[];
  /** true for visual lines that are continuations of the previous code line. */
  cont: boolean[];
  /** separator to reinsert before each continuation line when reconstructing text. */
  join: string[];
  /** Plain source projection for vim yanks/copies. */
  copy: WrapCopyLine[];
}

/** The open fence from the preceding frame, at the same width. */
export interface StreamingFence {
  language: string;
  width: number;
  source: string[];
  /** First wrapped row for each source line, then the end of the fence. */
  starts: number[];
  lines: string[];
  copy: WrapCopyLine[];
}

// ANSI color codes (syntax-highlight-specific, not in theme)
const FG_SYN_GUTTER = hexToAnsi("#374150"); // gutter char color
const FG_SYN_LABEL = hexToAnsi("#505a69");  // dim label for language name

// Gutter character constant
export const CODE_GUTTER = "▎";

// Regex for detecting opening fence lines.
//
// This intentionally accepts arbitrary leading indentation instead of only the
// CommonMark top-level 0–3 spaces. Assistant replies often put fenced blocks
// inside list items, e.g. `   - label:` followed by `     ```bash`; because
// this renderer does not implement full list-container parsing, accepting and
// later stripping that container indent is the pragmatic markdown-compatible
// behavior users expect in the TUI.
// Only start the info string after all padding. Another backtick later
// on the line used to make the matcher split long padding three ways.
export const FENCE_OPEN_RE = /^([ \t]*)(`{3,})[ \t]*((?![ \t])[^`]*)$/;

/**
 * Detects if a line was produced by renderCodeBlock
 * (starts with ▎ after stripping ANSI codes)
 */
export function isCodeBlockLine(line: string): boolean {
  if (!line) return false;
  // Strip ANSI codes and check if starts with gutter character
  const stripped = line.replace(/\x1b\[[0-9;]*m/g, "");
  return stripped.startsWith(CODE_GUTTER);
}

/**
 * Detects closing fence (at least as many backticks as opening).
 *
 * Like FENCE_OPEN_RE, this accepts arbitrary leading indentation so fenced
 * blocks nested inside list items close correctly without a full markdown block
 * parser.
 */
export function isFenceClose(line: string, fenceLen: number): boolean {
  const m = line.match(/^[ \t]*(`{3,})[ \t]*$/);
  return m != null && m[1].length >= fenceLen;
}

/**
 * Strips up to the opening fence's indentation from a code content line.
 * This mirrors the effect of list-container indentation for the simple fenced
 * blocks the TUI supports.
 */
export function stripFenceIndent(line: string, openingIndent: string): string {
  let i = 0;
  while (i < openingIndent.length && i < line.length && line[i] === openingIndent[i]) {
    i++;
  }
  return line.slice(i);
}

/**
 * Renders code block lines with syntax highlighting, gutter, and wrap metadata.
 */
export function renderCodeBlockWrapped(
  codeLines: string[],
  language: string,
  maxWidth: number,
  previous?: StreamingFence,
  onStreamingFence?: (fence: StreamingFence) => void,
): CodeBlockRenderResult {
  const lines: string[] = [];
  const cont: boolean[] = [];
  const join: string[] = [];
  const copy: WrapCopyLine[] = [];
  const hasLang = language && isLanguageSupported(language);
  const prior = previous?.language === language && previous.width === maxWidth ? previous : undefined;
  const starts = onStreamingFence ? [] as number[] : undefined;
  const displayLang = language || "";
  const gutterPrefix = FG_SYN_GUTTER + CODE_GUTTER + " ";
  const codeWidth = Math.max(1, maxWidth - 2);

  const push = (line: string, isContinuation: boolean, copyLine: WrapCopyLine) => {
    lines.push(line);
    cont.push(isContinuation);
    join.push("");
    copy.push(copyLine);
  };

  // Language label line (if language specified)
  if (displayLang) {
    push(gutterPrefix + FG_SYN_LABEL + displayLang, false, { text: "", displayStart: 2, skip: true });
  }

  // Code content lines
  for (let index = 0; index < codeLines.length; index++) {
    starts?.push(lines.length);
    const line = codeLines[index];
    if (line === "") {
      push(gutterPrefix, false, { text: "", displayStart: 2 });
      continue;
    }

    // Reuse whole rows before measuring. An append can join the last
    // grapheme or change whether it fit on the preceding row, so measure
    // the final two rows of a growing line again.
    let offset = 0;
    const old = prior?.source[index];
    if (prior && old && line.startsWith(old)) {
      const complete = line.length === old.length;
      const first = prior.starts[index];
      const end = prior.starts[index + 1] - (complete ? 0 : 2);
      for (let row = first; row < end; row++) {
        push(prior.lines[row], row > first, prior.copy[row]);
        offset += prior.copy[row].text.length;
      }
      if (complete) continue;
    }
    const chunks = breakCodeLine(line.slice(offset), codeWidth);
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      // Highlighting is local to one wrapped chunk. Its continuation
      // status can change even when its text and colors stay the same.
      const row = lines.length;
      const continuation = offset > 0 || i > 0;
      if (prior?.copy[row]?.text === chunk) {
        push(prior.lines[row], continuation, prior.copy[row]);
        continue;
      }
      // Wrapped chunks of a growing single line also outlive their source.
      const text = onStreamingFence && chunk.length < line.length ? independentText(chunk) : chunk;
      const rendered = hasLang
        ? gutterPrefix + highlightLine(text, language)
        : gutterPrefix + FG_WHITE + text;
      push(rendered, continuation, { text, displayStart: 2 });
    }
  }

  if (onStreamingFence && starts) {
    starts.push(lines.length);
    onStreamingFence({ language, width: maxWidth, source: codeLines, starts, lines, copy });
  }
  return { lines, cont, join, copy };
}

/**
 * Renders code block lines with syntax highlighting and gutter.
 */
export function renderCodeBlock(
  codeLines: string[],
  language: string,
  maxWidth: number
): string[] {
  return renderCodeBlockWrapped(codeLines, language, maxWidth).lines;
}

/**
 * Breaks a code line into chunks that fit within the given width.
 * Uses the shared hardBreak for the actual splitting.
 */
function breakCodeLine(line: string, width: number): string[] {
  if (termWidth(line) <= width) return [line];
  const result: string[] = [];
  const tail = hardBreak(line, width, result);
  if (tail) result.push(tail);
  return result;
}
