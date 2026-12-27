import { parseDurationMs } from "@exocortex/shared/duration";
import type { CompletionItem } from "./commands/types";
import type { ConversationSummary, FolderSummary } from "./messages";
import type { QueueWaitTarget, RenderState } from "./state";
import { folderPath } from "./sidebar/folders";
import { folderById } from "./sidebar/state";

const FOLDER_ICON = "📁";

function nonEmptyLabel(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function conversationTitle(conv: Pick<ConversationSummary, "title">): string {
  return nonEmptyLabel(conv.title, "Untitled");
}

function folderLabel(state: RenderState, folder: Pick<FolderSummary, "id" | "name">): string {
  return nonEmptyLabel(folderPath(state.sidebar, folder.id), nonEmptyLabel(folder.name, "Folder"));
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

type TargetFilter = (form: string) => boolean;

function newestConversationFirst(a: ConversationSummary, b: ConversationSummary): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
}

function compareFolders(a: FolderSummary, b: FolderSummary): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function conversationCandidates(state: RenderState, keep?: TargetFilter): CompletionItem[] {
  // A broad query can show thousands of chats sharing a few folder paths.
  // Keep the descriptions only for this search so moves and renames apply.
  const descriptions = new Map<string, string>();
  const conversations = keep
    ? state.sidebar.conversations.filter(conv => keep(conversationTitle(conv)) || keep(conv.id.trim()))
    : [...state.sidebar.conversations];
  return conversations
    .sort(newestConversationFirst)
    .map((conv) => {
      const title = conversationTitle(conv);
      const id = conv.id.trim();
      const folder = conv.folderId ?? "";
      let desc = descriptions.get(folder);
      if (!desc) {
        desc = `in ${folderPath(state.sidebar, folder) || "top-level"}`;
        descriptions.set(folder, desc);
      }
      return {
        name: title,
        desc,
        aliases: id && id.toLowerCase() !== title.toLowerCase() ? [title, id] : [title],
      };
    });
}

/** Count the loaded chats once, then carry each folder's subtotal up its parent chain. */
function folderConversationCounts({ sidebar }: RenderState): Map<string, number> {
  const direct = new Map<string, number>();
  for (const { folderId } of sidebar.conversations) {
    if (folderId) direct.set(folderId, (direct.get(folderId) ?? 0) + 1);
  }
  const totals = new Map<string, number>();
  for (const [start, count] of direct) {
    const seen = new Set<string>();
    for (let id: string | null | undefined = start; id && !seen.has(id); id = folderById(sidebar, id)?.parentId) {
      seen.add(id);
      totals.set(id, (totals.get(id) ?? 0) + count);
    }
  }
  return totals;
}

function folderCandidates(state: RenderState, keep?: TargetFilter): CompletionItem[] {
  let counts: Map<string, number> | undefined;
  return [...state.sidebar.folders]
    .sort(compareFolders)
    .flatMap((folder) => {
      const label = folderLabel(state, folder);
      const completionName = `${FOLDER_ICON} ${label}`;
      if (keep && !keep(label) && !keep(completionName) && !keep(folder.name.trim()) && !keep(folder.id.trim())) return [];
      counts ??= folderConversationCounts(state);
      const childCount = counts.get(folder.id) ?? 0;
      return {
        name: completionName,
        desc: `${childCount} conversation${childCount === 1 ? "" : "s"}`,
        aliases: uniqueStrings([label, folder.name, folder.id]),
      };
    });
}

/** Filter before sorting conversations, resolving locations and counting each folder's children. */
export function queueTargetCompletionItems(state: RenderState, keep?: TargetFilter): CompletionItem[] {
  // Conversations intentionally come first, newest to oldest.  Duplicate titles
  // are common, so both autocomplete and name resolution prefer the freshest
  // matching conversation unless the user explicitly selects/types the folder icon.
  return [...conversationCandidates(state, keep), ...folderCandidates(state, keep)];
}

function isBoundary(text: string, index: number): boolean {
  return index >= text.length || /\s/.test(text[index]);
}

type Summary = ConversationSummary | FolderSummary;
type PrefixMatch = { item: Summary; length: number };

function forEachForm(state: RenderState, visit: (form: string, item: Summary) => void): void {
  for (const conv of state.sidebar.conversations) {
    visit(conversationTitle(conv), conv);
    visit(conv.id.trim(), conv);
  }
  for (const item of state.sidebar.folders) {
    const label = folderLabel(state, item);
    for (const form of uniqueStrings([`${FOLDER_ICON} ${label}`, label, item.name, item.id])) visit(form, item);
  }
}

/** Equal names follow popup order: conversations first, newest first. */
function preferred(item: Summary, previous: Summary): boolean {
  if ("name" in item) return "name" in previous && compareFolders(item, previous) < 0;
  return "name" in previous || newestConversationFirst(item, previous) < 0;
}

/** A single target costs less to find by scanning than by indexing every name. */
function bestQueueTargetPrefixMatch(state: RenderState, lower: string): PrefixMatch | null {
  const ascii = !/[^\x00-\x7F]/.test(lower);
  let best: PrefixMatch | null = null;
  forEachForm(state, (form, item) => {
    if (!form || form.length > lower.length || (ascii && !isBoundary(lower, form.length))) return;
    const folded = form.toLowerCase();
    const length = folded.length;
    if (best && length < best.length) return;
    if (lower.startsWith(folded) && isBoundary(lower, length)
      && (!best || length > best.length || preferred(item, best.item))) best = { item, length };
  });
  return best;
}

/** A paste can include many /queue commands. Index names once per scan,
 * never across edits or sidebar updates that can change the winning chat. */
function indexQueueTargets(state: RenderState) {
  const names = new Map<string, Summary>();
  const lengths = new Set<number>();
  forEachForm(state, (form, item) => {
    if (!form) return;
    const key = form.toLowerCase();
    const previous = names.get(key);
    if (!previous || preferred(item, previous)) names.set(key, item);
    lengths.add(key.length);
  });
  const longestFirst = [...lengths].sort((a, b) => b - a);
  return {
    maxLength: longestFirst[0] ?? 0,
    match(lower: string): PrefixMatch | null {
      for (const length of longestFirst) {
        if (length > lower.length || !isBoundary(lower, length)) continue;
        const item = names.get(lower.slice(0, length));
        if (item) return { item, length };
      }
      return null;
    },
  };
}

export interface QueueTargetAtMatch {
  target: QueueWaitTarget;
  end: number;
}

/**
 * Match `8h3m1s`, or space-separated parts such as `2h 30m`, as a send delay.
 * Each word must be a complete duration so ordinary message text never joins it.
 */
function matchQueueDelay(text: string, argStart: number): QueueTargetAtMatch | null {
  const wordRe = /[ \t]*(\S+)/y;
  wordRe.lastIndex = argStart;
  let delayMs = 0;
  let end = argStart;
  const words: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = wordRe.exec(text)) !== null) {
    const ms = parseDurationMs(match[1]);
    if (ms === null) break;
    delayMs += ms;
    end = wordRe.lastIndex;
    words.push(match[1]);
  }
  if (words.length === 0 || !Number.isSafeInteger(delayMs)) return null;
  return { target: { type: "delay", delayMs, label: words.join(" ") }, end };
}

/** Resolve all the /queue commands within one prompt. */
export function queueTargetMatcher(state: RenderState, text: string) {
  let index: ReturnType<typeof indexQueueTargets> | null | undefined;
  return (commandEnd: number): QueueTargetAtMatch | null => {
    let argStart = commandEnd;
    if (argStart >= text.length || !/\s/.test(text[argStart])) return null;
    while (argStart < text.length && /\s/.test(text[argStart])) argStart++;
    if (argStart >= text.length) return null;

    // A duration wins over a conversation whose title happens to look like one.
    const delay = matchQueueDelay(text, argStart);
    if (delay) return delay;
    if (!state.sidebar.conversations.length && !state.sidebar.folders.length) return null;
    if (index === undefined) {
      // One or two scans are cheaper than building a full name index.
      const next = text.indexOf("/queue", commandEnd);
      index = next >= 0 && text.includes("/queue", next + 6) ? indexQueueTargets(state) : null;
    }

    // In the indexed case keep just enough input for the longest name and
    // its word boundary, even if another whole transcript follows it.
    const prefix = text.slice(argStart, index ? argStart + index.maxLength + 1 : undefined);
    const lower = prefix.toLowerCase();
    const match = index ? index.match(lower) : bestQueueTargetPrefixMatch(state, lower);
    if (!match) return null;
    const { item } = match;
    // Convert only the winning boundary back to the typed UTF-16 offset.
    // Lowercasing İ, for example, shifts every later index.
    let end = argStart + match.length;
    if (lower.length !== prefix.length) {
      let remaining = match.length;
      end = argStart;
      for (const char of prefix) {
        end += char.length;
        remaining -= char.toLowerCase().length;
        if (remaining === 0) break;
      }
    }
    const target: QueueWaitTarget = "name" in item
      ? { type: "folder", folderId: item.id, label: folderLabel(state, item) }
      : { type: "conversation", convId: item.id, label: conversationTitle(item) };
    return { target, end };
  };
}

export function matchQueueTargetAfterCommand(state: RenderState, text: string, commandEnd: number): QueueTargetAtMatch | null {
  return queueTargetMatcher(state, text)(commandEnd);
}
