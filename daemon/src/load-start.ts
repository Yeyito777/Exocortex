/**
 * Where a load of a long Claude chat may begin.
 *
 * Claude Code keeps and compacts its own session, so a turn needs the recent
 * messages only, plus a few older rows: the system instructions, and the last
 * notice of each kind, which says what the model was already told. A prompt
 * records where those rows are when it is stored; its count and hash of all
 * before it are recorded anyway (StoredUserContextCheckpoint). For a chat whose
 * prompts have no record yet, the load that reads all of it leaves one beside
 * the messages (LeftLoadStart).
 *
 * A wrong record would tell the model twice, or not at all. So a reader checks
 * it against the rows (storedLoadStart, matchesLoadStart) and reads the whole
 * chat if in doubt.
 */
import {
  CLIENT_HOST_NOTICE_KIND, CONTEXT_COMPACTION_FINISHED_KIND, FOLDER_AGENTS_NOTICE_KIND, GOAL_NOTICE_KIND, REMOTE_HOST_NOTICE_KIND,
  SUBAGENT_PARENT_NOTICE_KIND,
  isModelVisibleSystemNotice, isRealUserMessage, type ConversationLoadStart, type StoredMessage,
} from "./messages";
import { archiveWindow } from "./conversation-window";

// The integration tests that repeat long chats for each scenario opt in to
// smaller windows. The writer and both loader workers need the same sizes.
const smallFixtures = process.env.EXOCORTEX_TEST === "1" && process.env.EXOCORTEX_TEST_SMALL_WINDOWS === "1";
/** Rows a short load leaves in memory at least; it pays only for chats clearly longer. */
export const SHORT_LOAD_ROWS = smallFixtures ? 500 : 2_000;
export const SHORT_LOAD_MIN_ROWS = smallFixtures ? 750 : 3_000;

/** A record kept in store_metadata, with the checksum of the prompt it belongs to. */
export interface LeftLoadStart { start: ConversationLoadStart; prompt: string }

const NOTICE_KINDS = new Set<string>([
  CLIENT_HOST_NOTICE_KIND, REMOTE_HOST_NOTICE_KIND, GOAL_NOTICE_KIND, FOLDER_AGENTS_NOTICE_KIND, SUBAGENT_PARENT_NOTICE_KIND,
]);

/** The kind of a message a later turn looks back for: a notice, or the compaction before which none counts. */
function noticeKind(message: StoredMessage): string | null {
  const kind = message.metadata?.kind;
  if (!kind) return null;
  if (message.role === "system") return kind === CONTEXT_COMPACTION_FINISHED_KIND ? kind : null;
  return isModelVisibleSystemNotice(message) && NOTICE_KINDS.has(kind) ? kind : null;
}

/** The record for the prompt at `index` of messages whose first is at `offset`; `older` are the rows before those. */
export function loadStartAt(
  messages: readonly StoredMessage[], index: number, offset: number,
  older: { instructions: readonly number[]; notices: ReadonlyMap<number, StoredMessage> } = { instructions: [], notices: new Map() },
): ConversationLoadStart {
  const instructions = [...older.instructions], notices = new Map<string, number>();
  for (const [sequence, message] of older.notices) notices.set(noticeKind(message)!, sequence);
  for (let before = 0; before < index; before++) {
    const message = messages[before]!;
    if (message.role === "system_instructions") instructions.push(offset + before);
    const kind = noticeKind(message);
    if (kind) notices.set(kind, offset + before);
  }
  return { sequence: offset + index, instructions, notices: [...notices.values()].sort((a, b) => a - b) };
}

/** Record on the prompts among the messages from `from` on where a later load may begin with them. */
export function recordLoadStarts(messages: StoredMessage[], from: number): void {
  const window = archiveWindow(messages);
  for (let index = from; index < messages.length; index++) {
    const message = messages[index]!;
    if (!message.contextCheckpoint || !isRealUserMessage(message)) continue;
    message.contextCheckpoint = {
      ...message.contextCheckpoint,
      loadStart: loadStartAt(messages, index, window?.sparse ? window.prefixSequence : 0, window?.sparse?.recent),
    };
  }
}

/** A record as stored, or null when it is none or cannot belong to the prompt at `sequence`. */
export function storedLoadStart(start: ConversationLoadStart | undefined, sequence: number): ConversationLoadStart | null {
  const rows = (value: unknown): boolean => Array.isArray(value)
    && value.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n < sequence && (i === 0 || n > value[i - 1]));
  return start && start.sequence === sequence && rows(start.instructions) && rows(start.notices) ? start : null;
}

/** Whether these rows are what the record says: instructions, and one notice of a kind. */
export function matchesLoadStart(start: ConversationLoadStart, rows: ReadonlyMap<number, StoredMessage>): boolean {
  const kinds = start.notices.flatMap(sequence => { const row = rows.get(sequence); return row ? noticeKind(row) ?? [] : []; });
  return start.instructions.every(sequence => rows.get(sequence)?.role === "system_instructions")
    && kinds.length === start.notices.length && new Set(kinds).size === kinds.length;
}
