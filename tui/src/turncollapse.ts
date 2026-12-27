/**
 * Turn folding and notification identity for the history view.
 *
 * Folded (the default), the history reads like a plain chat: the user's
 * messages and the agent's final replies with their metadata. Everything else
 * leaves no row: a turn's thinking, tool calls and interim text (a reply split
 * by its last tool calls keeps its first part and those calls), background
 * turns with no reply, and informational notices (an interrupt only once
 * something follows it). The chat view leaves out automated input too; the
 * messages view (Ctrl+O) shows the start of all the agent was told: notifications,
 * its own subagents' messages and the notices only the model gets
 * (planAutomation). Ctrl+I shows everything in full; nothing opens on its own. The in-progress turn shows only its latest step under a Working row.
 *
 * planHistory is a cheap pass over block types only. Its per-message signatures
 * let the committed-row cache in conversation.ts rebuild exactly the messages
 * whose plan changed (a turn finishing, a reply arriving), not the whole history.
 */

import { CLIENT_HOST_NOTICE_KIND, FOLDER_AGENTS_NOTICE_KIND, GOAL_NOTICE_KIND, REMOTE_HOST_NOTICE_KIND, SUBAGENT_PARENT_NOTICE_KIND, exoMessageOf, isAutomatedUserPrompt, isInformationalNotice, isModelNotice, isOwnerPrompt, isReactionEntry, isSentMessageEntry, ownerAwaitsReply, ownerRelayedText, splitAgentMessageHeader, splitReplyReveal, type AIMessage, type Block, type Message, type OwnerReplyMark, type UserMessage, type UserMessageAutomation } from "./messages";
import { ownerSentAt } from "./chatorder";
import { sanitizeUntrustedText } from "./terminaltext";

/** What the line under a notice to the model says, by its kind (shared isModelNotice). */
const MODEL_NOTICE_LABELS: Record<string, string> = {
  [CLIENT_HOST_NOTICE_KIND]: "Your machines",
  [REMOTE_HOST_NOTICE_KIND]: "/proxy",
  [GOAL_NOTICE_KIND]: "Goal",
  [SUBAGENT_PARENT_NOTICE_KIND]: "New parent",
  [FOLDER_AGENTS_NOTICE_KIND]: "Agents in this folder",
};

/** The line under a notice only the model was told; null for any other message. */
export function modelNoticeProvenance(metadata: Message["metadata"]): string | null {
  if (!isModelNotice(metadata)) return null;
  return `⚙ ${metadata!.reminder ? "Claude Code reminder" : MODEL_NOTICE_LABELS[metadata!.kind!]}`;
}

const AUTOMATION_LABELS: Record<UserMessageAutomation["kind"], string> = {
  external_notification: "Notification",
  background_task_completion: "Background completion",
  chrono_wake: "Chrono",
  chrono_hard_wake: "Chrono hard wake",
  exo_send: "Exo delegation",
  subagent_completion: "Subagent completion",
  goal_continuation: "Goal continuation",
  daemon_restart: "Daemon restart",
};

export function automationLabel(automation: UserMessageAutomation): string {
  return AUTOMATION_LABELS[automation.kind];
}

export interface OwnerRelay {
  /** The owner's own words, shown in their bubble. */
  text: string;
  /** Where it came from, e.g. `Discord/paramount · DM`. */
  source: string;
}

const ownerRelays = new WeakMap<object, { text: string; metadata: UserMessage["metadata"]; relay: OwnerRelay | null }>();

/**
 * A notification relaying the owner's own message (their Discord DM, a
 * WhatsApp /ai command): it reads as their message, not as a notification.
 */
export function ownerRelay(msg: Pick<UserMessage, "text" | "metadata">): OwnerRelay | null {
  const cached = ownerRelays.get(msg);
  if (cached && cached.text === msg.text && cached.metadata === msg.metadata) return cached.relay;
  const text = ownerRelayedText(msg.text, msg.metadata);
  const relay = text === null ? null : { text, source: notificationPreview(msg.text.split("\n", 1)[0] ?? "") };
  ownerRelays.set(msg, { text: msg.text, metadata: msg.metadata, relay });
  return relay;
}

/**
 * Whether a user-role message carries the owner's own words: typed, or relayed
 * from their Discord/WhatsApp. Only these get the user bubble's background;
 * everything automated (a parent conversation's prompts included) gets the
 * automated one. Takes a queued message's `automation` as well as a message's.
 */
export function ownerWords(text: string, automation: UserMessageAutomation | undefined): boolean {
  return !automation || ownerRelayedText(text, { automation }) !== null;
}

/**
 * A prompt he typed himself (terminal or phone app), as the chat view counts
 * him: his Discord/WhatsApp messages relayed by a notification are not chat
 * messages (docs/owner-chat.md), queued or delivered.
 */
export function ownerTyped(text: string, automation: UserMessageAutomation | undefined): boolean {
  return isOwnerPrompt(text, automation ? { automation } : null);
}

/**
 * The line under a prompt another conversation sent (a parent's delegation or
 * follow-up, a child's `exo queue` report): `⚙ Exo delegation · from 📡
 * paramount`, by the sender's title, else its id.
 */
export function parentPromptLabel(automation: UserMessageAutomation, conversationTitle?: (id: string) => string | null): string {
  const title = automation.sourceId ? conversationTitle?.(automation.sourceId) || automation.sourceId : null;
  return `⚙ ${automationLabel(automation)} · from ${title ?? "another conversation"}`;
}

/** The header Exocortex puts on an external notification: `[notification] Tool/account · kind` (TOOL_STANDARD.md). */
const EXTERNAL_NOTIFICATION_HEADER = /^\[notification\][ \t]+\S[^\n]*/;

/**
 * Who sent a notification, for the line under its bubble: the subagent a
 * completion reports (by title, else id), or the channel an external
 * notification came through (`Discord/paramount · DM`). Wakes, task completions
 * and the like name no sender.
 */
export function notificationSource(text: string, automation: UserMessageAutomation | undefined, conversationTitle?: (id: string) => string | null): string | null {
  switch (automation?.kind) {
    case "subagent_completion":
      return automation.sourceId ? conversationTitle?.(automation.sourceId) || automation.sourceId : null;
    case "external_notification": {
      const header = EXTERNAL_NOTIFICATION_HEADER.exec(text);
      return header ? notificationPreview(header[0]) || null : null;
    }
    default:
      return null;
  }
}

/** The line under a notification's bubble: `⚙ Subagent completion · from <title>`, or `⚙ Chrono`. */
export function notificationProvenance(label: string, source: string | null): string {
  return `⚙ ${label}${source ? ` · from ${source}` : ""}`;
}

/** Label for a user-role message that was not typed by the user, or null for a real one. */
export function notificationLabel(msg: Pick<UserMessage, "text" | "metadata">): string | null {
  if (!isAutomatedUserPrompt(msg.text, msg.metadata) || ownerRelay(msg)) return null;
  // A parent conversation's delegation or follow-up is this conversation's prompt.
  if (msg.metadata?.automation?.kind === "exo_send") return null;
  return msg.metadata?.automation ? automationLabel(msg.metadata.automation) : "Notification";
}

/** Routing ids that would fill a one-row preview without telling the reader anything. */
const PREVIEW_NOISE = /\s*(?:↳\s*)?(?:\[(?:ch|dm|msg|thread|chat|guild|reply-to):[^\]]*\]|<@!?\d+>)/g;
/** Leading envelopes the marker's label already says. */
const PREVIEW_ENVELOPE = /^\[(?:notification|chrono (?:hard )?wake:[^\]]*|external notification[^\]]*)\]\s*/;
/** Instructions addressed to the agent after the notification itself. */
const PREVIEW_AGENT_TAIL = /\n\s*\n(?:Action|Filter output):[\s\S]*$/;

/** The first meaningful words of a notification, on one line. */
export function notificationPreview(text: string): string {
  return sanitizeUntrustedText(text)
    .replace(PREVIEW_AGENT_TAIL, "")
    .replace(PREVIEW_ENVELOPE, "")
    .replace(PREVIEW_NOISE, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ── Plan ────────────────────────────────────────────────────────────

/** A user message's notification label, kept while its text and metadata are. */
interface NotificationMemo {
  text: string;
  metadata: UserMessage["metadata"];
  label: string | null;
  plan: NotificationPlan | null;
  /** Its plan shown in full, kept while its sender's title is. */
  shown?: NotificationPlan;
  /** The sender its text names (an external notification's channel), once read. */
  textSource?: string | null;
}

const notificationMemos = new WeakMap<object, NotificationMemo>();

function notificationMemo(msg: UserMessage): NotificationMemo {
  let memo = notificationMemos.get(msg);
  if (!memo || memo.text !== msg.text || memo.metadata !== msg.metadata) {
    const label = notificationLabel(msg);
    memo = { text: msg.text, metadata: msg.metadata, label, plan: label ? { kind: "notification", label } : null };
    notificationMemos.set(msg, memo);
  }
  return memo;
}

/** The line under a notification's bubble. */
function shownProvenance(msg: UserMessage, memo: NotificationMemo, conversationTitle: ((id: string) => string | null) | undefined): string {
  const automation = msg.metadata?.automation;
  // A sender named by the text is read once; a subagent's title can change.
  const source = automation?.kind === "subagent_completion"
    ? notificationSource(msg.text, automation, conversationTitle)
    : memo.textSource !== undefined ? memo.textSource : (memo.textSource = notificationSource(msg.text, automation));
  return notificationProvenance(memo.label!, source);
}

export interface AssistantPlan {
  kind: "assistant";
  /** Per block: true when the block folds away. */
  hidden: readonly boolean[] | null;
  /** A folded turn with no reply drops its model/tokens/time line. */
  metaHidden?: boolean;
  /** Agent chat: recipient label by block index for the exo messages it sent. */
  sendTargets?: ReadonlyMap<number, string>;
}

/**
 * A message that folds away (a notification, a turn with no reply, an
 * informational notice): no rows, or only the blank row before the reply it led to.
 */
export interface HiddenPlan {
  kind: "hidden";
  spacer: boolean;
}

/** A notification that started a turn: no row of its own. */
export interface MergedPlan {
  kind: "merged";
}

/**
 * A notification: an automated bubble with `provenance` below it, cut to its
 * start in the messages view. The chat view leaves it out (planGutter).
 */
export interface NotificationPlan {
  kind: "notification";
  label: string;
  /** The line under its bubble, e.g. `⚙ Subagent completion · from <title>`; set when shown. */
  provenance?: string;
  /** Messages view: the start of its text, when that is not all of it. */
  text?: string;
}

/** A notice only the model was told, in the messages view. */
export interface ModelNoticePlan {
  kind: "model_notice";
  /** The start of its text. */
  text: string;
}

/**
 * A prompt another conversation sent (an exo delegation or follow-up): it reads
 * as this conversation's prompt, in the automated bubble, labelled with its sender.
 */
export interface FromPlan {
  kind: "from";
  label: string;
  /** The text its bubble shows (agent chat, messages view: its start, clampPrompt) when not the prompt's own. */
  text?: string;
}

/**
 * A message another agent sent with `exo message` (a subagent's report, or a
 * reply to a message this conversation sent), outside the chat: it reads as
 * from that agent, a provenance row above its body in full, the header the
 * model reads stripped (docs/delegation-models.md).
 */
export interface AgentMessagePlan {
  kind: "agent_message";
  /** `← <sender title> | woken by: <its task>`, or `← <sender title> | reply`. */
  provenance: string;
  /** The message without its header line. */
  body: string;
}

export type MessagePlan = AssistantPlan | HiddenPlan | MergedPlan | NotificationPlan | FromPlan | AgentMessagePlan | ModelNoticePlan | null;

export interface PendingPlan {
  /** Per pending block: true when folded behind the Working row. */
  hidden: readonly boolean[];
  /** The live turn's folded work, e.g. `7 tool calls, 1 message`. */
  summary: string | null;
  /**
   * The newest step when it is already committed (a client joining mid-turn,
   * or a new round not streaming yet): it renders under the Working row, not in
   * the committed rows above it, so the row never sits below the latest command.
   */
  revealed: Block | null;
  /**
   * The chat view's live turn: "owner" answers him (only a working row shows),
   * "quiet" answers nothing of his (nothing shows). Absent outside the chat view.
   */
  chat?: "owner" | "quiet";
}

export interface HistoryPlan {
  collapse: boolean;
  /** Indexed by messageIndex - start. */
  messages: MessagePlan[];
  /** Comparable per-message signatures for the committed-row cache. */
  signatures: string[];
  pending: PendingPlan | null;
}

interface WorkStats {
  toolCalls: number;
  texts: number;
}

function hasText(block: Block): boolean {
  return block.type === "text" && block.text.trim().length > 0;
}

/** `12 tool calls, 2 messages`; null when nothing but thinking was folded. */
function workSummaryText(stats: WorkStats): string | null {
  const parts: string[] = [];
  if (stats.toolCalls > 0) parts.push(`${stats.toolCalls} tool call${stats.toolCalls === 1 ? "" : "s"}`);
  if (stats.texts > 0) parts.push(`${stats.texts} message${stats.texts === 1 ? "" : "s"}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

function isToolBlock(block: Block): boolean {
  return block.type === "tool_call" || block.type === "tool_result"
    || (block.type === "thinking" && block.elided?.tool === true);
}

export interface PlanHistoryInput {
  messages: readonly Message[];
  start: number;
  pendingAI: AIMessage | null;
  /** Folded (the default); false under Ctrl+I and Ctrl+Shift+I. */
  collapse: boolean;
  /** Title of a conversation by id, for prompts other conversations sent. */
  conversationTitle?: (id: string) => string | null;
  /**
   * Whether a conversation is one of this conversation's subagents. Given only
   * for a top-level conversation: folded, its subagents' messages (an `exo
   * queue` report, a message sent upward) leave no row, like their completion
   * notices. A subagent's own parent's prompts always read as its prompts.
   */
  isOwnSubagent?: (id: string) => boolean;
  /** A message whose turn stays in view (an active durable sleep's clock keeps running). */
  active?: object | null;
  /**
   * The chat view (folded, without Ctrl+O): turns the daemon stamped quiet
   * (ownerReply: false) leave no row, nor does a live turn that answers no
   * message of the owner's; sent messages stay. docs/owner-chat.md.
   */
  chat?: boolean;
  /** The loaded messages start the transcript (no older page): the live turn's scan may end there. */
  startsTranscript?: boolean;
  /**
   * The chat view of a conversation only agents ran (he never wrote in it):
   * what it was sent and what it sent, other than to and from its own
   * subagents (planAgentChat).
   */
  agentChat?: AgentChatInput;
}

export interface AgentChatInput {
  /** One of this conversation's subagents: their traffic stays out, as in his chats. */
  isOwnChild: (id: string) => boolean;
  /** Its parent's id: an exo message to "parent" goes there. */
  parentId: string | null;
  now: number;
  /** `10:07am`, `Yesterday 3:03pm` (metadata.ts formatChatTime). */
  formatTime: (at: number) => string;
}

const NO_SIGNATURE = "";
const HIDDEN: HiddenPlan = { kind: "hidden", spacer: false };
const HIDDEN_SPACER: HiddenPlan = { kind: "hidden", spacer: true };
const MERGED: MergedPlan = { kind: "merged" };
/** A subagent's message in its top-level parent, folded: it leads its turn like a notification. */
const SUBAGENT_MESSAGE: NotificationPlan = { kind: "notification", label: AUTOMATION_LABELS.exo_send };

/** A prompt's agent-message header split off, kept while its text is. */
const agentHeaders = new WeakMap<object, { text: string; split: ReturnType<typeof splitAgentMessageHeader>; plan?: AgentMessagePlan }>();

/** One plain line of text another conversation wrote (a title, a task). */
function plainLine(text: string): string {
  return sanitizeUntrustedText(text).replace(/\s+/g, " ").trim();
}

/** An agent's message (its prompt carries the agent-message header) as from that agent; null for any other prompt. */
function agentMessagePlan(msg: UserMessage, conversationTitle: ((id: string) => string | null) | undefined): AgentMessagePlan | null {
  let memo = agentHeaders.get(msg);
  if (!memo || memo.text !== msg.text) agentHeaders.set(msg, memo = { text: msg.text, split: splitAgentMessageHeader(msg.text) });
  const { header, body } = memo.split;
  if (!header) return null;
  const sender = msg.metadata?.automation?.sourceId ?? header.from;
  const title = plainLine(conversationTitle?.(sender) || header.title || header.from);
  const why = header.relation === "reply" ? "reply" : header.wokenBy ? `woken by: ${plainLine(header.wokenBy)}` : null;
  const provenance = `← ${title}${why ? ` | ${why}` : ""}`;
  if (memo.plan?.provenance !== provenance) memo.plan = { kind: "agent_message", provenance, body };
  return memo.plan;
}

/** An informational transcript notice: it folds with its turn's work. */
function isFoldedNotice(msg: Message | undefined): boolean {
  return msg?.role === "system" && isInformationalNotice(msg);
}

export function planHistory(input: PlanHistoryInput): HistoryPlan {
  const { messages, start, pendingAI, collapse } = input;
  const count = messages.length;
  const plans: MessagePlan[] = new Array(Math.max(0, count - start)).fill(null);
  const signatures: string[] = new Array(Math.max(0, count - start)).fill(NO_SIGNATURE);
  let pending: PendingPlan | null = null;

  for (let index = start; index < count; index++) {
    const msg = messages[index];
    if (msg.role !== "user") continue;
    const automation = msg.metadata?.automation;
    if (automation?.kind === "exo_send") {
      // An agent's message reads as from it, outside the chat; in the chat it stays out with the other automated input.
      const agent = input.chat ? null : agentMessagePlan(msg, input.conversationTitle);
      if (agent) {
        plans[index - start] = agent;
        signatures[index - start] = `g${agent.provenance}`;
        continue;
      }
      if (collapse && automation.sourceId && input.isOwnSubagent?.(automation.sourceId)) {
        plans[index - start] = SUBAGENT_MESSAGE;
        signatures[index - start] = "n";
        continue;
      }
      const label = parentPromptLabel(automation, input.conversationTitle);
      plans[index - start] = { kind: "from", label };
      signatures[index - start] = `f${label}`;
      continue;
    }
    const memo = notificationMemo(msg);
    if (!memo.plan) continue;
    if (collapse) {
      plans[index - start] = memo.plan;
      signatures[index - start] = "n";
      continue;
    }
    const provenance = shownProvenance(msg, memo, input.conversationTitle);
    if (memo.shown?.provenance !== provenance) memo.shown = { ...memo.plan, provenance };
    plans[index - start] = memo.shown;
    signatures[index - start] = `n${provenance}`;
  }
  if (!collapse) return { collapse, messages: plans, signatures, pending };

  const pendingContinues = pendingAI?.role === "assistant";
  let turnStart = start;
  // Notifications delivered while another turn ran have no answer of their own
  // (the next message is another prompt): they join the next turn.
  let orphanStart = -1;
  for (let index = start; index <= count; index++) {
    if (index < count && (index === start || messages[index].role !== "user")) continue;
    const inProgress = index === count && pendingContinues;
    const head = plans[turnStart - start];
    if (!inProgress && index < count && index - turnStart === 1 && head?.kind === "notification") {
      if (orphanStart < 0) orphanStart = turnStart;
      turnStart = index;
      continue;
    }
    // The live turn keeps its newest step in view: the pending one, or until a
    // new round starts streaming (or a client joins mid-turn), the last committed,
    // from before any message delivered into the run.
    const pendingLatest = inProgress ? latestStep(pendingAI!.blocks) : -1;
    const runStart = inProgress ? liveRunStart(messages, start, turnStart, pendingAI!.metadata?.startedAt) : turnStart;
    const reveal = inProgress && pendingLatest < 0 ? latestCommittedStep(messages, runStart, turnStart, index) : null;
    const absorbed = planTurn(messages, start, turnStart, index, inProgress, reveal, plans, signatures, orphanStart >= 0);
    if (absorbed) {
      for (let at = orphanStart; at < turnStart; at++) {
        plans[at - start] = MERGED;
        signatures[at - start] = "m";
      }
    }
    if (inProgress) pending = planPending(messages, start, runStart, index, plans, pendingAI!, pendingLatest, reveal);
    orphanStart = -1;
    turnStart = index;
  }
  revealActiveCall(messages, start, plans, signatures, input.active ?? null);
  planGutter(messages, start, pendingContinues ? liveTurnStart(messages, start) : count, plans, signatures, input.active ?? null);
  if (!pendingAI) revealStandingInterrupt(messages, start, plans, signatures);
  if (!input.chat) planAutomation(messages, start, plans, signatures, input);
  if (input.chat) pending = planChat(messages, start, plans, signatures, pendingContinues ? pending : null, input.startsTranscript === true, pendingAI?.metadata?.startedAt);
  if (input.chat) revealOwnerInterrupts(messages, start, plans, signatures, input.startsTranscript === true);
  if (input.chat && input.agentChat) pending = planAgentChat(messages, start, plans, signatures, pending, input.agentChat, input);
  return { collapse, messages: plans, signatures, pending };
}

// ── Messages view ───────────────────────────────────────────────────

/** Lines and characters of automated input the messages view shows; Ctrl+I shows it whole. */
const AUTOMATION_ROWS = 4;
const AUTOMATION_CHARS = 320;

/**
 * The messages view shows what the agent was told besides his words, each as an
 * automated bubble with its start: notifications, its own subagents' messages
 * without a header (one with it reads as that agent's message) and the notices
 * only the model gets. Applied after the passes that fold work, which read
 * these as part of the work around them.
 */
function planAutomation(messages: readonly Message[], start: number, plans: MessagePlan[], signatures: string[], input: PlanHistoryInput): void {
  for (let index = start; index < messages.length; index++) {
    const msg = messages[index]!;
    if (msg.role === "system" && isModelNotice(msg.metadata)) {
      plans[index - start] = { kind: "model_notice", text: clampPrompt(msg.text, AUTOMATION_ROWS, AUTOMATION_CHARS) };
      signatures[index - start] = "t";
      continue;
    }
    if (msg.role !== "user") continue;
    const memo = notificationMemo(msg);
    if (memo.plan) {
      const provenance = shownProvenance(msg, memo, input.conversationTitle);
      plans[index - start] = { ...memo.plan, provenance, text: clampPrompt(msg.text, AUTOMATION_ROWS, AUTOMATION_CHARS) };
      signatures[index - start] = `N${provenance}`;
      continue;
    }
    const automation = msg.metadata?.automation;
    if (automation?.kind !== "exo_send" || !automation.sourceId || !input.isOwnSubagent?.(automation.sourceId)
        || agentMessagePlan(msg, input.conversationTitle)) continue;
    const label = parentPromptLabel(automation, input.conversationTitle);
    plans[index - start] = { kind: "from", label, text: clampPrompt(msg.text, AUTOMATION_ROWS, AUTOMATION_CHARS) };
    signatures[index - start] = `F${label}`;
  }
}

// ── Agent chat ──────────────────────────────────────────────────────

/** Lines and characters of a prompt from another agent the agent chat shows; Ctrl+O shows it whole. */
export const AGENT_CHAT_PROMPT_ROWS = 6;
export const AGENT_CHAT_PROMPT_CHARS = 480;

/**
 * Whether a conversation only agents ran: no word of his, typed or relayed, in
 * `messages`, and nothing sent to him (a subagent sends him only in his turns).
 */
export function noOwnerWords(messages: readonly Message[]): boolean {
  for (const msg of messages) {
    if (msg.role === "user" && (isOwnerPrompt(msg.text, msg.metadata) || ownerRelayedText(msg.text, msg.metadata) !== null)) return false;
    if (msg.role === "system" && (isSentMessageEntry(msg) || isReactionEntry(msg))) return false;
  }
  return true;
}

/** An exo message's target as a conversation id ("parent" resolved), or null when it is a subagent of this one. */
function agentSendTarget(to: string, chat: AgentChatInput): string | null {
  const id = to === "parent" ? chat.parentId ?? to : to;
  return chat.isOwnChild(id) ? null : id;
}

/** The start of a prompt: its first lines, at most `chars` characters, cut at a word, `…` when cut. */
function clampPrompt(text: string, rows: number, chars: number): string {
  const trimmed = text.trimEnd();
  // Replanned on each streaming frame. Don't split the rest of a long report.
  let cut = trimmed.split("\n", rows).join("\n");
  if (cut.length > chars) {
    const space = cut.lastIndexOf(" ", chars);
    cut = cut.slice(0, space > chars / 2 ? space : chars);
  }
  return cut.length < trimmed.length ? `${cut.trimEnd()} …` : trimmed;
}

/**
 * The chat of a conversation only agents ran (docs/owner-chat.md, Agent chat):
 * the conversation between it and the agents it works for. Prompts other
 * agents sent it (a parent's brief and follow-ups, a peer's note, a reply) are
 * automated bubbles labelled `from <sender> · <time>`, only their start;
 * the exo messages it sent show as its messages. Its subagents' traffic, wakes,
 * notifications, tool work and final work logs stay out, as in his chats. A
 * live turn shows the Working row.
 */
function planAgentChat(
  messages: readonly Message[],
  start: number,
  plans: MessagePlan[],
  signatures: string[],
  pending: PendingPlan | null,
  chat: AgentChatInput,
  { conversationTitle, pendingAI }: PlanHistoryInput,
): PendingPlan | null {
  // Match the daemon's chatEntry even with full tool history. Read backwards:
  // a reminder can put the result in a later fragment or the live tail.
  const failed = new Set<string>();
  for (const block of pendingAI?.blocks ?? []) {
    if (block.type === "tool_result" && block.isError) failed.add(block.toolCallId);
  }
  for (let index = messages.length - 1; index >= start; index--) {
    const msg = messages[index]!;
    if (msg.role === "user") {
      const automation = msg.metadata?.automation;
      if (automation?.kind !== "exo_send" || !automation.sourceId || chat.isOwnChild(automation.sourceId)) continue;
      const { header, body } = splitAgentMessageHeader(msg.text);
      const sender = plainLine(conversationTitle?.(automation.sourceId) || header?.title || automation.sourceId);
      const text = clampPrompt(body, AGENT_CHAT_PROMPT_ROWS, AGENT_CHAT_PROMPT_CHARS);
      const at = msg.metadata?.startedAt;
      const label = at ? `from ${sender} · ${chat.formatTime(at)}` : `from ${sender}`;
      plans[index - start] = { kind: "from", label, ...(text !== msg.text ? { text } : {}) };
      signatures[index - start] = `F${label}`;
      continue;
    }
    if (msg.role !== "assistant") continue;
    let targets: Map<number, string> | undefined;
    for (let i = msg.blocks.length - 1; i >= 0; i--) {
      const block = msg.blocks[i]!;
      if (block.type === "tool_result" && block.isError) failed.add(block.toolCallId);
      if (block.type !== "tool_call" || failed.has(block.toolCallId)) continue;
      const send = exoMessageOf(block);
      if (!send) continue;
      const id = agentSendTarget(send.to, chat);
      if (id === null) continue;
      const title = plainLine(conversationTitle?.(id) || (send.to === "parent" ? "parent" : id));
      (targets ??= new Map()).set(i, title);
    }
    if (!targets) continue;
    const hidden = msg.blocks.map((_, i) => !targets.has(i));
    plans[index - start] = { kind: "assistant", hidden, metaHidden: true, sendTargets: targets };
    // A target's title can arrive or change without the tool block changing.
    signatures[index - start] = `x${JSON.stringify([...targets])}`;
  }
  // Like his own turns: a live turn shows its Working row; its sends land above it.
  return pending ? { ...pending, chat: "owner" } : pending;
}

// ── Chat view ───────────────────────────────────────────────────────

/** How the owner-reply scan reads a loaded message (shared ownerAwaitsReply). */
function ownerReplyMark(msg: Message): OwnerReplyMark {
  if (msg.role === "assistant") return msg.metadata?.ownerReply !== undefined ? "stamped" : null;
  if (msg.role !== "user") return null;
  return isOwnerPrompt(msg.text, msg.metadata) ? "owner" : null;
}

/**
 * Whether the live turn answers the owner: a message of his still waits
 * (shared ownerAwaitsReply). `startsTranscript`: nothing older is left to load.
 */
export function liveTurnAwaitsOwner(messages: readonly Message[], startsTranscript: boolean): boolean {
  return ownerAwaitsReply(messages, messages.length, ownerReplyMark, startsTranscript);
}

/**
 * When the oldest owner message this turn answers was sent, or null when none waits.
 * Older turns may have no reply stamps. Follow the run's start across replays
 * back to its original prompt, keeping any messages that joined it along the way.
 */
export function ownerWaitReader(messages: readonly Message[]) {
  let previous: { end: number; run?: number; anyRun: boolean; since: number | null } | undefined;
  return (end: number, run?: number): number | null => {
    let since: number | null = null;
    let runStartedAt = run;
    let anyRun = false;
    for (let index = Math.min(end, messages.length) - 1; index >= 0; index--) {
      // Repeated sends in one turn walk back to the same prompt. Until
      // another owner prompt enters the scan, its answer still applies
      // for the same run, or any run when the stored work set the start.
      if (since === null && previous?.end === index + 1 && (previous.anyRun || previous.run === runStartedAt)) {
        since = previous.since;
        anyRun ||= previous.anyRun;
        break;
      }
      const msg = messages[index]!;
      const found = ownerReplyMark(msg);
      if (found === "stamped") break;
      if (!msg.metadata) continue;
      if (msg.role === "assistant" || (msg.role === "system" && msg.text === "✗ Daemon restarted")) {
        runStartedAt = msg.metadata.startedAt;
        if (since === null) anyRun = true;
      }
      if (found === "owner") {
        const sentAt = ownerSentAt(msg) ?? msg.metadata.startedAt;
        since = since === null ? sentAt : Math.min(since, sentAt);
      }
      if (since !== null && msg.role === "user" && msg.metadata.startedAt === runStartedAt) break;
    }
    previous = { end, run, anyRun: anyRun || since === null, since };
    return since;
  };
}

/** A message the chat keeps even inside quiet work: a sent message, an error. */
function chatKeeps(msg: Message): boolean {
  return msg.role === "system" && !isReactionEntry(msg) && (isSentMessageEntry(msg) || !isInformationalNotice(msg));
}

/**
 * Fold quiet work out of the folded plan: every turn whose final message the
 * daemon stamped ownerReply: false, with the unstamped turns just before it
 * that no message of the owner's started (an interrupted part of the same
 * automated run), and the live turn when it answers nothing of his. Sent
 * messages and errors stay. Returns the live turn's plan, its work hidden
 * behind the Working row when the turn is quiet.
 */
function planChat(
  messages: readonly Message[],
  start: number,
  plans: MessagePlan[],
  signatures: string[],
  pending: PendingPlan | null,
  startsTranscript: boolean,
  runStartedAt: number | undefined,
): PendingPlan | null {
  const count = messages.length;
  const hideAt = (index: number) => {
    if (chatKeeps(messages[index]!)) return;
    const plan = plans[index - start];
    if (plan?.kind === "merged") return;
    plans[index - start] = HIDDEN;
    signatures[index - start] = "h0";
  };
  const hide = (from: number, to: number) => {
    for (let index = from; index < to; index++) hideAt(index);
  };
  // Only his own words are his bubbles: an automated prompt (a wake, another
  // conversation's message, a restart's replay note) never shows, even when
  // the turn it starts ends as his reply.
  // His relayed messages (Discord, WhatsApp) are answered where they came from:
  // they show only above an old reply to one, stamped his reply (below).
  const relayed = (msg: Message) => msg.role === "user" && ownerRelayedText(msg.text, msg.metadata) !== null;
  for (let index = start; index < count; index++) {
    const msg = messages[index]!;
    if (msg.role === "user" && !isOwnerPrompt(msg.text, msg.metadata) && !relayed(msg)) hideAt(index);
  }
  // Turns, newest first: [from, to) from a user message to the next.
  const live = pending ? liveTurnStart(messages, start) : count;
  for (let index = live; index < count; index++) if (relayed(messages[index]!)) hideAt(index);
  if (pending) {
    const answersOwner = liveTurnAwaitsOwner(messages, startsTranscript && start === 0);
    if (!answersOwner) hide(live, count);
    // Like a messaging app's typing row: the work and the streaming text stay out until the reply is in.
    pending = { ...pending, hidden: pending.hidden.map(() => true), revealed: null, chat: answersOwner ? "owner" : "quiet" };
  }
  let to = live;
  let quiet = false;
  // The newer turn carries this one's run on (his message joined it mid-run, or
  // a restart's replay resumed it): unanswered, its text was work, not a reply.
  let continuation = pending ? continuationStart(messages, live, count, runStartedAt) : undefined;
  while (to > start) {
    let from = to - 1;
    while (from > start && messages[from]!.role !== "user") from--;
    let stamp: boolean | undefined;
    for (let index = to - 1; index >= from && stamp === undefined; index--) {
      const msg = messages[index]!;
      if (msg.role === "assistant" && msg.metadata?.ownerReply !== undefined) stamp = msg.metadata.ownerReply;
    }
    const head = messages[from]!;
    const ownerHead = head.role === "user" && isOwnerPrompt(head.text, head.metadata);
    if (relayed(head) && stamp !== true) hideAt(from);
    // A quiet turn's unstamped predecessors without an owner's prompt belong to its run.
    quiet = stamp === false || (quiet && stamp === undefined && !ownerHead);
    // His own message always shows: a turn that answered it with a message or a reaction is quiet work.
    const carriedOn = continuation !== undefined || messages[to]?.metadata?.automation?.kind === "daemon_restart";
    if (quiet || (carriedOn && stamp === undefined)) hide(ownerHead ? from + 1 : from, to);
    if (ownerHead) quiet = false;
    // Several reports can arrive together (e.g. after compaction). Only
    // the last has work after it. Carry the same start back through each
    // consecutive prompt, stopping at the prompt that began the run.
    continuation = continuationStart(messages, from, to, to === from + 1 ? continuation : undefined);
    to = from;
  }
  return pending;
}

/** A prompt delivered into an existing run is timestamped after that run started. */
function continuationStart(messages: readonly Message[], from: number, to: number, runStart: number | undefined): number | undefined {
  const head = messages[from];
  if (head?.role !== "user" || !head.metadata) return undefined;
  for (let index = from + 1; index < to && runStart === undefined; index++) {
    const msg = messages[index]!;
    if (msg.role === "assistant") runStart = msg.metadata?.startedAt;
  }
  return runStart !== undefined && runStart < head.metadata.startedAt ? runStart : undefined;
}

/**
 * A stop the user asked for stays in view while it ends the history: until
 * their next message or the turn's replay follows it, it folds only then.
 * Applied after the memoized passes, which keep folding it.
 */
function revealStandingInterrupt(messages: readonly Message[], start: number, plans: MessagePlan[], signatures: string[]): void {
  for (let index = messages.length - 1; index >= start; index--) {
    const msg = messages[index];
    if (msg.role !== "system") return;
    if (msg.text !== "✗ Interrupted") continue;
    plans[index - start] = null;
    signatures[index - start] = NO_SIGNATURE;
    return;
  }
}

/**
 * Chat view: a stop that cut off a turn answering him stays under his message
 * for good, also once he sends again, so it never reads as ignored. A stop in
 * quiet work folds with it.
 */
function revealOwnerInterrupts(messages: readonly Message[], start: number, plans: MessagePlan[], signatures: string[], startsTranscript: boolean): void {
  for (let index = start; index < messages.length; index++) {
    const msg = messages[index]!;
    if (msg.role !== "system" || msg.text !== "✗ Interrupted" || plans[index - start] === null) continue;
    if (!ownerAwaitsReply(messages, index, ownerReplyMark, startsTranscript)) continue;
    plans[index - start] = null;
    signatures[index - start] = NO_SIGNATURE;
  }
}

/**
 * A turn suspended in a long Chrono sleep or wait keeps that call in view
 * above its metadata, as a live turn keeps its newest step.
 */
function revealActiveCall(messages: readonly Message[], start: number, plans: MessagePlan[], signatures: string[], active: object | null): void {
  if (!active) return;
  const index = messages.lastIndexOf(active as Message);
  const plan = index >= start ? plans[index - start] : null;
  if (plan?.kind !== "assistant") return;
  const blocks = (active as AIMessage).blocks;
  const block = latestStep(blocks);
  if (block < 0 || blocks[block].type !== "tool_call" || !plan.hidden?.[block]) return;
  const hidden = plan.hidden!.slice();
  hidden[block] = false;
  plans[index - start] = { ...plan, hidden };
  signatures[index - start] = `${signatures[index - start]}|r${block}`;
}

/** Where the live turn starts: its prompt (the last user message), or the window's start. */
function liveTurnStart(messages: readonly Message[], start: number): number {
  for (let index = messages.length - 1; index > start; index--) {
    if (messages[index].role === "user") return index;
  }
  return start;
}

/**
 * A message delivered into the running turn (a next-turn or steering prompt, a
 * notification): queued, and stamped after the run started. A prompt that
 * started its own run (a message-end handoff) carries the run's start.
 */
function deliveredMidRun(msg: Message, runStartedAt: number | undefined): boolean {
  return msg.role === "user" && runStartedAt !== undefined && !!msg.metadata?.queueEntryId
    && (msg.metadata.startedAt ?? 0) > runStartedAt;
}

/** Where the running turn's work starts: its live turn, reaching back past messages delivered into it. */
function liveRunStart(messages: readonly Message[], start: number, turnStart: number, runStartedAt: number | undefined): number {
  let at = turnStart;
  while (at > start && deliveredMidRun(messages[at], runStartedAt)) {
    at--;
    while (at > start && messages[at].role !== "user") at--;
  }
  return at;
}

/**
 * The newest committed step of the running turn. One from before a delivered
 * message stays only while it is a command: text there is a reply, already in view.
 */
function latestCommittedStep(messages: readonly Message[], runStart: number, turnStart: number, to: number): StepRef | null {
  for (let at = to - 1; at >= runStart; at--) {
    const msg = messages[at];
    if (msg.role !== "assistant") continue;
    const block = latestStep(msg.blocks);
    if (block < 0) continue;
    return at >= turnStart || msg.blocks[block].type === "tool_call" ? { message: at, block } : null;
  }
  return null;
}

// ── Folded stretches ────────────────────────────────────────────────

interface GutterSegment {
  from: number;
  to: number;
  /** owner: a prompt (typed, relayed or from another conversation); note: a notification; none: the window opens mid-turn. */
  head: "owner" | "note" | "none";
  /** Shows text (or attached images) after its folded work. */
  reply: boolean;
  /** Folds something away: a notification, tool calls, interim text or a notice. */
  folded: boolean;
}

function gutterSegment(messages: readonly Message[], start: number, from: number, to: number, plans: readonly MessagePlan[], active: object | null): GutterSegment {
  const first = messages[from];
  const headPlan = plans[from - start];
  const head = first.role !== "user" ? "none"
    : headPlan?.kind === "notification" || headPlan?.kind === "merged" ? "note" : "owner";
  let reply = false;
  let folded = head === "note";
  for (let index = from; index < to; index++) {
    const msg = messages[index];
    if (isFoldedNotice(msg)) folded = true;
    if (msg.role !== "assistant") continue;
    const plan = plans[index - start];
    const hidden = plan?.kind === "assistant" ? plan.hidden : null;
    msg.blocks.forEach((block, blockIndex) => {
      // Attached images show under their message even when its tool calls fold:
      // they keep the segment, so a message delivered into the turn after them
      // cannot fold them away with the work before it.
      if (block.type === "tool_result" && block.images?.length) reply = true;
      if (hidden?.[blockIndex]) {
        if (block.type === "tool_call" || hasText(block)) folded = true;
      } else if (hasText(block)) {
        reply = true;
      }
    });
    if (msg === active) reply = true;
  }
  return { from, to, head, reply, folded };
}

/**
 * A stretch of history between replies (notifications, turns with no reply, a
 * reply's tool calls, notices) leaves no row; the next reply follows the last
 * one as in a plain chat.
 */
function planGutter(
  messages: readonly Message[],
  start: number,
  liveFrom: number,
  plans: MessagePlan[],
  signatures: string[],
  active: object | null,
): void {
  const memo = gutterMemos.get(messages);
  if (memo && gutterMemoValid(memo, messages, start, liveFrom, active, plans, signatures)) {
    for (let index = start; index < liveFrom; index++) {
      plans[index - start] = memo.outPlans[index - start];
      signatures[index - start] = memo.outSignatures[index - start];
    }
    return;
  }
  const inPlans = plans.slice(0, liveFrom - start);
  const inSignatures = signatures.slice(0, liveFrom - start);
  planGutterFresh(messages, start, liveFrom, plans, signatures, active);
  gutterMemos.set(messages, {
    start, liveFrom, active,
    messages: messages.slice(start, liveFrom),
    inPlans, inSignatures,
    outPlans: plans.slice(0, liveFrom - start),
    outSignatures: signatures.slice(0, liveFrom - start),
  });
}

/**
 * The last folded plan of a message list, reused while its inputs hold: every
 * streaming frame plans the whole loaded history, so without it long
 * conversations re-derived and re-allocated every stretch per frame.
 */
interface GutterMemo {
  start: number;
  liveFrom: number;
  active: object | null;
  messages: Message[];
  inPlans: MessagePlan[];
  inSignatures: string[];
  outPlans: MessagePlan[];
  outSignatures: string[];
}

const gutterMemos = new WeakMap<object, GutterMemo>();

function gutterMemoValid(
  memo: GutterMemo,
  messages: readonly Message[],
  start: number,
  liveFrom: number,
  active: object | null,
  plans: readonly MessagePlan[],
  signatures: readonly string[],
): boolean {
  if (memo.start !== start || memo.liveFrom !== liveFrom || memo.active !== active) return false;
  for (let index = start; index < liveFrom; index++) {
    const at = index - start;
    if (memo.messages[at] !== messages[index]) return false;
    // planTurn reuses its plan objects while a turn is unchanged; other plans compare by signature
    // (an agent message's carries its receiver's title, with no plan).
    if (messages[index].role === "assistant" ? memo.inPlans[at] !== plans[at] : memo.inSignatures[at] !== signatures[at]) return false;
  }
  return true;
}

function planGutterFresh(
  messages: readonly Message[],
  start: number,
  liveFrom: number,
  plans: MessagePlan[],
  signatures: string[],
  active: object | null,
): void {
  const set = (index: number, plan: MessagePlan) => {
    plans[index - start] = plan;
    signatures[index - start] = gutterSignature(plan);
  };
  /** Fold a segment's members away; the reply segment keeps its reply. */
  const fold = (segment: GutterSegment, keep: boolean, spacer = keep) => {
    for (let index = segment.from; index < segment.to; index++) {
      const msg = messages[index];
      const plan = plans[index - start];
      if (msg.role === "user" && segment.head === "note" && index === segment.from) {
        set(index, keep && spacer ? HIDDEN_SPACER : HIDDEN);
      } else if (msg.role === "user" && (plan?.kind === "notification" || plan?.kind === "merged")) {
        // A notification delivered mid-turn folds with its turn.
        set(index, HIDDEN);
      } else if (isFoldedNotice(msg)) {
        set(index, HIDDEN);
      } else if (msg.role === "assistant" && plan?.kind === "assistant" && !keep) {
        set(index, HIDDEN);
      }
    }
  };

  /** A reply ends the stretch: everything folded before it goes, and its own work. */
  const anchored = (members: readonly GutterSegment[]) => {
    if (!members.some(segment => segment.folded)) return;
    const reply = members[members.length - 1];
    // A prompt's bubble already leaves a blank row above the reply its turn led to.
    const afterPrompt = members[0].head === "owner";
    for (const segment of members) fold(segment, segment === reply, !afterPrompt);
  };
  /** Nothing answered after them: they go without a trace. */
  const unanchored = (members: readonly GutterSegment[]) => {
    for (const segment of members) if (segment.folded) fold(segment, false);
  };

  let stretch: GutterSegment[] = [];
  let from = start;
  for (let index = start + 1; index <= liveFrom; index++) {
    if (index < liveFrom && messages[index].role !== "user") continue;
    if (from >= index) continue;
    const segment = gutterSegment(messages, start, from, index, plans, active);
    from = index;
    if (segment.head === "owner") {
      unanchored(stretch);
      stretch = [];
      if (segment.reply) anchored([segment]);
      else if (segment.folded) stretch.push(segment);
      continue;
    }
    stretch.push(segment);
    if (segment.reply) {
      anchored(stretch);
      stretch = [];
    }
  }
  unanchored(stretch);
}

function gutterSignature(plan: MessagePlan): string {
  if (!plan) return "";
  switch (plan.kind) {
    case "hidden":
      return `h${plan.spacer ? 1 : 0}`;
    case "assistant":
      return `a${plan.hidden ? plan.hidden.map(value => value ? 1 : 0).join("") : "*"}|${plan.metaHidden ? 1 : 0}`;
    case "notification":
      return "n";
    case "from":
      return `f${plan.label}`;
    case "agent_message":
      return `g${plan.provenance}`;
    case "model_notice":
      return "t";
    case "merged":
      return "m";
  }
}

// ── Turns ───────────────────────────────────────────────────────────

interface StepRef {
  message: number;
  block: number;
}

/** The step a live turn is on: streaming text, else its newest tool call; -1 when neither. */
function latestStep(blocks: readonly Block[]): number {
  const last = blocks.length - 1;
  if (last >= 0 && hasText(blocks[last])) return last;
  for (let index = last; index >= 0; index--) {
    if (blocks[index].type === "tool_call") return index;
  }
  return -1;
}

/** A turn's memo identity: a token per opening message. */
const turnTokens = new WeakMap<object, object>();

function turnKey(messages: readonly Message[], turnStart: number, fallback: object): object {
  const head = messages[turnStart] ?? fallback;
  let token = turnTokens.get(head);
  if (!token) turnTokens.set(head, token = {});
  return token;
}

/**
 * A reply split by its turn's last tool calls keeps its first part in the
 * folded view (splitReplyReveal, shared with the daemon's folded-work elision):
 * the turn's assistant blocks are read as one sequence across its messages.
 */
function revealSplitReply(messages: readonly Message[], from: number, hiddenByMessage: Array<boolean[] | null>): void {
  const steps: Array<{ message: number; block: number }> = [];
  const blocks: Block[] = [];
  for (let index = from; index < from + hiddenByMessage.length; index++) {
    if (!hiddenByMessage[index - from]) continue;
    (messages[index] as AIMessage).blocks.forEach((value, block) => {
      steps.push({ message: index, block });
      blocks.push(value);
    });
  }
  for (const step of splitReplyReveal(blocks)) {
    const { message, block } = steps[step]!;
    hiddenByMessage[message - from]![block] = false;
  }
}

function planTurn(
  messages: readonly Message[],
  start: number,
  from: number,
  to: number,
  inProgress: boolean,
  reveal: StepRef | null,
  plans: MessagePlan[],
  signatures: string[],
  /** Notifications before the turn had no answer of their own. */
  orphans: boolean,
): boolean {
  if (from >= to) return false;
  const key = turnKey(messages, from, messages[from]);
  const memo = turnMemos.get(key);
  const headPlan = plans[from - start];
  const notified = headPlan?.kind === "notification";
  if (memo && memo.notified === notified && memo.orphans === orphans && turnMemoValid(memo, messages, from, to, inProgress, reveal)) {
    for (let index = from; index < to; index++) {
      const role = messages[index].role;
      if (role === "user" ? !(index === from && memo.merged) : role !== "assistant" && !isFoldedNotice(messages[index])) continue;
      plans[index - start] = memo.plans[index - from];
      signatures[index - start] = memo.signatures[index - from];
    }
    return memo.absorbed;
  }

  // The final reply is the text after the last tool block; everything before
  // it is work. A turn still running has no final reply yet: all of it folds
  // (its newest step renders under the Working row).
  let lastToolMessage = -1;
  let lastToolBlock = -1;
  for (let index = to - 1; index >= from && lastToolMessage < 0; index--) {
    const msg = messages[index];
    if (msg.role !== "assistant") continue;
    for (let block = msg.blocks.length - 1; block >= 0; block--) {
      if (isToolBlock(msg.blocks[block])) {
        lastToolMessage = index;
        lastToolBlock = block;
        break;
      }
    }
  }

  let firstAssistant = -1;
  let reply = false;
  const hiddenByMessage: Array<boolean[] | null> = [];
  for (let index = from; index < to; index++) {
    const msg = messages[index];
    if (msg.role !== "assistant") {
      hiddenByMessage.push(null);
      continue;
    }
    if (firstAssistant < 0) firstAssistant = index;
    hiddenByMessage.push(msg.blocks.map((block, blockIndex) => inProgress
      || index < lastToolMessage
      || (index === lastToolMessage && blockIndex <= lastToolBlock)
      || block.type === "thinking"));
  }
  if (!inProgress && lastToolMessage >= 0) revealSplitReply(messages, from, hiddenByMessage);
  for (let index = from; index < to; index++) {
    const hidden = hiddenByMessage[index - from];
    if (hidden && (messages[index] as AIMessage).blocks.some((block, blockIndex) => hasText(block) && !hidden[blockIndex])) reply = true;
  }
  // A folded turn with nothing to read drops its metadata line.
  const metaHidden = !inProgress && !reply;
  for (let index = from; index < to; index++) {
    const hidden = hiddenByMessage[index - from];
    if (!hidden) continue;
    plans[index - start] = { kind: "assistant", hidden, ...(metaHidden ? { metaHidden } : {}) };
    signatures[index - start] = `a${hidden.map(value => value ? 1 : 0).join("")}|${metaHidden ? 1 : 0}`;
  }

  // A notification that started the turn folds with it; one nothing answered yet folds on its own.
  const answered = firstAssistant >= 0 || inProgress;
  const merged = notified && answered;
  if (merged) {
    plans[from - start] = MERGED;
    signatures[from - start] = "m";
  }
  const absorbed = orphans && answered;
  // Informational notices (a daemon restart, a retry…) fold with the turn's work.
  for (let index = from; index < to; index++) {
    if (!isFoldedNotice(messages[index])) continue;
    plans[index - start] = HIDDEN;
    signatures[index - start] = "h0";
  }
  turnMemos.set(key, {
    notified,
    merged,
    orphans,
    absorbed,
    messages: messages.slice(from, to),
    blockCodes: messages.slice(from, to).map(msg => msg.role === "assistant" ? msg.blocks.map(blockCode) : null),
    inProgress,
    reveal: reveal ? { message: reveal.message - from, block: reveal.block } : null,
    plans: plans.slice(from - start, to - start),
    signatures: signatures.slice(from - start, to - start),
  });
  return absorbed;
}

interface TurnMemo {
  /** Whether a notification started the turn, and whether it folds with it. */
  notified: boolean;
  merged: boolean;
  /** Whether unanswered notifications came before the turn, and whether they joined it. */
  orphans: boolean;
  absorbed: boolean;
  messages: Message[];
  /** blockCode of every block of each assistant message. */
  blockCodes: Array<number[] | null>;
  inProgress: boolean;
  /** Relative to the turn's first message. */
  reveal: StepRef | null;
  plans: MessagePlan[];
  signatures: string[];
}

/** Last plan of each turn, keyed by turnKey: unchanged turns skip planning. */
const turnMemos = new WeakMap<object, TurnMemo>();

/** What a plan reads from a block: its type and, for text, whether it is blank. */
function blockCode(block: Block): number {
  switch (block.type) {
    case "thinking": return 0;
    case "text": return hasText(block) ? 2 : 1;
    case "tool_call": return 3;
    case "tool_result": return 4;
  }
}

function turnMemoValid(
  memo: TurnMemo,
  messages: readonly Message[],
  from: number,
  to: number,
  inProgress: boolean,
  reveal: StepRef | null,
): boolean {
  if (memo.messages.length !== to - from || memo.inProgress !== inProgress) return false;
  if ((memo.reveal === null) !== (reveal === null)) return false;
  if (memo.reveal && reveal && (memo.reveal.message !== reveal.message - from || memo.reveal.block !== reveal.block)) return false;
  for (let index = from; index < to; index++) {
    const msg = messages[index];
    if (memo.messages[index - from] !== msg) return false;
    if (msg.role !== "assistant") continue;
    const codes = memo.blockCodes[index - from]!;
    if (codes.length !== msg.blocks.length) return false;
    for (let block = 0; block < codes.length; block++) {
      if (codes[block] !== blockCode(msg.blocks[block])) return false;
    }
  }
  return true;
}

function planPending(
  messages: readonly Message[],
  start: number,
  from: number,
  to: number,
  plans: readonly MessagePlan[],
  pendingAI: AIMessage,
  latest: number,
  reveal: StepRef | null,
): PendingPlan {
  const stats: WorkStats = { toolCalls: 0, texts: 0 };
  // The whole run's folded work: a message delivered into it does not reset the count.
  for (let index = from; index < to; index++) {
    const msg = messages[index];
    const plan = plans[index - start];
    if (msg.role !== "assistant" || plan?.kind !== "assistant") continue;
    msg.blocks.forEach((block, blockIndex) => {
      if (!plan.hidden?.[blockIndex] || (reveal?.message === index && reveal.block === blockIndex)) return;
      if (block.type === "tool_call") stats.toolCalls++;
      else if (hasText(block)) stats.texts++;
    });
  }
  const hidden = pendingAI.blocks.map((block, index) => {
    const isHidden = index !== latest;
    if (isHidden) {
      if (block.type === "tool_call") stats.toolCalls++;
      else if (hasText(block)) stats.texts++;
    }
    return isHidden;
  });
  const revealed = reveal ? (messages[reveal.message] as Extract<Message, { role: "assistant" }>).blocks[reveal.block] ?? null : null;
  return { hidden, summary: workSummaryText(stats), revealed };
}
