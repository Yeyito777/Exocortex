import type { RenderState } from "./state";
import { convDisplayName } from "./messages";
import { conversationById, type SidebarState } from "./sidebar/state";
import { theme } from "./theme";

// Skip paths and URLs in the same pass. An ID can occur well after the
// slash, e.g. in a query or fragment, and replacing it changes the target.
function* chatIds(text: string) {
  for (const match of text.matchAll(/\/[^\s<>"`]*|(?<![\w/-])\d{13}-[a-z0-9]{6}(?![\w/-])/g)) {
    if (match[0][0] !== "/") yield match;
  }
}

export type ChatTitles = ReadonlyMap<string, string>;
const byOwner = new WeakMap<object, { text: string; titles?: ChatTitles }>();

function titleFor(sidebar: SidebarState, id: string): string {
  const chat = conversationById(sidebar, id);
  return chat ? convDisplayName(chat).trim() : "";
}

/** Include misses so a later sidebar page or rename can refresh cached rows. */
export function titlesCurrent(sidebar: SidebarState, titles?: ChatTitles): boolean {
  if (titles) for (const [id, title] of titles) {
    if (titleFor(sidebar, id) !== title) return false;
  }
  return true;
}

/** A stable render key per source. Don't rescan unchanged messages on every frame. */
export function chatTitles(sidebar: SidebarState, owner: object, text: string): ChatTitles | undefined {
  const cached = byOwner.get(owner);
  if (cached?.text === text && titlesCurrent(sidebar, cached.titles)) return cached.titles;
  let titles: Map<string, string> | undefined;
  if (text.length >= 20 && text.includes("-")) {
    for (const [id] of chatIds(text)) {
      titles ??= new Map();
      if (!titles.has(id)) titles.set(id, titleFor(sidebar, id));
    }
  }
  byOwner.set(owner, { text, titles });
  return titles;
}

export interface ChatRef {
  start: number;
  end: number;
  id: string;
}

export interface ChatProjection {
  text: string;
  refs: ChatRef[];
}

/** Replace before measuring, never in the editable buffer or a stored message. */
export function projectChats(
  text: string,
  titles?: ChatTitles,
  reveal?: (start: number, end: number) => boolean,
): ChatProjection {
  const refs: ChatRef[] = [];
  if (!titles) return { text, refs };
  let display = "";
  let from = 0;
  for (const match of chatIds(text)) {
    const id = match[0];
    const title = titles.get(id);
    if (!title || reveal?.(match.index, match.index + id.length)) continue;
    display += text.slice(from, match.index);
    const start = display.length;
    display += "[" + title + "]";
    refs.push({ start, end: display.length, id });
    from = match.index + id.length;
  }
  return { text: display + text.slice(from), refs };
}

/** Translate a boundary between the raw prompt and the displayed prompt. */
export function chatOffset(refs: ChatRef[], pos: number, toSource = false): number {
  let delta = 0;
  for (const ref of refs) {
    const start = toSource ? ref.start : ref.start - delta;
    const end = toSource ? ref.end : start + ref.id.length;
    if (pos <= start) break;
    if (pos < end) return start + delta;
    delta += (toSource ? ref.id.length : ref.end - ref.start) - (end - start);
  }
  return pos + delta;
}

/** Projected references and formatted links are ordered and disjoint within a paragraph. */
export function rowSpans<T extends { start: number; end: number }>(spans: T[], offset: number, length: number): T[] {
  // Find the first span still open at this row, without rescanning earlier rows.
  let first = 0, high = spans.length;
  while (first < high) {
    const middle = (first + high) >>> 1;
    if (spans[middle]!.end <= offset) first = middle + 1;
    else high = middle;
  }
  let end = first;
  while (end < spans.length && spans[end]!.start < offset + length) end++;
  return spans.slice(first, end);
}

/** Row-relative spans. A negative start or an end past the row indicates a soft wrap. */
export function rowRefs(refs: ChatRef[], offset: number, length: number): ChatRef[] {
  return rowSpans(refs, offset, length)
    .map(ref => ({ ...ref, start: ref.start - offset, end: ref.end - offset }));
}

export function paintRefs(text: string, refs: ChatRef[]): string {
  let result = "";
  let from = 0;
  for (const ref of refs) {
    const start = Math.max(0, ref.start);
    result += text.slice(from, start) + theme.accent + text.slice(start, ref.end) + theme.text;
    from = ref.end;
  }
  return result + text.slice(from);
}

/** A selection touching any part of a title copies its ID once, even across soft wraps. */
export function copyRefs(text: string, refs: ChatRef[], start: number, end: number, firstRow: boolean): string {
  let result = "";
  for (const ref of refs) {
    if (ref.end <= start || ref.start >= end) continue;
    if (ref.start > start) result += text.slice(start, ref.start);
    if (firstRow || ref.start >= 0) result += ref.id;
    start = ref.end;
  }
  return result + text.slice(start, end);
}

/** Expand a prompt word selection or motion yank to include any chat IDs it touches. */
export function promptChatRange(state: RenderState, start: number, end: number) {
  const { inputBuffer } = state;
  const titles = chatTitles(state.sidebar, state, inputBuffer);
  if (!titles) return;
  let touched = false;
  for (const match of chatIds(inputBuffer)) {
    if (match.index >= end) break;
    const after = match.index + match[0].length;
    if (after <= start || !titles.get(match[0])) continue;
    start = Math.min(start, match.index);
    end = Math.max(end, after);
    touched = true;
  }
  return touched ? { start, end } : undefined;
}

/** Reveal an ID for in-place editing or a partial selection. */
export function projectPrompt(state: RenderState, buffer = state.inputBuffer, cursor = state.cursorPos) {
  const titles = chatTitles(state.sidebar, state, buffer);
  const visual = state.chatFocus === "prompt" && state.vim.mode === "visual";
  // Escape after a paste rests on its last character. Keep the title visible
  // there and put the block cursor on the closing bracket.
  const block = !visual && state.vim.mode !== "insert";
  const projection = projectChats(buffer, titles, (start, end) => {
    if (!visual) return start < cursor && cursor < (block ? end - 1 : end);
    const from = Math.min(state.vim.visualAnchor, cursor);
    const to = Math.max(state.vim.visualAnchor, cursor) + 1;
    return (start < from && from < end) || (start < to && to < end);
  });
  const pos = block || (visual && cursor >= state.vim.visualAnchor)
    ? Math.max(chatOffset(projection.refs, cursor), chatOffset(projection.refs, cursor + 1) - 1)
    : chatOffset(projection.refs, cursor);
  return { ...projection, cursor: pos };
}
