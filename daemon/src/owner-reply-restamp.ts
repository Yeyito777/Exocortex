/**
 * One-time repair of owner-reply stamps written before automated input was
 * held out of his turns (docs/owner-chat.md, "Automated input never joins his
 * turn"). Back then a queued subagent message, notification or wake could be
 * steered into a turn answering him after its answer was already written; the
 * turn then went on to answer that input, and its last message, the one
 * stamped `ownerReply: true`, answered the automated input instead of him.
 *
 * The repair stamps what the held-out version would have: his reply is the
 * answer written before the automated input came in (`ownerReply: true`), and
 * the turn's end answers the automated input (`ownerReply: false`, quiet).
 * Only clean cases are changed: the message right before the automated input
 * is a finished answer (text, no tool call). Input that came in mid-work
 * (after a tool call, e.g. waking a wait he asked for) is left as it is: the
 * end of such a turn still reports to him, as it does today.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import { isArchivedMessage, messageSequenceOffset } from "./conversation-window";
import { log } from "./log";
import { isRealUserMessage, type StoredMessage } from "./messages";
import { storedOwnerReplyMark } from "./owner-chat";

export interface OwnerReplyRestamp {
  /** Array index of the answer written before the automated input: becomes his reply. */
  replyIndex: number;
  /** Array index of the turn's last message, stamped as his reply: becomes quiet. */
  demotedIndex: number;
  /** Array index of the first automated input that joined his turn. */
  automatedIndex: number;
}

export interface OwnerReplyRestampPlan {
  restamps: OwnerReplyRestamp[];
  /** Stamped turns automated input joined mid-work: left as they are. */
  midWork: Array<{ stampedIndex: number; automatedIndex: number }>;
}

function hasToolCall(message: StoredMessage): boolean {
  return Array.isArray(message.content) && message.content.some(block => block.type === "tool_use");
}

function hasText(message: StoredMessage): boolean {
  if (typeof message.content === "string") return message.content.trim().length > 0;
  return message.content.some(block => block.type === "text" && block.text.trim().length > 0);
}

/** The stamps to change in one transcript (see the module comment). Pure. */
export function planOwnerReplyRestamp(messages: readonly StoredMessage[]): OwnerReplyRestampPlan {
  const plan: OwnerReplyRestampPlan = { restamps: [], midWork: [] };
  for (let stamped = 0; stamped < messages.length; stamped++) {
    const end = messages[stamped]!;
    if (end.role !== "assistant" || end.metadata?.ownerReply !== true || isArchivedMessage(end)) continue;
    const turnStartedAt = end.metadata.startedAt;
    // His turn: back to its prompt (the real user message that started it) or
    // the previous stamped turn, whichever comes first.
    let head = -1;
    for (let index = stamped - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (isArchivedMessage(message)) break;
      if (message.role === "assistant" && message.metadata?.ownerReply !== undefined) break;
      if (isRealUserMessage(message) && message.metadata?.startedAt === turnStartedAt) { head = index; break; }
    }
    if (head < 0) continue;
    // His last message in it, then the first automated input after that.
    let owner = -1;
    for (let index = stamped - 1; index >= head && owner < 0; index--) {
      if (storedOwnerReplyMark(messages[index]!) === "owner") owner = index;
    }
    if (owner < 0) continue;
    let automated = -1;
    for (let index = owner + 1; index < stamped; index++) {
      const message = messages[index]!;
      if (isRealUserMessage(message) && storedOwnerReplyMark(message) !== "owner") { automated = index; break; }
    }
    if (automated < 0) continue;
    let reply = -1;
    for (let index = automated - 1; index > owner; index--) {
      if (messages[index]!.role === "assistant") { reply = index; break; }
    }
    const answer = reply >= 0 ? messages[reply]! : null;
    if (!answer || hasToolCall(answer) || !hasText(answer) || typeof answer.metadata?.startedAt !== "number") {
      plan.midWork.push({ stampedIndex: stamped, automatedIndex: automated });
      continue;
    }
    plan.restamps.push({ replyIndex: reply, demotedIndex: stamped, automatedIndex: automated });
  }
  return plan;
}

/** Applies a plan in place: new metadata objects, so a store diff sees them. */
export function applyOwnerReplyRestamp(messages: StoredMessage[], plan: OwnerReplyRestampPlan): number {
  let changed = 0;
  for (const { replyIndex, demotedIndex } of plan.restamps) {
    const reply = messages[replyIndex]!;
    const demoted = messages[demotedIndex]!;
    if (reply.metadata?.ownerReply !== true) {
      reply.metadata = { ...reply.metadata!, ownerReply: true };
      changed++;
    }
    if (demoted.metadata?.ownerReply !== false) {
      demoted.metadata = { ...demoted.metadata!, ownerReply: false };
      changed++;
    }
  }
  return changed;
}

/** What the daemon's conversation store offers the migration. */
export interface OwnerReplyRestampStore {
  /** Top-level conversations (owner chat's shape) with a message stamped as his reply. */
  candidates(): string[];
  load(id: string): { messages: StoredMessage[] } | undefined;
  /** Persist in-place message metadata edits through the normal save path. */
  save(id: string): void;
}

export interface OwnerReplyRestampEntry {
  conversationId: string;
  /** Durable sequence numbers. */
  reply: number;
  demoted: number;
  automated: number;
}

export interface OwnerReplyRestampReport {
  version: 1;
  dryRun: boolean;
  ranAt: string;
  conversations: number;
  changedMessages: number;
  restamps: OwnerReplyRestampEntry[];
  midWork: Array<{ conversationId: string; stamped: number; automated: number }>;
  failures: Array<{ conversationId: string; error: string }>;
}

const MARKER = "owner-reply-restamp-v1.json";

/** No turn was stamped before owner chat shipped (Dec 9 2026, Toronto). */
export const OWNER_CHAT_SINCE = Date.parse("2026-12-09T05:00:00Z");

/**
 * Plan (and unless `dryRun`, apply) the repair over every candidate. Before a
 * conversation is saved, its changed messages' old metadata goes to
 * `backupDir`. Idempotent: a repaired turn no longer matches.
 */
export function restampOwnerReplies(
  store: OwnerReplyRestampStore,
  options: { dryRun: boolean; backupDir?: string; now?: Date },
): OwnerReplyRestampReport {
  const report: OwnerReplyRestampReport = {
    version: 1, dryRun: options.dryRun, ranAt: (options.now ?? new Date()).toISOString(),
    conversations: 0, changedMessages: 0, restamps: [], midWork: [], failures: [],
  };
  for (const id of store.candidates()) {
    try {
      const conv = store.load(id);
      if (!conv) continue;
      const plan = planOwnerReplyRestamp(conv.messages);
      const offset = messageSequenceOffset(conv.messages);
      for (const entry of plan.midWork) {
        report.midWork.push({ conversationId: id, stamped: offset + entry.stampedIndex, automated: offset + entry.automatedIndex });
      }
      if (plan.restamps.length === 0) continue;
      const entries = plan.restamps.map(restamp => ({
        conversationId: id,
        reply: offset + restamp.replyIndex,
        demoted: offset + restamp.demotedIndex,
        automated: offset + restamp.automatedIndex,
      }));
      if (!options.dryRun) {
        if (options.backupDir) {
          mkdirSync(options.backupDir, { recursive: true });
          const before = plan.restamps.flatMap(restamp => [restamp.replyIndex, restamp.demotedIndex])
            .map(index => ({ sequence: offset + index, metadata: conv.messages[index]!.metadata }));
          writeFileSync(join(options.backupDir, `${id}.json`), `${JSON.stringify({ conversationId: id, before }, null, 2)}\n`);
        }
        const changed = applyOwnerReplyRestamp(conv.messages, plan);
        store.save(id);
        report.changedMessages += changed;
      } else {
        report.changedMessages += plan.restamps.length * 2;
      }
      report.conversations++;
      report.restamps.push(...entries);
    } catch (error) {
      report.failures.push({ conversationId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return report;
}

/**
 * Startup hook: runs the repair once per data directory (a marker file holds
 * its report) and backs up what it changes under repair-backups/.
 */
export function runOwnerReplyRestampOnce(store: OwnerReplyRestampStore, root = dataDir()): OwnerReplyRestampReport | null {
  const marker = join(root, MARKER);
  if (existsSync(marker)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const backupDir = join(root, "repair-backups", `owner-reply-restamp-${stamp}`);
  const report = restampOwnerReplies(store, { dryRun: false, backupDir });
  if (report.restamps.length > 0) {
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  // A failed conversation is retried at the next start: no marker until all went in.
  if (report.failures.length === 0) {
    const temp = `${marker}.tmp`;
    writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`);
    renameSync(temp, marker);
  }
  log(report.failures.length ? "error" : "info",
    `owner-reply restamp: ${report.changedMessages} message(s) in ${report.conversations} conversation(s) restamped; ${report.midWork.length} mid-work turn(s) left; ${report.failures.length} failure(s)`);
  return report;
}

/** The report of the run that wrote the marker, if any. */
export function readOwnerReplyRestampReport(root = dataDir()): OwnerReplyRestampReport | null {
  const marker = join(root, MARKER);
  if (!existsSync(marker)) return null;
  return JSON.parse(readFileSync(marker, "utf8")) as OwnerReplyRestampReport;
}
