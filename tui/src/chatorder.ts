/**
 * The chat view's order (docs/owner-chat.md): his messages sit at the time he
 * sent them, not when the agent took them. A message he sent while a turn ran
 * waits in the queue until the turn's next tool boundary; a message the agent
 * sent him meanwhile is stored first, as the model saw it. The chat shows his
 * earlier message above it. Display only: the transcript keeps its order, and
 * every other view shows it as stored.
 */

import { isOwnerPrompt, isReactionEntry, isSentMessageEntry, type Message } from "./messages";
import type { HistoryPlan } from "./turncollapse";

/** When he sent his message: when it was queued, else when it was delivered. */
export function ownerSentAt(msg: Message): number | null {
  return msg.metadata?.queuedAt ?? msg.metadata?.startedAt ?? null;
}

/** The agent's message to him that shows in the chat. */
function agentSend(msg: Message): boolean {
  return msg.role === "system" && isSentMessageEntry(msg);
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
    if (plan.messages[index - start]?.kind === "hidden") continue;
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
 * Stored indices of sends that belong among the queued bubbles. Walk the
 * displayed slots: earlier delivered prompts may already have moved above
 * a send. Use the same barriers as chatDisplayOrder so delivery cannot
 * make a bubble jump across a hidden report or a visible error.
 */
export function sendsAfterQueued(
  messages: readonly Message[], start: number, queuedSince: number, plan: HistoryPlan, order: readonly number[] | null,
): number[] {
  const out: number[] = [];
  for (let slot = messages.length - 1; slot >= start; slot--) {
    const index = order?.[slot - start] ?? slot;
    const msg = messages[index]!;
    if (agentSend(msg)) {
      if ((msg.metadata?.startedAt ?? -Infinity) <= queuedSince) break;
      out.push(index);
    } else if (!showsNothing(msg, plan.messages[index - start])) break;
  }
  return out.reverse();
}
