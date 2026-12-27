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

/** Resolve a typed target on every prompt paint. Keep the popup's tie order
 * without sorting matches, looking up their locations or counting children. */
function bestQueueTargetPrefixMatch(state: RenderState, text: string): { target: QueueWaitTarget; length: number } | null {
  const lower = text.toLowerCase();
  // Compare boundaries and rank lengths in the same string. Lowercasing
  // İ, for example, produces two code points and shifts every later index.
  const ascii = !/[^\x00-\x7F]/.test(lower);
  const matchLength = (form: string) => {
    if (!form || form.length > lower.length || (ascii && !isBoundary(lower, form.length))) return 0;
    const folded = form.toLowerCase();
    return lower.startsWith(folded) && isBoundary(lower, folded.length) ? folded.length : 0;
  };
  let length = 0;
  let conversation: ConversationSummary | undefined;
  for (const conv of state.sidebar.conversations) {
    const size = Math.max(matchLength(conversationTitle(conv)), matchLength(conv.id.trim()));
    if (size && (size > length || (size === length && conversation && newestConversationFirst(conv, conversation) < 0))) {
      conversation = conv;
      length = size;
    }
  }
  let folder: FolderSummary | undefined;
  for (const item of state.sidebar.folders) {
    const label = folderLabel(state, item);
    for (const form of uniqueStrings([`${FOLDER_ICON} ${label}`, label, item.name, item.id])) {
      const size = matchLength(form);
      if (size > length || (size === length && folder && compareFolders(item, folder) < 0)) {
        folder = item;
        length = size;
      }
    }
  }
  // Convert only the winning boundary back to the typed UTF-16 offset.
  if (length && lower.length !== text.length) {
    let remaining = length;
    length = 0;
    for (const char of text) {
      length += char.length;
      remaining -= char.toLowerCase().length;
      if (remaining === 0) break;
    }
  }
  if (folder) return { target: { type: "folder", folderId: folder.id, label: folderLabel(state, folder) }, length };
  if (conversation) return { target: { type: "conversation", convId: conversation.id, label: conversationTitle(conversation) }, length };
  return null;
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

export function matchQueueTargetAfterCommand(state: RenderState, text: string, commandEnd: number): QueueTargetAtMatch | null {
  let argStart = commandEnd;
  if (argStart >= text.length || !/\s/.test(text[argStart])) return null;
  while (argStart < text.length && /\s/.test(text[argStart])) argStart++;
  if (argStart >= text.length) return null;

  // A duration wins over a conversation whose title happens to look like one.
  const delay = matchQueueDelay(text, argStart);
  if (delay) return delay;

  const match = bestQueueTargetPrefixMatch(state, text.slice(argStart));
  if (!match) return null;
  return { target: match.target, end: argStart + match.length };
}
