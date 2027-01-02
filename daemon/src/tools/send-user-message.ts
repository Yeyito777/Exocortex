/**
 * send_user_message — the agent messages the owner (docs/owner-chat.md).
 *
 * In a conversation with a chat this and react_to_message are how the agent
 * talks to him: the message shows in his chat as the agent's (quoting the
 * message it answers, with reply_to), marks the conversation unread and runs
 * the configured push command while he is away from every terminal (his
 * phone).
 * The orchestrator does the delivery (ToolExecutionContext.sendUserMessage); a
 * conversation that doesn't talk to him (an app) has none. A subagent can
 * follow up once the owner has written directly in its chat.
 */

import type { ImageRef } from "../messages";
import { SEND_USER_MESSAGE_TOOL } from "@exocortex/shared/messages";
import { storedImagePath } from "../attachments";
import { storeAttachmentFile } from "../video-attachments";
import { MAX_ATTACH_IMAGES, resolveAttachPath } from "./attach";
import { toolTextSource } from "./tool-text";
import type { SentUserMessage, Tool } from "./types";

/** Longer than any chat message; a report belongs in a file. */
export const MAX_USER_MESSAGE_CHARS = 20_000;

const TEXT = toolTextSource(SEND_USER_MESSAGE_TOOL);

function receipt(sent: SentUserMessage): string {
  const sentId = `Sent (id ${sent.id})`;
  switch (sent.route) {
    case "terminal": return `${sentId}. The user is at the terminal.`;
    case "phone": return `${sentId}; the user is away, so it also went to their phone.`;
    case "chat": return sent.pushError
      ? `${sentId} to their chat; the user is away and the push to their phone failed (${sent.pushError}).`
      : `${sentId} to their chat. The user is away and no phone route is configured; they see it when they return.`;
  }
}

/** reply_to / message_id named nothing here. */
export function unknownTargetText(id: string): string {
  return `Nothing was sent: no message with id ${id} here. Ids are the [msg:ID] after their messages and the ids your sends returned.`;
}

/** An id as the model may write it: `k3f9a`, `[msg:k3f9a]` or `msg:k3f9a`. */
export function chatIdArgument(value: string): string {
  return value.trim().replace(/^\[?msg:/, "").replace(/\]$/, "").trim();
}

export const sendUserMessage: Tool = {
  name: SEND_USER_MESSAGE_TOOL,
  get description() { return TEXT.description(); },
  get systemHint() { return TEXT.hint(); },
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string", description: "Markdown, as a short chat message: the point first." },
      attachments: {
        type: "array",
        items: { type: "string" },
        maxItems: MAX_ATTACH_IMAGES,
        description: "Image, audio, video or .ansi file paths to show with it.",
      },
      reply_to: {
        type: "string",
        description: "Id of the earlier message this answers: one of theirs (the [msg:ID] after it) or one you sent. Use it when you answer something other than their latest message.",
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
  display: { label: "Message", color: "#82aaff" },
  summarize(input) {
    const text = typeof input.message === "string" ? input.message.replace(/\s+/g, " ").trim() : "";
    return { label: "Message", detail: text.length > 80 ? `${text.slice(0, 79)}…` : text };
  },
  async execute(input, context, signal) {
    const text = typeof input.message === "string" ? input.message.trim() : "";
    if (!text) return { output: "message must be a non-empty string.", isError: true };
    if (text.length > MAX_USER_MESSAGE_CHARS) {
      return { output: `message is ${text.length} characters; keep it under ${MAX_USER_MESSAGE_CHARS} (put long material in a file and attach or name it).`, isError: true };
    }
    if (!context?.sendUserMessage) {
      return {
        output: "Nothing was sent: this conversation doesn't talk to the user directly.",
        isError: true,
      };
    }
    const replyTo = input.reply_to;
    if (replyTo !== undefined && (typeof replyTo !== "string" || !replyTo.trim())) {
      return { output: "reply_to must be a message id.", isError: true };
    }
    const raw = input.attachments;
    if (raw !== undefined && (!Array.isArray(raw) || raw.some(path => typeof path !== "string" || !path.trim()))) {
      return { output: "attachments must be an array of file paths.", isError: true };
    }
    let paths = (raw as string[] | undefined ?? []).map(path => resolveAttachPath(path.trim(), context.cwd));
    if (paths.length > MAX_ATTACH_IMAGES) return { output: `At most ${MAX_ATTACH_IMAGES} attachments per message.`, isError: true };
    const images: ImageRef[] = [];
    const failures: string[] = [];
    for (const path of paths) {
      if (signal?.aborted) return { output: "Interrupted; nothing was sent.", isError: true };
      try {
        images.push(await storeAttachmentFile(path));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        failures.push(`${path}: ${code === "ENOENT" ? "file not found" : error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length > 0) return { output: `Nothing was sent.\n${failures.map(line => `- ${line}`).join("\n")}`, isError: true };
    if (signal?.aborted) return { output: "Interrupted; nothing was sent.", isError: true };
    // A phone gets the picture of a drawing.
    paths = paths.map((path, i) => images[i].drawing ? storedImagePath(images[i]) : path);
    const sent = await context.sendUserMessage({
      text,
      images,
      paths,
      ...(typeof replyTo === "string" ? { replyTo: chatIdArgument(replyTo) } : {}),
    });
    if ("refused" in sent) return { output: sent.refused, isError: true };
    if ("unknownTarget" in sent) return { output: unknownTargetText(sent.unknownTarget), isError: true };
    return { output: receipt(sent), isError: false };
  },
};
