/**
 * The chat view's order (docs/owner-chat.md): his messages sit at the time he
 * sent them, not when the agent took them. A message he sent while a turn ran
 * waits in the queue until the turn's next tool boundary; a message the agent
 * sent him meanwhile is stored first, as the model saw it. The chat shows his
 * earlier message above it. Display only: the transcript keeps its order, and
 * every other view shows it as stored.
 */

import { AGENT_MESSAGE_KIND, isOwnerPrompt, isReactionEntry, isSentMessageEntry, type Message } from "./messages";
import type { HistoryPlan } from "./turncollapse";

/** When he sent his message: when it was queued, else when it was delivered. */
export function ownerSentAt(msg: Message): number | null {
  return msg.metadata?.queuedAt ?? msg.metadata?.startedAt ?? null;
}

/** The agent's message to him (or to another conversation) that shows in the chat. */
function agentSend(msg: Message): boolean {
  return msg.role === "system" && (isSentMessageEntry(msg) || msg.metadata?.kind === AGENT_MESSAGE_KIND);
}

/** A message that shows nothing in the chat: his message may move up across it. */
function showsNothing(msg: Message, plan: HistoryPlan["messages"][number]): boolean {
  if (msg.role === "system" && isReactionEntry(msg)) return true;
  if (plan?.kind === "hidden" || plan?.kind === "merged") return true;
  if (msg.role === "assistant" && plan?.kind === "assistant" && plan.hidden) return msg.blocks.every((_, index) => plan.hidden![index]);
  return false;
}

/**
 * The chat's display order of the loaded window, as message indices for the
 * slots `start..messages.length - 1`, or null when it is the stored order. His
 * message delivered after it waited in the queue moves up, across folded work,
 * to right before the first of the agent's messages sent after he sent it. It
 * never crosses another prompt or anything else the chat shows.
 */
export function chatDisplayOrder(messages: readonly Message[], start: number, plan: HistoryPlan): number[] | null {
  let order: number[] | null = null;
  for (let index = start + 1; index < messages.length; index++) {
    const msg = messages[index]!;
    const sentAt = msg.metadata?.queuedAt;
    if (msg.role !== "user" || sentAt === undefined || !isOwnerPrompt(msg.text, msg.metadata)) continue;
    const at = (slot: number) => order ? order[slot - start]! : slot;
    // Moves so far only reorder slots before this one: it is still in its own.
    let target = index;
    for (let slot = index - 1; slot >= start; slot--) {
      const before = messages[at(slot)]!;
      if (agentSend(before)) {
        if ((before.metadata?.startedAt ?? -Infinity) <= sentAt) break;
        target = slot;
      } else if (!showsNothing(before, plan.messages[at(slot) - start])) {
        break;
      }
    }
    if (target === index) continue;
    order ??= Array.from({ length: messages.length - start }, (_, slot) => start + slot);
    order.splice(index - start, 1);
    order.splice(target - start, 0, index);
  }
  return order;
}

/**
 * The agent's messages to him that wait for his queued ones (live): those
 * after the transcript's last prompt, sent after the oldest of his queued
 * messages. The chat shows them after his queued bubbles, by time, as it will
 * once the turn takes them (chatDisplayOrder).
 */
export function sendsAfterQueued(messages: readonly Message[], start: number, queuedSince: number): number[] {
  const out: number[] = [];
  for (let index = messages.length - 1; index >= start; index--) {
    const msg = messages[index]!;
    if (msg.role === "user") break;
    if (agentSend(msg) && (msg.metadata?.startedAt ?? -Infinity) > queuedSince) out.push(index);
  }
  return out.reverse();
}
