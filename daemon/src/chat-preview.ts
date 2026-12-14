import { ownerRelayedText, splitReplyReveal, type Block } from "./messages";
import type { ChatPreviewEvent, ConversationLoadedEvent, DisplayEntry } from "./protocol";

/**
 * A picture only. Preserve turn boundaries and stamps so the client's Chat
 * filter still decides which replies, sent messages and errors are visible.
 * Never use these shortened arrays as a base for a delta or a history cursor.
 */
export function chatPreview(page: ConversationLoadedEvent): ChatPreviewEvent | null {
  if (!page.reqId) return null;
  const entries: DisplayEntry[] = [];
  const originalBytes = Buffer.byteLength(JSON.stringify(page.entries));
  if (originalBytes < 48 * 1024) return null;
  for (let from = 0; from < page.entries.length;) {
    let to = from + 1;
    while (to < page.entries.length && page.entries[to]!.type !== "user") to++;
    // The folded reply starts after the turn's last tool, except when
    // splitReplyReveal keeps an earlier paragraph and the intervening calls.
    const blocks: Block[] = [];
    let stamp: boolean | undefined;
    let start = 0;
    for (let i = from; i < to; i++) {
      const entry = page.entries[i]!;
      if (entry.type !== "ai") continue;
      stamp = entry.metadata?.ownerReply ?? stamp;
      for (const block of entry.blocks) {
        blocks.push(block);
        if (block.type === "tool_call" || block.type === "tool_result") start = blocks.length;
      }
    }
    start = stamp === false ? blocks.length : splitReplyReveal(blocks)[0] ?? start;
    let offset = 0;
    for (let i = from; i < to; i++) {
      const entry = page.entries[i]!;
      if (entry.type === "ai") {
        const kept = entry.blocks.filter((block, index) => offset + index >= start && block.type !== "thinking");
        offset += entry.blocks.length;
        entries.push({ ...entry, blocks: kept });
      } else if (entry.type === "user" && entry.metadata?.automation && ownerRelayedText(entry.text, entry.metadata) === null) {
        entries.push({ type: "user", text: "", metadata: entry.metadata });
      } else {
        entries.push(entry);
      }
    }
    from = to;
  }
  const preview: ChatPreviewEvent = {
    type: "chat_preview", reqId: page.reqId, convId: page.convId, entries,
    hasOlderHistory: !!page.hasOlderHistory,
    ...(page.pendingAI ? { pendingMetadata: page.pendingAI.metadata } : {}),
  };
  // A short first flight earns its extra bytes only on a work-heavy page.
  const bytes = Buffer.byteLength(JSON.stringify(preview));
  return bytes <= 160 * 1024 && bytes * 3 <= originalBytes ? preview : null;
}
