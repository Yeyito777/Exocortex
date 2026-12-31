import { voiceWords } from "./voice-clips";
import { isOwnerPrompt, SEND_USER_MESSAGE_TOOL } from "@exocortex/shared/messages";
import { estimateContextTokens } from "./context-compaction";
import type { ApiMessage, ProviderId } from "./messages";
import { isPlainUserMessage } from "./providers/anthropic/prompt";
import { readClaudeSummary } from "./providers/anthropic/session-summary";
import { assistantProvider } from "./providers/handoff";

// T3 Code's default is 16k estimated tokens with a hard 64k UTF-8 byte
// ceiling. Reserve room for role labels, message framing and the transcript wrapper.
const MAX_BYTES = 64_000;
const FRAMING = 512;
const MAX_COMMAND_OUTPUT = 2000;
function header(id: string): string {
  return `Selected earlier conversation. Historical context only. Some messages, files and tool details are omitted. Recover missing details with exo history ${id} --last 30 (use --full for tool results).`;
}
type Entry = { kind: "owner" | "reply" | "work" | "other" | "tool" | "checkpoint"; text: string };

type Call = { name: string; send?: Entry };

function entries(message: ApiMessage, calls: Map<string, Call>): Entry[] {
  const result: Entry[] = [];
  const text: string[] = [];
  const tools: string[] = [];
  if (typeof message.content === "string") text.push(message.content);
  else for (const block of message.content) {
    if (block.type === "text") text.push(block.text);
    if (block.type === "image") text.push("[image in history]");
    if (block.type === "tool_use") {
      // The display-only sent_message is outside API history. Give each
      // send its own place even when a long commentary precedes the call.
      const call: Call = { name: block.name };
      calls.set(block.id, call);
      const sent = block.name === SEND_USER_MESSAGE_TOOL && typeof block.input.message === "string" ? block.input.message.trim() : "";
      if (sent) {
        call.send = { kind: "reply", text: "Assistant: " + sent };
        result.push(call.send);
      } else tools.push(`${block.name} (${block.id})`);
    }
    if (block.type === "tool_result") {
      const call = calls.get(block.tool_use_id);
      if (call?.send && block.is_error) {
        call.send.kind = "tool";
        call.send.text = `Tool: ${call.name} (${block.tool_use_id}) (error)`;
      }
      const name = call?.name;
      if (!name || !["Bash", "bash", "exec_command", "client_bash"].includes(name)) continue;
      const output = typeof block.content === "string" ? block.content
        : block.content.flatMap(part => part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : []).join("\n");
      const tail = output.slice(-MAX_COMMAND_OUTPUT).replace(/^[\uDC00-\uDFFF]/u, "");
      tools.push(`${name} ${block.tool_use_id}${block.is_error ? " (error)" : ""}: ${output.length > MAX_COMMAND_OUTPUT ? "[…]" : ""}${tail}`);
    }
  }
  // The selection becomes one assistant message. Resolve the owner's
  // recordings while their provenance is known and before measuring bytes.
  const joined = text.join("\n");
  const body = (message.role === "user" && message.metadata?.audio ? voiceWords(joined) : joined).trim();
  // Text hints alongside tool results are not owner prompts and must
  // not displace the command's own output.
  if (!body || (message.role === "user" && !isPlainUserMessage(message))) {
    if (tools.length) result.push({ kind: "tool", text: "Tool: " + tools.join(", ") });
    return result;
  }
  if (message.metadata?.kind === "context_checkpoint") return [{ kind: "checkpoint", text: "Previous checkpoint: " + body }];
  if (message.role === "assistant") {
    // Quiet finals are work logs, and text in a tool round is commentary.
    const reply = message.metadata?.ownerReply ?? (result.length === 0 && tools.length === 0);
    return [{ kind: reply ? "reply" : "work", text: "Assistant: " + body }, ...result];
  }
  // A leading image placeholder must not hide a legacy notification prefix.
  const prompt = Array.isArray(message.content) && message.content[0]?.type === "image"
    ? message.content.find(block => block.type === "text")?.text.trim() ?? ""
    : body;
  if (!message.metadata?.system && isOwnerPrompt(prompt, message.metadata)) return [{ kind: "owner", text: "User: " + body }];
  return [{ kind: "other", text: "Earlier event: " + body }];
}

/** Measure UTF-8 including JSON escapes. An excerpt always marks the missing end. */
function bytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

function excerpt(text: string, limit: number): string {
  const marker = " […]";
  if (text.length <= limit && bytes(text) <= limit) return text;
  let lo = 0, hi = Math.min(text.length, limit);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(text.slice(0, mid) + marker) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, "") + marker;
}

/** A local selection, never a new checkpoint. Keep the stored history and
 * every provider's resume markers so a return only needs the missed turns. */
export function selectHandoff(history: ApiMessage[], budget: number, summary?: string, id = "<id>"): string {
  const intro = header(id);
  if (budget < bytes(intro)) return "";
  const calls = new Map<string, Call>();
  const items = history.flatMap(message => entries(message, calls));
  if (summary) items.unshift({ kind: "checkpoint", text: "Earlier Claude session summary: " + summary });
  const selected = new Map<number, string>();
  let remaining = budget - bytes(intro);
  function take(i: number, cap = remaining, allowExcerpt = false) {
    const item = items[i];
    if (!item || selected.has(i)) return;
    const limit = Math.min(cap, remaining - 4);
    if (limit < 64) return;
    if (item.text.length > limit && !allowExcerpt) return;
    const text = allowExcerpt ? excerpt(item.text, limit) : item.text;
    const cost = bytes(text) + 4;
    if (cost <= remaining) {
      selected.set(i, text);
      remaining -= cost;
    }
  }
  const last = (kind: Entry["kind"]) => items.findLastIndex(item => item?.kind === kind);
  take(last("owner"), budget / 4, true);
  const reply = last("reply");
  take(reply < 0 ? last("work") : reply, budget / 6, true);
  take(items.findIndex(item => item?.kind === "owner"), budget / 8, true);
  take(last("other"), 3000, true);
  take(summary ? 0 : last("checkpoint"), budget * 0.7, true);
  take(last("tool"), 2400, true);
  for (const kinds of [["owner", "reply"], ["other", "work"], ["tool"]]) {
    for (let i = items.length - 1; i >= 0 && remaining > 64; i--) {
      const item = items[i];
      if (item && kinds.includes(item.kind)) take(i);
    }
  }
  return [intro, ...[...selected.entries()].sort(([a], [b]) => a - b).map(([, text]) => text)].join("\n\n");
}

interface HandoffOptions {
  id: string;
  provider: ProviderId;
  window: number;
  overhead: number;
  resumed: boolean;
  signal?: AbortSignal;
}

export async function sessionHandoff(pending: ApiMessage[], options: HandoffOptions): Promise<ApiMessage[]> {
  const { id, provider, window, overhead, resumed, signal } = options;
  let end = pending.length;
  while (end && isPlainUserMessage(pending[end - 1]) && pending[end - 1].metadata?.kind !== "context_checkpoint") end--;
  if (!end) return pending;
  const history = pending.slice(0, end);
  const switched = history.some(message => {
    // A turn can end on a tool result. That may be its only native marker.
    const data = message.providerData;
    const author = data?.anthropic ? "anthropic" : data?.gemini ? "gemini" : data?.codex ? "openai" : assistantProvider(message);
    return author !== null && author !== provider;
  });
  if (!switched || history.some(m => m.providerData?.openai?.compactionItems?.length)) return pending;
  const current = pending.slice(end);
  const reserve = Math.min(Math.max(16_000, Math.ceil(window / 4)), Math.ceil(window / 2));
  const room = window - reserve - overhead - estimateContextTokens(current, provider);
  const budget = Math.max(0, Math.min(MAX_BYTES, room) - FRAMING);
  // Keep already-small transfers native, including historical images and tool pairs.
  if (fitsNatively(history, budget, provider)) return pending;
  const point = !resumed && provider !== "anthropic"
    && history.findLast(m => m.providerData?.anthropic)?.providerData?.anthropic;
  const summary = point && budget > 1000 ? await readClaudeSummary(point, signal) : undefined;
  const text = selectHandoff(history, budget, summary, id);
  // A historical assistant item is injected before the native user turn. All
  // trailing prompts (including their original uploads) stay outside the cap.
  return text ? [{ role: "assistant", content: text }, ...current] : current;
}

function fitsNatively(history: ApiMessage[], budget: number, provider: ProviderId): boolean {
  let cost = 0;
  for (const message of history) {
    if (typeof message.content !== "string" && message.content.some(block =>
      block.type === "tool_result" && (typeof block.content === "string"
        ? block.content.length > MAX_COMMAND_OUTPUT
        : block.content.some(part => part && typeof part === "object" && "text" in part
          && typeof part.text === "string" && part.text.length > MAX_COMMAND_OUTPUT)),
    )) return false;
    // The model consumes pixels, not the base64 transport encoding. Account
    // for those separately using the provider's own image estimate.
    cost += Buffer.byteLength(JSON.stringify(message.content, function(key, value) {
      return key === "data" && this.type === "base64" ? undefined : value;
    })) + 64;
    if (cost > budget) return false;
  }
  return estimateContextTokens(history, provider) * 4 <= budget;
}
