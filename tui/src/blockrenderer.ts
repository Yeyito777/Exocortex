/**
 * Rendering for individual conversation message blocks and lightweight system/user
 * message fragments.
 *
 * The conversation builder composes anchored history rows; this module owns the
 * display details for blocks so styling, wrapping, and block render caching do
 * not leak into viewport/anchor bookkeeping.
 */

import { paintRefs, projectChats, rowRefs, type ChatRef, type ChatTitles } from "./chatrefs";
import { DEFAULT_BUBBLE_SIDE, type BubbleSide } from "./chatbubbles";
import { exoCallDetail, type Block, type ExternalToolStyle, type ImageAttachment, type ToolDisplayInfo } from "./messages";
import { formatSize, imageLabel } from "./clipboard";
import { markdownWordWrap } from "./markdown";
import { theme } from "./theme";
import { wrapAnsiLine } from "./ansiwrap";
import { sanitizeUntrustedText, sanitizeUntrustedTextKeepingSgr } from "./terminaltext";
import { fitWrappedRow, termWidth, truncateToWidth } from "./textwidth";
import { rowFlow, wordWrap, type WrapCopyLine, type WrapImage, type WrapResult } from "./textwrap";
import { createDisplayMathImageRenderer, mathImageCacheKey, mathImageGeneration, type DisplayMathImageRenderer } from "./mathimages";
import { renderToolCallLogicalLines, type ToolCallLogicalLine } from "./toolcalllogical";
import { resolveToolDisplay } from "./toolstyles";
import { chronoCallLine, formatChronoProgress, type ChronoCallProgress } from "@exocortex/shared/chrono";
import { CODE_GUTTER, type StreamingFence } from "./markdown/codeblocks";
import { formatMarkdownChunks } from "./markdown/formatting";
import type { StreamingTable } from "./markdown/tables";
import type { MarkdownPrefix, StreamingParagraph } from "./markdown/wordwrap";
import { highlightLine } from "./markdown/highlight";
import { RehydratedRenderCache } from "./rehydrated-render-cache";

interface MarkdownStream {
  previous?: BlockCacheEntry;
  sourceLines?: string[];
  paragraph?: StreamingParagraph;
  prefix?: MarkdownPrefix;
  fence?: StreamingFence;
  table?: StreamingTable;
}

interface BlockCacheEntry {
  titles?: ChatTitles;
  sourceLines?: string[];
  paragraph?: StreamingParagraph;
  prefix?: MarkdownPrefix;
  fence?: StreamingFence;
  table?: StreamingTable;
  /** Exact mutable source content at render time (detects rewrites, not just growth). */
  contentKey: string;
  /** The block fields `contentKey` was derived from, compared by identity first. */
  sourceRefs: BlockSourceRefs;
  /** Terminal content width used for wrapping. */
  width: number;
  /** Whether a tool call or result is expanded. */
  showToolOutput: boolean;
  /** Error styling for a result or its matching call. */
  toolErrored: boolean;
  /** Theme name used to produce ANSI styling. */
  themeName: string;
  /** Tool style registries used by tool_call rendering. */
  toolRegistryRef: ToolDisplayInfo[];
  externalToolStylesRef: ExternalToolStyle[];
  /** Display-math image environment ("" when this caller renders math as text). */
  mathKey: string;
  /** A Chrono call's progress text while it runs and whether its target shows. */
  chronoKey: string;
  /** Whether a tool call rendered as the folded view's one row. */
  foldedRow: boolean;
  /** Math image generation when rendered; only matters while `result.mathPending`. */
  mathGeneration: number;
  /** Cached render result. */
  result: WrapResult;
}

const blockRenderCache = new WeakMap<Block, BlockCacheEntry>();
const NOTHING: WrapResult = { lines: [], cont: [], join: [], copy: [], links: [] };
const rehydratedBlockRenderCache = new RehydratedRenderCache<BlockCacheEntry>();

/**
 * The length of a string, joined. One put together from pieces keeps them all,
 * several times its size, until all of it is read: a row, until it is drawn.
 */
function joinedLength(text: string): number {
  // charCodeAt() reads one piece only; a search has to join them.
  return Math.max(text.length, text.indexOf("\0"));
}

function wrapResultBytes(result: WrapResult): number {
  // Account for strings plus row/copy/link array objects without serializing the
  // entire rendered history just to decide whether to cache it.
  let bytes = result.lines.length * 256;
  for (const line of result.lines) bytes += joinedLength(line) * 2;
  for (const line of result.copy ?? []) bytes += joinedLength(line?.text ?? "") * 2;
  for (const spans of result.links ?? []) {
    for (const span of spans ?? []) bytes += 128 + span.target.length * 2;
  }
  // The result keeps PNGs alive even after the math cache evicts them.
  // Each base64 string is ASCII and shared across all rows of the image.
  if (result.images) {
    const seen = new Set<WrapImage["kitty"]>();
    for (const row of result.images) {
      if (!row || seen.has(row.image.kitty)) continue;
      seen.add(row.image.kitty);
      bytes += row.image.kitty.base64.length;
    }
  }
  return bytes;
}

interface UserMessageCacheEntry {
  titles?: ChatTitles;
  text: string;
  cols: number;
  imagesKey: string;
  themeName: string;
  background: string;
  side: BubbleSide;
  result: WrapResult;
  flowDocument: UserMessageFlowDocument;
  flow: { starts: UserMessageFlowCursor[]; end: UserMessageFlowCursor; texts: UserMessageRowText[] } | null;
}

const userMessageRenderCache = new WeakMap<object, UserMessageCacheEntry>();

function imageAttachmentsKey(images: ImageAttachment[] | undefined): string {
  if (!images?.length) return "";
  return images.map(img => `${img.mediaType}:${img.sizeBytes}`).join("|");
}

type BlockSourceRefs = readonly unknown[];

/**
 * The fields that make up a block's content key. Block fields are replaced, not
 * mutated in place, so identical references mean identical content without
 * re-serializing a tool call's (possibly huge) input on every frame.
 */
function blockSourceRefs(block: Block): BlockSourceRefs {
  switch (block.type) {
    case "thinking":
    case "text":
      return [block.text];
    case "tool_call":
      return [block.toolName, block.summary, block.input, block.presentation];
    case "tool_result":
      return [block.isError, block.output];
  }
}

function sameSourceRefs(refs: BlockSourceRefs, block: Block): boolean {
  switch (block.type) {
    case "thinking":
    case "text":
      return refs[0] === block.text;
    case "tool_call":
      return refs[0] === block.toolName && refs[1] === block.summary
        && refs[2] === block.input && refs[3] === block.presentation;
    case "tool_result":
      return refs[0] === block.isError && refs[1] === block.output;
  }
}

const NO_SOURCE_REFS: BlockSourceRefs = [];

/** Exact mutable block content — used for cache invalidation. */
function blockContentKey(block: Block): string {
  switch (block.type) {
    case "thinking":
    case "text":
      return block.text;
    case "tool_call":
      return JSON.stringify([block.toolName, block.summary, block.input, block.presentation ?? null]);
    case "tool_result":
      // The error flag is checked separately. A prefix would duplicate the
      // entire output when hashing the key, and keep that copy in the cache.
      return block.output;
  }
}

function callLocalBashStyles(block: Extract<Block, { type: "tool_call" }>): ExternalToolStyle[] {
  const styles = block.presentation?.bashStyles;
  if (!Array.isArray(styles)) return [];
  return styles.slice(0, 16).filter((style): style is ExternalToolStyle => (
    !!style
    && typeof style === "object"
    && typeof style.cmd === "string"
    && style.cmd.length > 0
    && style.cmd.length <= 1_024
    && !/[\u0000-\u001f\u007f-\u009f]/.test(style.cmd)
    && typeof style.label === "string"
    && style.label.length > 0
    && style.label.length <= 64
    && !/[\u0000-\u001f\u007f-\u009f]/.test(style.label)
    && typeof style.color === "string"
    && /^#[0-9a-fA-F]{6}$/.test(style.color)
  ));
}

export interface ChronoCallView {
  progress?: ChronoCallProgress;
  showTarget?: boolean;
}

function isChronoCallBlock(block: Block): block is Extract<Block, { type: "tool_call" }> {
  return block.type === "tool_call" && block.toolName === "chrono" && !block.elided
    && (block.input.action === "wait" || block.input.action === "sleep");
}

/**
 * A Chrono sleep or wait as one line: `Chrono wait: <what>` with the what
 * emphasized and `· up to 45m` dim after it, or `Chrono waiting on <what>`
 * with `· 12m of 45m` while it runs.
 */
function chronoCallLogicalLine(
  block: Extract<Block, { type: "tool_call" }>,
  toolRegistry: ToolDisplayInfo[],
  progress: ChronoCallProgress | undefined,
): ToolCallLogicalLine | null {
  if (!isChronoCallBlock(block)) return null;
  const line = chronoCallLine(block.input, { subject: block.presentation?.subject, progress });
  if (!line) return null;
  const display = resolveToolDisplay("chrono", "", toolRegistry);
  const what = sanitizeUntrustedText(line.what).replace(/\s+/g, " ");
  const head = `${display.label} ${line.head}`;
  return {
    display,
    text: `${head}${what}`.trimEnd(),
    hasLabel: true,
    ...(what ? { strongFrom: head.length } : {}),
    ...(line.meta ? { meta: `· ${line.meta}` } : {}),
  };
}

/**
 * An `exo` call shows its full text. History persisted its display summary
 * when the call was made, and older summaries cut a message at 100
 * characters; the call's input still holds all of it.
 */
function toolCallSummary(block: Extract<Block, { type: "tool_call" }>): string {
  const input = block.toolName === "exo" && !block.presentation?.detail ? block.input : undefined;
  if (input && ["subagent", "message", "status", "restart", "abort"].some(key => input[key] !== undefined)) return exoCallDetail(input);
  return block.summary;
}

/**
 * A non-shell tool call longer than this many rows (e.g. a long `exo`
 * subagent prompt) shows only its first COLLAPSED_TOOL_CALL_ROWS while tool
 * output is collapsed; shorter ones wrap in full like shell commands.
 */
const COLLAPSE_TOOL_CALL_AFTER_ROWS = 12;
const COLLAPSED_TOOL_CALL_ROWS = 8;
const SHELL_TOOL_NAMES = new Set(["bash", "Bash", "exec_command"]);

/**
 * Shell commands always render in full. Other tool calls whose detail is long
 * collapse behind the tool-output toggle instead of flooding the chat;
 * expanding it shows every row. A call with a body block (an `exo` prompt or
 * message) leaves the cap to that block, as a heredoc's is.
 */
function collapseLongToolCallDetail(
  toolName: string,
  hasPayload: boolean,
  showToolOutput: boolean,
  firstRow: number,
  lines: string[],
  cont: boolean[],
  join: string[],
  copy: NonNullable<WrapResult["copy"]>,
): void {
  const rows = lines.length - firstRow;
  if (showToolOutput || hasPayload || SHELL_TOOL_NAMES.has(toolName) || rows <= COLLAPSE_TOOL_CALL_AFTER_ROWS) return;
  const hidden = rows - COLLAPSED_TOOL_CALL_ROWS;
  const keep = firstRow + COLLAPSED_TOOL_CALL_ROWS;
  for (const rows of [lines, cont, join, copy]) rows.length = keep;
  lines.push(`  ${theme.dim}… +${hidden} more lines (ctrl+i to expand)${theme.reset}`);
  cont.push(false);
  join.push("");
  copy.push(null);
}

/** Payload rows sit under the command, behind a gutter in the receiving tool's colour. */
const PAYLOAD_INDENT = "    ";
const PAYLOAD_GUTTER = `${CODE_GUTTER} `;

/**
 * Render one heredoc/stdin payload block. Long bodies collapse behind the
 * tool-output toggle like long tool-call details; the closing delimiter stays.
 */
function renderToolCallPayload(
  entries: ToolCallLogicalLine[],
  contentWidth: number,
  showToolOutput: boolean,
  lines: string[],
  cont: boolean[],
  join: string[],
  copy: NonNullable<WrapResult["copy"]>,
): void {
  const { block } = entries[0].payload!;
  const fg = entries[0].display.fg;
  const isTool = block.kind === "tool";
  const gutter = `${PAYLOAD_INDENT}${isTool ? fg : theme.muted}${PAYLOAD_GUTTER}${theme.reset}`;
  const width = Math.max(1, contentWidth - PAYLOAD_INDENT.length - PAYLOAD_GUTTER.length);
  const push = (text: string, isCont: boolean, joiner: string) => {
    lines.push(`${gutter}${text}${theme.reset}`);
    cont.push(isCont);
    join.push(joiner);
    copy.push(null);
  };

  const body: WrapResult[] = [];
  let bodyRows = 0;
  for (const entry of entries) {
    if (entry.payload!.role !== "body") continue;
    const wrapped = wordWrap(entry.text, width);
    // Keep counting for the size note, but don't retain hidden rows.
    if (showToolOutput || bodyRows < COLLAPSE_TOOL_CALL_AFTER_ROWS) body.push(wrapped);
    bodyRows += wrapped.lines.length;
  }
  const collapse = !showToolOutput && bodyRows > COLLAPSE_TOOL_CALL_AFTER_ROWS;

  const title = entries.find(entry => entry.payload!.role === "title");
  if (title) {
    const label = title.display.label;
    push(`${fg}${theme.bold}${label}${theme.boldOff}${theme.dim}${title.text.slice(label.length)}`, false, "");
  }
  let left = collapse ? COLLAPSED_TOOL_CALL_ROWS : bodyRows;
  for (const w of body) {
    if (left <= 0) break;
    // Markdown spans may close offscreen. Syntax highlighting, however, is
    // independent per chunk, even for a single very long source line.
    const markdown = isTool && block.markdown ? formatMarkdownChunks(w.lines, w.join, `${theme.reset}${fg}`) : null;
    for (let j = 0; j < w.lines.length && left > 0; j++, left--) {
      const line = w.lines[j]!;
      const styled = isTool ? fg + (markdown?.[j] ?? line)
        : block.language ? highlightLine(line, block.language) : theme.muted + line;
      push(styled, w.cont[j]!, w.join[j]!);
    }
  }
  if (collapse) push(`${theme.dim}… +${bodyRows - COLLAPSED_TOOL_CALL_ROWS} more lines (ctrl+i to expand)`, false, "");
  const end = entries.find(entry => entry.payload!.role === "end");
  if (end) push(`${theme.dim}${end.text}`, false, "");
}

/** Columns of the command a folded row keeps before it drops its size note. */
const FOLDED_ROW_MIN_COMMAND_COLS = 12;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The command a shell call runs, as its input holds it. */
function shellCommand(block: Extract<Block, { type: "tool_call" }>): string | null {
  if (!SHELL_TOOL_NAMES.has(block.toolName)) return null;
  const command = block.input.command ?? block.input.cmd;
  return typeof command === "string" && command.trim() ? sanitizeUntrustedText(command) : null;
}

/**
 * A tool call as the folded view's one row: its label and the first line of
 * its command (or of an `exo` call's text), cut with "…" to the width,
 * then a dim note of what the row leaves out. A shell row is the command's
 * first source line under the label of the tool it feeds. Whole-row copies
 * (yy, a line or message yank) give the whole call; a charwise one what shows.
 */
function foldedToolCallRow(
  block: Extract<Block, { type: "tool_call" }>,
  logical: ToolCallLogicalLine[],
  fullRows: number,
  contentWidth: number,
  toolCallErrored: boolean,
): { line: string; copy: WrapCopyLine } {
  const commands = logical.filter(entry => !entry.payload);
  const body = logical.filter(entry => entry.payload?.role === "body");
  const head = commands.find(entry => entry.text.trim()) ?? commands[0] ?? logical[0]!;
  const meta = commands.find(entry => entry.meta)?.meta ?? "";
  const command = shellCommand(block);
  let display = head.display;
  let headText = head.text.split("\n")[0]!;
  let more: boolean;
  let note: string;
  if (command !== null) {
    display = logical.find(entry => entry.payload?.block.kind === "tool")?.display
      ?? commands.find(entry => entry.hasLabel && entry.display.cmd)?.display
      ?? head.display;
    const lines = command.split("\n").filter(line => line.trim());
    const first = lines[0]!.trim();
    const cmd = display.cmd;
    headText = cmd && (first === cmd || first.startsWith(`${cmd} `)) ? `${display.label}${first.slice(cmd.length)}` : `${display.label} ${first}`;
    more = lines.length > 1;
    note = body.length > 0 ? `+ ${plural(body.length, "line")} of input` : plural(fullRows, "row");
  } else {
    const lines = commands.reduce((count, entry) => count + entry.text.split("\n").length, 0);
    more = lines > 1 || body.length > 0;
    note = body.length > 0 ? plural(body.length, "line") : lines > 1 ? plural(lines, "line") : plural(fullRows, "row");
  }
  // A non-shell call's body (an `exo` prompt or message) is its text: its first
  // line follows, in the colour its full view draws the body in.
  const asideEntry = command === null ? body.find(entry => entry.text.trim()) : undefined;
  const aside = asideEntry?.text.trim() ?? "";
  const asideColour = asideEntry?.payload?.block.kind === "tool" ? asideEntry.display.fg : theme.muted;
  const budget = Math.max(1, contentWidth - 2 - (toolCallErrored ? 2 : 0));
  const room = (tail: string) => tail ? budget - 2 - termWidth(tail) : budget;
  // A dim tail goes only whole, and only while the command keeps a few columns.
  const fits = (tail: string) => room(tail) >= Math.min(termWidth(headText), FOLDED_ROW_MIN_COMMAND_COLS);
  const whole = !more && termWidth(headText) <= room(meta);
  // Nothing left out (the command fits, only its parameters wrapped): no note.
  const tail = [whole ? [meta] : [meta, note], whole ? [] : [note]]
    .map(parts => parts.filter(Boolean).join("  "))
    .find(candidate => !candidate || fits(candidate)) ?? "";
  const text = truncateToWidth(headText, room(tail));
  const asideRoom = room(tail) - termWidth(text) - 2;
  const asideText = aside && text === headText && asideRoom >= 2 ? truncateToWidth(aside, asideRoom) : "";

  // The label in bold, as far as the cut leaves it (with its "…" on a very narrow screen).
  const label = head.hasLabel || command !== null ? text.slice(0, display.label.length) : "";
  const strongFrom = command === null ? head.strongFrom ?? Infinity : Infinity;
  const styled = strongFrom >= text.length ? text : `${text.slice(0, strongFrom)}${theme.bold}${text.slice(strongFrom)}${theme.boldOff}`;
  const fg = display.fg;
  let line = label
    ? `  ${fg}${theme.bold}${label}${theme.reset}${fg}${styled.slice(label.length)}${theme.reset}`
    : `  ${fg}${styled}${theme.reset}`;
  let plain = text;
  for (const [part, colour] of [[asideText, asideColour], [tail, theme.dim]] as const) {
    if (!part) continue;
    line += `  ${colour}${part}${theme.reset}`;
    plain += `  ${part}`;
  }
  if (toolCallErrored) plain += " ✗";
  // A shell call copies as the command it ran; another as its label, detail and text.
  const full = command ?? logical.map(entry => entry.meta ? `${entry.text}  ${entry.meta}` : entry.text).join("\n");
  return { line, copy: { text: plain, displayStart: 2, source: full } };
}

/** While blocks are laid out ahead: when to stop at the next one that is not yet, and whether one was. */
let layoutAhead: { deadline: number; progressed: boolean } | null = null;
const OUT_OF_TIME = new Error("layout out of time");

/**
 * Run a layout for the blocks it renders only: they are cached for when it is
 * shown, and count as empty here, so that it costs little to get to the next
 * one. Runs until `deadline`, or until its first new block if that is later.
 * Returns whether it finished; if not, running it again gets further.
 */
export function layoutUntil(deadline: number, layout: () => void): boolean {
  layoutAhead = { deadline, progressed: false };
  try {
    layout();
    return true;
  } catch (error) {
    if (error === OUT_OF_TIME) return false;
    throw error;
  } finally {
    layoutAhead = null;
  }
}

/** Reloading a block or appending text gives its references a fresh map
 * even when all the same conversations still have the same titles. */
function sameChatTitles(a?: ChatTitles, b?: ChatTitles): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [id, title] of a) if (b.get(id) !== title) return false;
  return true;
}

export function renderBlockCached(
  block: Block,
  contentWidth: number,
  toolRegistry: ToolDisplayInfo[],
  externalToolStyles: ExternalToolStyle[],
  showToolOutput: boolean,
  toolCallErrored = false,
  /** Draw display math as images (history only: it places them). */
  mathImages = false,
  /**
   * A Chrono sleep or wait: where it stands while it runs, and whether to
   * name its raw target under the line (expanded views).
   */
  chrono: ChronoCallView = {},
  /** The folded view: a tool call takes one row (foldedToolCallRow). */
  foldedRow = false,
  titles?: ChatTitles,
): WrapResult {
  // Hidden results render nothing; do not key a cache on a possibly huge body.
  if (block.type === "tool_result" && !showToolOutput) return NOTHING;
  // Toggling tool output leaves prose, code, math and thinking rows unchanged.
  if (block.type === "text" || block.type === "thinking") showToolOutput = false;
  const mathKey = mathImages && block.type === "text" ? mathImageCacheKey() : "";
  const chronoView = isChronoCallBlock(block) ? chrono : {};
  const chronoKey = `${chronoView.progress ? formatChronoProgress(chronoView.progress) : ""}|${chronoView.showTarget ? 1 : 0}`;
  const toolErrored = block.type === "tool_result" ? block.isError : toolCallErrored;
  const oneRow = foldedRow && block.type === "tool_call";
  const own = blockRenderCache.get(block);
  const sameLayout = (entry: BlockCacheEntry): boolean => entry.width === contentWidth
    && entry.showToolOutput === showToolOutput
    && entry.toolErrored === toolErrored
    && entry.themeName === theme.name
    && entry.toolRegistryRef === toolRegistry
    && entry.externalToolStylesRef === externalToolStyles
    && entry.mathKey === mathKey
    && entry.chronoKey === chronoKey
    && entry.foldedRow === oneRow
    && sameChatTitles(entry.titles, titles)
    && (!entry.result.mathPending || entry.mathGeneration === mathImageGeneration());
  // Fast path: this exact block object with unchanged field references. Every
  // history frame passes here for every loaded block, so it must not
  // serialize or copy content.
  const sameSource = own !== undefined && sameSourceRefs(own.sourceRefs, block);
  if (sameSource && sameLayout(own)) return layoutAhead ? NOTHING : own.result;
  // What changes with every frame is not laid out for good: it takes no part.
  if (layoutAhead && (sameSource || !own) && !chronoView.progress) {
    if (layoutAhead.progressed && performance.now() >= layoutAhead.deadline) throw OUT_OF_TIME;
    layoutAhead.progressed = true;
  }

  const sourceRefs = blockSourceRefs(block);
  const contentKey = blockContentKey(block);
  const rehydratedKey = Bun.hash(contentKey, block.type.length * 2 + Number(toolErrored));
  const cached = own ?? rehydratedBlockRenderCache.get(rehydratedKey);
  if (cached && cached.contentKey === contentKey && sameLayout(cached)) {
    blockRenderCache.set(block, { ...cached, sourceRefs, titles });
    return layoutAhead ? NOTHING : cached.result;
  }

  const mathGeneration = mathImageGeneration();
  const math = mathKey && mathKey !== "text" ? createDisplayMathImageRenderer() : undefined;
  const streaming = own !== undefined && own.contentKey !== contentKey;
  const stream: MarkdownStream | undefined = streaming && block.type === "text"
    ? { previous: sameLayout(own) ? own : undefined }
    : undefined;
  const result = renderBlock(block, contentWidth, toolRegistry, externalToolStyles, showToolOutput, toolCallErrored, math, chronoView, oneRow, stream, titles);
  const entry: BlockCacheEntry = {
    sourceLines: stream?.sourceLines,
    paragraph: stream?.paragraph,
    prefix: stream?.prefix,
    fence: stream?.fence,
    table: stream?.table,
    titles,
    contentKey,
    sourceRefs,
    width: contentWidth,
    showToolOutput,
    toolErrored,
    themeName: theme.name,
    toolRegistryRef: toolRegistry,
    externalToolStylesRef: externalToolStyles,
    mathKey,
    chronoKey,
    foldedRow: oneRow,
    mathGeneration,
    result,
  };
  blockRenderCache.set(block, entry);
  // A block whose content changed in place is streaming; its intermediate
  // prefixes would only evict reusable entries from the shared LRU, as would
  // a running Chrono call's line, which changes with the clock.
  if (!streaming && !chronoView.progress) {
    rehydratedBlockRenderCache.set(rehydratedKey, { ...entry, sourceRefs: NO_SOURCE_REFS }, contentKey.length * 2 + wrapResultBytes(result));
  }
  return layoutAhead ? NOTHING : result;
}

/** Scan from the end so an internal run of blank lines is never retried
 * from every newline in the run. Expanded tool output keeps leading rows. */
function trimNewlines(text: string, leading: boolean): string {
  let start = 0;
  let end = text.length;
  if (leading) while (start < end && text[start] === "\n") start++;
  while (end > start && text[end - 1] === "\n") end--;
  return text.slice(start, end);
}

function renderBlock(
  block: Block,
  contentWidth: number,
  toolRegistry: ToolDisplayInfo[],
  externalToolStyles: ExternalToolStyle[],
  showToolOutput: boolean,
  toolCallErrored: boolean,
  math?: DisplayMathImageRenderer,
  chrono: ChronoCallView = {},
  foldedRow = false,
  stream?: MarkdownStream,
  titles?: ChatTitles,
): WrapResult {
  const lines: string[] = [];
  const cont: boolean[] = [];
  const join: string[] = [];
  const copy: WrapResult["copy"] = [];
  const links: NonNullable<WrapResult["links"]> = [];
  const flow: NonNullable<WrapResult["flow"]> = [];
  const images: NonNullable<WrapResult["images"]> = [];

  switch (block.type) {
    case "thinking": {
      // Claude ends each thinking block with "\n\n"; edge newlines would render
      // as blank rows before the next block.
      const text = trimNewlines(sanitizeUntrustedText(block.text), true);
      if (!text.trim()) break;
      const w = wordWrap(text, contentWidth);
      for (let i = 0; i < w.lines.length; i++) {
        lines.push(`  ${theme.dim}${theme.italic}${w.lines[i]}${theme.reset}`);
        flow.push(rowFlow("  ", w.cont[i] ? w.join[i] : null));
        cont.push(w.cont[i]);
        join.push(w.join[i]);
        copy.push(null);
      }
      break;
    }
    case "text": {
      const text = sanitizeUntrustedText(block.text).replace(/^\n+/, "");
      const isHint = text.startsWith("[Context:");

      if (isHint) {
        // Context hints: plain dim text, no markdown processing
        const w = wordWrap(text, contentWidth);
        for (let i = 0; i < w.lines.length; i++) {
          lines.push(`  ${theme.dim}${w.lines[i]}${theme.reset}`);
          flow.push(rowFlow("  ", w.cont[i] ? w.join[i] : null));
          cont.push(w.cont[i]);
          join.push(w.join[i]);
          copy.push(null);
        }
      } else {
        // Assistant text blocks: full markdown rendering.
        // markdownWordWrap handles code blocks, tables, HRs, inline
        // formatting, and word wrapping — output is fully formatted.
        const md = markdownWordWrap(text, contentWidth, theme.reset, {
          previousLines: stream?.previous?.sourceLines,
          onStreamingLines: stream ? lines => { stream.sourceLines = lines; } : undefined,
          previousParagraph: stream?.previous?.paragraph,
          onStreamingParagraph: stream ? paragraph => { stream.paragraph = paragraph; } : undefined,
          displayMath: math?.render,
          titles,
          trackPrefix: !!stream,
          previousPrefix: stream?.previous?.prefix,
          previousFence: stream?.previous?.fence,
          onStreamingFence: stream ? fence => { stream.fence = fence; } : undefined,
          previousTable: stream?.previous?.table,
          onStreamingTable: stream ? table => { stream.table = table; } : undefined,
        });
        if (stream) stream.prefix = md.prefix;
        if (md.reusedRows && stream?.previous) {
          const prior = stream.previous.result;
          for (let row = 0; row < md.reusedRows; row++) {
            lines.push(prior.lines[row]);
            cont.push(prior.cont[row]);
            join.push(prior.join[row]);
            copy.push(prior.copy?.[row] ?? null);
            links.push(prior.links?.[row] ?? []);
            flow.push(prior.flow?.[row]);
          }
        }
        const indented = new Map<WrapImage, WrapImage>();
        for (let i = 0; i < md.lines.length; i++) {
          const imageRow = md.images?.[i];
          if (imageRow) {
            let image = indented.get(imageRow.image);
            if (!image) indented.set(imageRow.image, image = { ...imageRow.image, col: imageRow.image.col + 2 });
            images[lines.length] = { image, row: imageRow.row };
          }
          links[lines.length] = (md.links?.[i] ?? []).map(span => ({ ...span, start: span.start + 2, end: span.end + 2 }));
          const rowInParagraph = md.flow[i];
          flow[lines.length] = rowInParagraph && rowFlow(`  ${rowInParagraph.prefix}`, rowInParagraph.join);
          lines.push(`  ${md.lines[i]}`);
          cont.push(md.cont[i]);
          join.push(md.join[i]);
          const copyLine = md.copy?.[i] ?? null;
          copy.push(copyLine ? { ...copyLine, displayStart: copyLine.displayStart + 2 } : null);
        }
      }
      break;
    }
    case "tool_call": {
      const summary = sanitizeUntrustedText(toolCallSummary(block));
      const localStyles = callLocalBashStyles(block);
      const localToolRegistry = block.presentation?.toolStyle
        ? [block.presentation.toolStyle, ...toolRegistry.filter((tool) => tool.name !== block.presentation!.toolStyle!.name)]
        : toolRegistry;
      const chronoLine = chronoCallLogicalLine(block, localToolRegistry, chrono.progress);
      const logical = chronoLine ? [chronoLine] : renderToolCallLogicalLines(
        block.toolName,
        summary,
        localToolRegistry,
        localStyles.length > 0 ? [...localStyles, ...externalToolStyles] : externalToolStyles,
        block.input,
      );

      const firstRow = lines.length;
      let foldedPayloadLines = 0;
      for (let k = 0; k < logical.length; k++) {
        const entry = logical[k];
        if (entry.payload) {
          let end = k + 1;
          while (end < logical.length && logical[end].payload?.block === entry.payload.block) end++;
          // Folded calls report body source lines, never their wrapped height.
          // Without a body, each title and terminator occupies exactly one row.
          if (foldedRow && logical.length > 1) foldedPayloadLines += end - k;
          else renderToolCallPayload(logical.slice(k, end), contentWidth, showToolOutput, lines, cont, join, copy);
          k = end - 1;
          continue;
        }
        const w = wordWrap(entry.text, contentWidth - 2);
        // Emphasis runs from strongFrom on the first row to the end of the text.
        const strongFrom = entry.strongFrom === undefined ? Infinity : Math.min(entry.strongFrom, w.lines[0]?.length ?? 0);
        const strong = (row: string, from: number) => from >= row.length
          ? row
          : `${row.slice(0, from)}${theme.bold}${row.slice(from)}${theme.boldOff}`;
        for (let j = 0; j < w.lines.length; j++) {
          if (entry.hasLabel && j === 0) {
            const label = entry.display.label;
            const rest = strong(w.lines[0], strongFrom).slice(label.length);
            lines.push(`  ${entry.display.fg}${theme.bold}${label}${theme.reset}${entry.display.fg}${rest}${theme.reset}`);
          } else {
            lines.push(`  ${entry.display.fg}${j === 0 ? strong(w.lines[0], strongFrom) : strongFrom < Infinity ? strong(w.lines[j], 0) : w.lines[j]}${theme.reset}`);
          }
          cont.push(w.cont[j]);
          join.push(w.join[j]);
          copy.push(null);
        }
        if (entry.meta) {
          // After the entry's first source line: a multi-line command is one entry.
          let j = 1;
          while (j < w.lines.length && w.cont[j]) j++;
          const row = lines.length - w.lines.length + j - 1;
          if (termWidth(w.lines[j - 1] ?? "") + 4 + termWidth(entry.meta) <= contentWidth) {
            lines[row] += `  ${theme.dim}${entry.meta}${theme.reset}`;
          } else {
            lines.splice(row + 1, 0, `  ${theme.dim}${entry.meta}${theme.reset}`);
            cont.splice(row + 1, 0, false);
            join.splice(row + 1, 0, "");
            copy.splice(row + 1, 0, null);
          }
        }
      }
      const fullRows = lines.length - firstRow + foldedPayloadLines;
      if (foldedRow && fullRows > 1) {
        const row = foldedToolCallRow(block, logical, fullRows, contentWidth, toolCallErrored);
        for (const rows of [lines, cont, join, copy]) rows.length = firstRow;
        lines.push(toolCallErrored ? `${row.line} ${theme.error}✗${theme.reset}` : row.line);
        cont.push(false);
        join.push("");
        copy.push(row.copy);
        break;
      }
      collapseLongToolCallDetail(block.toolName, logical.some(entry => entry.payload), showToolOutput, firstRow, lines, cont, join, copy);
      if (toolCallErrored && lines.length > 0) {
        lines[lines.length - 1] += ` ${theme.error}✗${theme.reset}`;
      }
      // Expanded, a wait names its raw target under the line.
      const target = chronoLine && (showToolOutput || chrono.showTarget) && block.input.action === "wait" && typeof block.input.task_id === "string"
        ? sanitizeUntrustedText(block.input.task_id.trim()) : "";
      if (target) {
        for (const row of wordWrap(`task ${target}`, Math.max(1, contentWidth - 4)).lines) {
          lines.push(`    ${theme.dim}${row}${theme.reset}`);
          cont.push(false);
          join.push("");
          copy.push(null);
        }
      }
      break;
    }
    case "tool_result": {
      if (!showToolOutput) break;
      const fg = block.isError ? theme.error : theme.dim;
      const symbol = block.isError ? "✗" : "↳";
      const firstPrefix = `  ${symbol} `;
      const contPrefix = "    ";
      const trimmed = trimNewlines(sanitizeUntrustedText(block.output), false);
      const outputLines = trimmed.split("\n");

      let first = true;
      for (const ol of outputLines) {
        const w = wordWrap(ol, contentWidth - contPrefix.length);
        for (let i = 0; i < w.lines.length; i++) {
          const prefix = first ? firstPrefix : contPrefix;
          first = false;
          lines.push(`${fg}${prefix}${w.lines[i]}${theme.reset}`);
          cont.push(w.cont[i]);
          join.push(w.join[i]);
          copy.push(null);
        }
      }
      break;
    }
  }

  return {
    lines, cont, join, copy, links, flow,
    ...(images.length > 0 ? { images } : {}),
    ...(math?.pending ? { mathPending: true } : {}),
  };
}

const USER_BUBBLE_PADDING = 1;
/** Blank columns between his bubble and the history's edge, on whichever side it sits. */
export const USER_BUBBLE_MARGIN = 2;
/** His bubble's widest share of the pane, like a messaging app's: a long message stays on his side. */
const USER_BUBBLE_MAX_SHARE = 0.7;
const adaptiveUserBubbleWidthCache = new WeakMap<UserMessageFlowDocument, Map<number, number>>();

interface UserTextRowTake {
  text: string;
  textWidth: number;
  sourceStart: number;
  nextOffset: number;
}

export interface UserMessageFlowCursor {
  /**
   * Source-row index: the hard lines of sanitizedText.split("\n") first, then
   * one display-only row per attachment badge.
   */
  lineIndex: number;
  /** UTF-16 offset within that hard line (always 0 for badges). */
  offset: number;
}

export interface UserMessageFlowDocument {
  refs?: ChatRef[][];
  text: string;
  /** Hard lines of the sanitized text; empty when the message has no text. */
  hardLines: string[];
  /** Attachment badges (e.g. "📎 PNG (93.1 KB)"), rendered dim below the text. */
  badges: string[];
}

/** Where a bubble row's text sits in its plain (ANSI-stripped) line. */
export interface UserMessageRowText {
  /** UTF-16 index of the first text character in the plain line. */
  col: number;
  /** UTF-16 length of the text, which starts at the row's source cursor. */
  length: number;
}

export interface AdaptiveUserMessageRow {
  line: string;
  /** Width-independent position in the sanitized user-message text. */
  sourceStart: UserMessageFlowCursor;
  /** Position at which the following row should resume. */
  nextCursor: UserMessageFlowCursor;
  text: UserMessageRowText;
}

/** One laid-out bubble row before alignment and background are applied. */
interface UserBubbleRow {
  text: string;
  textWidth: number;
  sourceStart: UserMessageFlowCursor;
  nextCursor: UserMessageFlowCursor;
  cols: number;
  /** Continues a hard line that wrapped (copy/yank joins it to the previous row). */
  cont: boolean;
  join: string;
  refs?: ChatRef[];
  badge: boolean;
}

function createUserMessageFlowDocument(text: string, images?: ImageAttachment[], titles?: ChatTitles): UserMessageFlowDocument {
  const sanitized = sanitizeUntrustedText(text);
  const hardLines = sanitized ? sanitized.split("\n") : [];
  const refs = titles ? hardLines.map((line, i) => {
    const projected = projectChats(line, titles);
    hardLines[i] = projected.text;
    return projected.refs;
  }) : undefined;
  return {
    text: refs ? hardLines.join("\n") : sanitized,
    hardLines, refs,
    badges: (images ?? []).map(img => `📎 ${imageLabel(img.mediaType)} (${formatSize(img.sizeBytes)})`),
  };
}

function userMessageFlowEnd(document: UserMessageFlowDocument): UserMessageFlowCursor {
  return { lineIndex: document.hardLines.length + document.badges.length, offset: 0 };
}

/** The widest a bubble gets (padding included): ~70% of the pane, never past its right margin. */
export function userBubbleMaxWidth(cols: number): number {
  return Math.max(1, Math.min(cols - USER_BUBBLE_MARGIN - 1, Math.round(cols * USER_BUBBLE_MAX_SHARE)));
}

function userBubbleInnerWidth(cols: number): number {
  return Math.max(1, userBubbleMaxWidth(cols) - USER_BUBBLE_PADDING * 2);
}

/**
 * Bubble width for the complete message at one viewport width.
 *
 * Adaptive viewport rendering may receive only the visible source range of a
 * message. Deriving its bubble width from those rows makes the background
 * shrink as wider, off-screen rows are scrolled away, so always measure a
 * constant-width layout of the complete source document instead.
 */
function fullUserMessageBubbleWidth(document: UserMessageFlowDocument, cols: number, knownContentWidth?: number): number {
  let widthsByCols = adaptiveUserBubbleWidthCache.get(document);
  if (!widthsByCols) {
    widthsByCols = new Map();
    adaptiveUserBubbleWidthCache.set(document, widthsByCols);
  }
  const cached = widthsByCols.get(cols);
  if (cached !== undefined) return cached;

  const longestLine = knownContentWidth
    ?? layoutUserMessageRows(document, { lineIndex: 0, offset: 0 }, userMessageFlowEnd(document), () => cols)
      .reduce((max, row) => Math.max(max, row.textWidth), 0);
  const bubbleWidth = Math.min(userBubbleMaxWidth(cols), longestLine + USER_BUBBLE_PADDING * 2);
  widthsByCols.set(cols, bubbleWidth);
  return bubbleWidth;
}

function trimUserTextStart(text: string, start: number, end: number): number {
  let cursor = start;
  while (cursor < end) {
    const cp = text.codePointAt(cursor)!;
    const char = String.fromCodePoint(cp);
    if (char.trimStart() !== "") break;
    cursor += cp > 0xFFFF ? 2 : 1;
  }
  return cursor;
}

/**
 * Consume one word-wrapped row while retaining the source offset of the next
 * row. Break choice matches textwrap.wordWrap, including its preference for a
 * space just past the width (a row that ends exactly at the width).
 */
function takeUserTextRow(text: string, sourceStart: number, sourceEnd: number, width: number): UserTextRowTake {
  const [fitEnd, fitWidth] = fitWrappedRow(text, sourceStart, Math.max(1, width));
  if (fitEnd >= sourceEnd) {
    const line = text.slice(sourceStart, sourceEnd);
    return { text: line, textWidth: fitEnd === sourceEnd ? fitWidth : termWidth(line), sourceStart, nextOffset: sourceEnd };
  }

  const fit = text.slice(sourceStart, fitEnd);
  const breakRel = fit.lastIndexOf(" ");
  let breakAt = breakRel > 0 ? sourceStart + breakRel : -1;

  if (fitEnd > sourceStart && text[fitEnd] === " " && text[fitEnd - 1] !== " ") {
    breakAt = fitEnd;
  }
  if (breakAt <= sourceStart) breakAt = fitEnd;

  const line = text.slice(sourceStart, breakAt);
  return {
    text: line,
    textWidth: fitEnd === breakAt ? fitWidth : termWidth(line),
    sourceStart,
    nextOffset: trimUserTextStart(text, breakAt, sourceEnd),
  };
}

/**
 * Lay out one source range of a user message across row-dependent widths.
 * Both the canonical constant-width bubble and the task-panel reflow use this,
 * so their rows (text and badges alike) always correspond one to one.
 */
function layoutUserMessageRows(
  document: UserMessageFlowDocument,
  sourceStart: UserMessageFlowCursor,
  sourceEnd: UserMessageFlowCursor,
  colsForRow: (rowIndex: number) => number,
): UserBubbleRow[] {
  const { hardLines, badges } = document;
  const sourceCount = hardLines.length + badges.length;
  const clampCursor = (cursor: UserMessageFlowCursor): UserMessageFlowCursor => {
    const lineIndex = Math.max(0, Math.min(cursor.lineIndex, sourceCount));
    if (lineIndex >= hardLines.length) return { lineIndex, offset: 0 };
    return { lineIndex, offset: Math.max(0, Math.min(cursor.offset, hardLines[lineIndex].length)) };
  };
  const end = clampCursor(sourceEnd);
  let cursor = clampCursor(sourceStart);
  const rows: UserBubbleRow[] = [];

  while (compareUserMessageFlowCursors(cursor, end) < 0) {
    const cols = Math.max(1, colsForRow(rows.length));

    if (cursor.lineIndex >= hardLines.length) {
      const nextCursor = { lineIndex: cursor.lineIndex + 1, offset: 0 };
      const text = badges[cursor.lineIndex - hardLines.length] ?? "";
      rows.push({
        text, textWidth: termWidth(text),
        sourceStart: cursor, nextCursor, cols, cont: false, join: "", badge: true,
      });
      cursor = nextCursor;
      continue;
    }

    const hardLine = hardLines[cursor.lineIndex];
    if (hardLine.length === 0) {
      const nextCursor = { lineIndex: cursor.lineIndex + 1, offset: 0 };
      rows.push({ text: "", textWidth: 0, sourceStart: cursor, nextCursor, cols, cont: false, join: "", badge: false });
      cursor = nextCursor;
      continue;
    }

    const rowEnd = end.lineIndex === cursor.lineIndex ? end.offset : hardLine.length;
    if (cursor.offset >= rowEnd) {
      cursor = { lineIndex: cursor.lineIndex + 1, offset: 0 };
      continue;
    }
    const row = takeUserTextRow(hardLine, cursor.offset, rowEnd, userBubbleInnerWidth(cols));
    const nextCursor = row.nextOffset >= hardLine.length && cursor.lineIndex < end.lineIndex
      ? { lineIndex: cursor.lineIndex + 1, offset: 0 }
      : { lineIndex: cursor.lineIndex, offset: row.nextOffset };
    const cont = cursor.offset > 0;
    const refs = document.refs && rowRefs(document.refs[cursor.lineIndex], cursor.offset, row.text.length);
    rows.push({
      text: row.text,
      textWidth: row.textWidth,
      sourceStart: cursor,
      nextCursor,
      cols,
      cont,
      refs,
      join: cont && (refs?.[0]?.start ?? 0) >= 0 && hardLine[cursor.offset - 1]?.trimStart() === "" ? " " : "",
      badge: false,
    });
    if (compareUserMessageFlowCursors(nextCursor, cursor) <= 0) break;
    cursor = nextCursor;
  }
  return rows;
}

/**
 * Paint laid-out rows as a bubble anchored on his side (`side`), each row's text flush to its outer edge. Each run of rows that shares
 * a width shares one bubble edge, sized from the complete message at that
 * width, so every row of the run gets the same alignment and background.
 */
function paintUserBubbleRows(
  document: UserMessageFlowDocument,
  rows: readonly UserBubbleRow[],
  background: string,
  side: BubbleSide,
  complete = false,
): { lines: string[]; texts: UserMessageRowText[] } {
  const lines: string[] = [];
  const texts: UserMessageRowText[] = [];
  for (let runStart = 0; runStart < rows.length;) {
    const cols = rows[runStart].cols;
    let runEnd = runStart;
    let visibleContentWidth = 0;
    while (runEnd < rows.length && rows[runEnd].cols === cols) {
      visibleContentWidth = Math.max(visibleContentWidth, rows[runEnd++].textWidth);
    }

    const maxBubbleWidth = userBubbleMaxWidth(cols);
    const bubbleWidth = Math.min(
      maxBubbleWidth,
      Math.max(
        // The canonical layout already covers the complete document at
        // one width. Only a partial viewport needs to measure beyond it.
        fullUserMessageBubbleWidth(document, cols, complete ? visibleContentWidth : undefined),
        visibleContentWidth + USER_BUBBLE_PADDING * 2,
      ),
    );
    const inner = Math.max(0, bubbleWidth - USER_BUBBLE_PADDING * 2);
    const screenOffset = " ".repeat(side === "left" ? USER_BUBBLE_MARGIN : Math.max(0, cols - bubbleWidth - USER_BUBBLE_MARGIN));

    for (let index = runStart; index < runEnd; index++) {
      const row = rows[index];
      // The text sits flush against the bubble's outer edge: right at the right, left at the left.
      const slack = " ".repeat(Math.max(0, inner - row.textWidth));
      const edge = " ".repeat(USER_BUBBLE_PADDING);
      const padLeft = side === "left" ? edge : slack + edge;
      const padRight = side === "left" ? slack + edge : edge;
      const styledText = row.badge ? `${theme.dim}${row.text}${theme.reset}${background}`
        : row.refs?.length ? paintRefs(row.text, row.refs) : row.text;
      lines.push(`${screenOffset}${background}${padLeft}${styledText}${padRight}${theme.reset}`);
      texts.push({ col: screenOffset.length + padLeft.length, length: row.text.length });
    }
    runStart = runEnd;
  }
  return { lines, texts };
}

/**
 * Source starts for the rows produced by the ordinary, constant-width user
 * bubble. Mixed-width viewport composition uses these to map its rows back to
 * canonical history rows without treating a prior visual wrap as a hard break.
 * Hard line breaks (including empty lines) and attachment badges are
 * represented explicitly by the flow cursor.
 */
export function userMessageTextRowOffsets(
  text: string,
  cols: number,
  images?: ImageAttachment[],
): { starts: UserMessageFlowCursor[]; end: UserMessageFlowCursor } | null {
  const document = createUserMessageFlowDocument(text, images);
  const end = userMessageFlowEnd(document);
  const rows = layoutUserMessageRows(document, { lineIndex: 0, offset: 0 }, end, () => cols);
  return rows.length > 0 ? { starts: rows.map(row => row.sourceStart), end } : null;
}

export function compareUserMessageFlowCursors(
  left: UserMessageFlowCursor,
  right: UserMessageFlowCursor,
): number {
  return left.lineIndex - right.lineIndex || left.offset - right.offset;
}

/**
 * Render one user-message flow across row-dependent widths. Wrapping is
 * continuous when the task-panel float ends: the first full-width row resumes
 * exactly where the final narrow row stopped instead of restarting at a
 * full-width bubble boundary.
 */
export function renderAdaptiveUserMessageRows(
  text: string | UserMessageFlowDocument,
  sourceStart: UserMessageFlowCursor,
  sourceEnd: UserMessageFlowCursor,
  colsForRow: (rowIndex: number) => number,
  background = theme.userBg,
  side: BubbleSide = DEFAULT_BUBBLE_SIDE,
): AdaptiveUserMessageRow[] {
  const document = typeof text === "string" ? createUserMessageFlowDocument(text) : text;
  const rows = layoutUserMessageRows(document, sourceStart, sourceEnd, colsForRow);
  const { lines, texts } = paintUserBubbleRows(document, rows, background, side);
  return rows.map((row, index) => ({
    line: lines[index],
    sourceStart: row.sourceStart,
    nextCursor: row.nextCursor,
    text: texts[index],
  }));
}

function renderUserMessageDocument(
  document: UserMessageFlowDocument,
  cols: number,
  background: string,
  side: BubbleSide,
): { result: WrapResult; starts: UserMessageFlowCursor[]; texts: UserMessageRowText[] } {
  const rows = layoutUserMessageRows(document, { lineIndex: 0, offset: 0 }, userMessageFlowEnd(document), () => cols);
  const { lines, texts } = paintUserBubbleRows(document, rows, background, side, true);
  return {
    result: {
      lines,
      cont: rows.map(row => row.cont),
      join: rows.map(row => row.join),
      ...(document.refs && { copy: rows.map((row, i) => row.refs?.length
        ? { text: row.text, displayStart: texts[i].col, refs: row.refs } : null) }),
    },
    starts: rows.map(row => row.sourceStart),
    texts,
  };
}

export function renderUserMessage(
  text: string,
  cols: number,
  images?: ImageAttachment[],
  background = theme.userBg,
  side: BubbleSide = DEFAULT_BUBBLE_SIDE,
): WrapResult {
  return renderUserMessageDocument(createUserMessageFlowDocument(text, images), cols, background, side).result;
}

export function renderUserMessageCached(
  owner: object,
  text: string,
  cols: number,
  images?: ImageAttachment[],
  background = theme.userBg,
  side: BubbleSide = DEFAULT_BUBBLE_SIDE,
  titles?: ChatTitles,
): WrapResult {
  return userMessageCacheEntry(owner, text, cols, images, background, side, titles).result;
}

function userMessageCacheEntry(
  owner: object,
  text: string,
  cols: number,
  images: ImageAttachment[] | undefined,
  background: string,
  side: BubbleSide,
  titles?: ChatTitles,
): UserMessageCacheEntry {
  const imagesKey = imageAttachmentsKey(images);
  const cached = userMessageRenderCache.get(owner);
  if (cached && cached.titles === titles && cached.text === text && cached.cols === cols && cached.imagesKey === imagesKey
      && cached.themeName === theme.name && cached.background === background && cached.side === side) {
    return cached;
  }

  const flowDocument = createUserMessageFlowDocument(text, images, titles);
  const { result, starts, texts } = renderUserMessageDocument(flowDocument, cols, background, side);
  const entry: UserMessageCacheEntry = {
    text, cols, imagesKey, themeName: theme.name, background, side, result, flowDocument, titles,
    flow: starts.length > 0 ? { starts, end: userMessageFlowEnd(flowDocument), texts } : null,
  };
  userMessageRenderCache.set(owner, entry);
  return entry;
}

/** Canonical source document/cursors shared by history and viewport reflow. */
export function userMessageFlowMetadataCached(
  owner: object,
  text: string,
  cols: number,
  images?: ImageAttachment[],
  background = theme.userBg,
  side: BubbleSide = DEFAULT_BUBBLE_SIDE,
  titles?: ChatTitles,
): ({ document: UserMessageFlowDocument } & {
  starts: UserMessageFlowCursor[];
  end: UserMessageFlowCursor;
  texts: UserMessageRowText[];
}) | null {
  const cached = userMessageCacheEntry(owner, text, cols, images, background, side, titles);
  return cached.flow ? { document: cached.flowDocument, ...cached.flow } : null;
}

export function renderSystemMessage(text: string, availableWidth: number, color?: string): WrapResult {
  const sysWidth = availableWidth - 2; // 2-char indent
  const width = sysWidth > 0 ? sysWidth : 1;
  const style = color || theme.dim;
  const lines: string[] = [];
  const cont: boolean[] = [];
  const join: string[] = [];

  // Notices carry daemon, provider and external-notification text. Styling is
  // kept for locally built notices; any other escape reaching the terminal
  // could write the clipboard (OSC 52), retitle the window or redraw the UI.
  for (const rawLine of sanitizeUntrustedTextKeepingSgr(text).split("\n")) {
    // Inline ANSI (for example /tokens heatmaps) wraps by visible width.
    const wrapped = rawLine.includes("\x1b[") ? wrapAnsiLine(rawLine, width) : wordWrap(rawLine, width);
    const joins = "joins" in wrapped ? wrapped.joins : wrapped.join;
    for (let i = 0; i < wrapped.lines.length; i++) {
      lines.push(`  ${style}${wrapped.lines[i]}${theme.reset}`);
      cont.push(i > 0);
      join.push(joins[i]);
    }
  }
  return { lines, cont, join };
}
