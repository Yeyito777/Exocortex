import { parseDurationMs } from "@exocortex/shared/duration";
import type { CompletionItem } from "./commands/types";
import type { ConversationSummary, FolderSummary } from "./messages";
import type { QueueWaitTarget, RenderState } from "./state";
import { folderPath } from "./sidebar/folders";
import { folderById } from "./sidebar/state";

const FOLDER_ICON = "📁";

export interface QueueTargetCandidate {
  type: "conversation" | "folder";
  id: string;
  label: string;
  completionName: string;
  aliases: string[];
  desc: string;
  waitTarget: QueueWaitTarget;
}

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

function conversationLocation(state: RenderState, folderId: string | null | undefined): string {
  return folderPath(state.sidebar, folderId) || "top-level";
}

type TargetFilter = (form: string) => boolean;

function conversationCandidates(state: RenderState, keep?: TargetFilter): QueueTargetCandidate[] {
  const conversations = keep
    ? state.sidebar.conversations.filter(conv => keep(conversationTitle(conv)) || keep(conv.id.trim()))
    : [...state.sidebar.conversations];
  return conversations
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .map((conv) => {
      const title = conversationTitle(conv);
      return {
        type: "conversation" as const,
        id: conv.id,
        label: title,
        completionName: title,
        aliases: uniqueStrings([title, conv.id]),
        desc: `in ${conversationLocation(state, conv.folderId)}`,
        waitTarget: { type: "conversation" as const, convId: conv.id, label: title },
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

function folderCandidates(state: RenderState, keep?: TargetFilter): QueueTargetCandidate[] {
  let counts: Map<string, number> | undefined;
  return [...state.sidebar.folders]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .flatMap((folder) => {
      const label = folderLabel(state, folder);
      const completionName = `${FOLDER_ICON} ${label}`;
      if (keep && !keep(label) && !keep(completionName) && !keep(folder.name.trim()) && !keep(folder.id.trim())) return [];
      counts ??= folderConversationCounts(state);
      const childCount = counts.get(folder.id) ?? 0;
      return {
        type: "folder" as const,
        id: folder.id,
        label,
        completionName,
        aliases: uniqueStrings([label, folder.name, folder.id]),
        desc: `${childCount} conversation${childCount === 1 ? "" : "s"}`,
        waitTarget: { type: "folder" as const, folderId: folder.id, label },
      };
    });
}

/** Filter before sorting conversations, resolving locations and counting each folder's children. */
export function queueTargetCandidates(state: RenderState, keep?: TargetFilter): QueueTargetCandidate[] {
  // Conversations intentionally come first, newest to oldest.  Duplicate titles
  // are common, so both autocomplete and name resolution prefer the freshest
  // matching conversation unless the user explicitly selects/types the folder icon.
  return [...conversationCandidates(state, keep), ...folderCandidates(state, keep)];
}

export function queueTargetCompletionItems(state: RenderState, keep?: TargetFilter): CompletionItem[] {
  return queueTargetCandidates(state, keep).map((candidate) => ({
    name: candidate.completionName,
    desc: candidate.desc,
    aliases: candidate.aliases,
  }));
}

function isBoundary(text: string, index: number): boolean {
  return index >= text.length || /\s/.test(text[index]);
}

function candidateForms(candidate: QueueTargetCandidate): string[] {
  return uniqueStrings([candidate.completionName, candidate.label, ...candidate.aliases])
    .sort((a, b) => b.length - a.length);
}

interface PrefixMatch {
  target: QueueWaitTarget;
  length: number;
  candidateIndex: number;
}

function bestQueueTargetPrefixMatch(state: RenderState, text: string): PrefixMatch | null {
  const lower = text.toLowerCase();
  const matches: PrefixMatch[] = [];
  const candidates = queueTargetCandidates(state, form => lower.startsWith(form.toLowerCase()) && isBoundary(text, form.length));
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
    const candidate = candidates[candidateIndex];
    for (const form of candidateForms(candidate)) {
      if (!lower.startsWith(form.toLowerCase())) continue;
      if (!isBoundary(text, form.length)) continue;
      matches.push({ target: candidate.waitTarget, length: form.length, candidateIndex });
      break;
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => b.length - a.length || a.candidateIndex - b.candidateIndex);
  return matches[0];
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
