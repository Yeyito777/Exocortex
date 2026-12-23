/**
 * The chat view's order (docs/owner-chat.md): every message sits where it was
 * sent. A message he sends while a turn runs waits in the queue and is stored
 * once the turn takes it, after whatever the agent sent meanwhile (the order
 * the model saw). The chat shows neither the wait nor the delivery: his
 * waiting messages are listed with the stored ones, all by send time, so the
 * delivery changes nothing on screen. Display only: the transcript, the
 * model's context and the other views keep the stored order.
 */

import { isOwnerPrompt, type Message, type MessageQuote, type UserMessage } from "./messages";
import type { QueuedMessage } from "./state";
import type { HistoryPlan, MessagePlan } from "./turncollapse";

/** When he sent his message: when it was queued, else when its turn started. */
export function ownerSentAt(msg: Message): number | null {
  return msg.metadata?.queuedAt ?? msg.metadata?.startedAt ?? null;
}

const waitingMessages = new WeakMap<QueuedMessage, UserMessage>();
const waitingEntries = new WeakMap<object, QueuedMessage>();

/** The queue entry behind a chat message still waiting there, if it is one. */
export function waitingEntryOf(message: object): QueuedMessage | undefined {
  return waitingEntries.get(message);
}

/** His waiting message as the message it becomes, kept while its queue entry is. */
export function waitingMessage(entry: QueuedMessage, quote: MessageQuote | null, now: number): UserMessage {
  let message = waitingMessages.get(entry);
  const replyTo = message?.metadata?.replyTo;
  if (!message || message.text !== entry.text || message.images !== entry.images || replyTo?.id !== quote?.id || replyTo?.excerpt !== quote?.excerpt) {
    const at = entry.createdAt ?? now;
    message = { role: "user", text: entry.text, images: entry.images, metadata: { startedAt: at, endedAt: at, model: "", tokens: 0, ...(quote ? { replyTo: quote } : {}) } };
    waitingMessages.set(entry, message);
    waitingEntries.set(message, entry);
  }
  return message;
}

/** The loaded history as the chat shows it. Slots before `start` are as stored. */
export interface ChatOrder {
  messages: Message[];
  /** By slot from `start`. */
  plans: MessagePlan[];
  signatures: string[];
  /** Slot to index in the stored messages; -1 for a message still waiting in the queue. */
  stored: number[];
}

/** Whether a stored message shows anything in the chat. */
function shows(msg: Message, plan: MessagePlan | undefined): boolean {
  if (plan?.kind === "hidden" || plan?.kind === "merged") return false;
  if (msg.role !== "assistant") return true;
  const hidden = plan?.kind === "assistant" ? plan.hidden : null;
  return msg.blocks.some((block, index) => (block.type === "tool_result" && !!block.images?.length)
    || (!hidden?.[index] && block.type === "text" && block.text.trim() !== ""));
}

/**
 * The chat's order of the loaded history and his waiting messages, or null
 * when it is the stored order. Only his messages that waited in the queue
 * move: each goes up to right before the first message sent after it.
 * `sentAt` is a stored message's send time, null when the history doesn't say.
 */
export function chatOrder(
  messages: readonly Message[],
  start: number,
  plan: HistoryPlan,
  waiting: readonly { entry: QueuedMessage; message: UserMessage }[],
  sentAt: (index: number) => number | null,
): ChatOrder | null {
  // Entries of `slots`: an index into `messages`, or -1 - n for waiting message n.
  let slots: number[] | null = null;
  const stand = () => slots ??= Array.from({ length: messages.length - start }, (_, slot) => start + slot);
  /** The slot, among the first `end`, before which a message of his sent at `at` goes. */
  const slotFor = (at: number, end: number): number => {
    let target = end;
    for (let slot = end - 1; slot >= 0; slot--) {
      const index = slots ? slots[slot]! : start + slot;
      if (index < 0) {
        const other = waiting[-1 - index]!.entry;
        if (!other.optimistic && (other.createdAt ?? Infinity) <= at) break;
        target = slot;
        continue;
      }
      const msg = messages[index]!;
      if (msg.role === "system_instructions") break;
      if (!shows(msg, plan.messages[index - start])) continue;
      // One he sent straight to the agent, on his machine's clock: what he queued came after it.
      if (msg.role === "user" && msg.metadata?.queuedAt === undefined) break;
      const other = msg.role === "user" ? ownerSentAt(msg) : sentAt(index);
      // No time of its own (a local notice): what stands before it decides.
      if (other === null) continue;
      if (other <= at) break;
      target = slot;
    }
    // The agent's message stays in one piece with the work stored right before it.
    const indexAt = (slot: number) => slots ? slots[slot]! : start + slot;
    while (target > 0 && target < end && indexAt(target) >= 0 && indexAt(target - 1) === indexAt(target) - 1
      && messages[indexAt(target)]!.role === "assistant" && messages[indexAt(target - 1)]!.role === "assistant") target--;
    return target;
  };

  for (let index = start; index < messages.length; index++) {
    const msg = messages[index]!;
    const at = msg.metadata?.queuedAt;
    if (msg.role !== "user" || at === undefined || !isOwnerPrompt(msg.text, msg.metadata) || !shows(msg, plan.messages[index - start])) continue;
    // Moves so far only touched the slots before this one: it is still in its own.
    const slot = index - start;
    const target = slotFor(at, slot);
    if (target === slot) continue;
    stand().splice(slot, 1);
    stand().splice(target, 0, index);
  }
  waiting.forEach(({ entry }, index) => {
    const end = stand().length;
    // One the daemon doesn't have yet is the newest message there is.
    stand().splice(entry.optimistic || entry.createdAt === undefined ? end : slotFor(entry.createdAt, end), 0, -1 - index);
  });
  if (!slots) return null;

  const order: number[] = slots;
  const at = (index: number) => index < 0 ? waiting[-1 - index]!.message : messages[index]!;
  const nextStored = (slot: number) => order[slot + 1] === order[slot]! + 1;
  return {
    messages: [...messages.slice(0, start), ...order.map(at)],
    plans: order.map(index => index < 0 ? null : plan.messages[index - start]!),
    // The rows under a reply depend on the message stored after it, which its cached
    // neighbour no longer stands for where the two were parted.
    signatures: order.map((index, slot) => {
      if (index < 0) return "w";
      const signature = plan.signatures[index - start]!;
      return messages[index]!.role === "assistant" && !nextStored(slot) ? `${signature}|p${messages[index + 1]?.role ?? ""}` : signature;
    }),
    stored: order.map(index => index < 0 ? -1 : index),
  };
}
