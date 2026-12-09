/**
 * send_user_message — the agent messages the owner (docs/owner-chat.md).
 *
 * The final response of a turn the owner started answers him; other turns are
 * quiet work. This tool is how any turn reaches him: the message shows in his
 * chat as the agent's, marks the conversation unread and, while he is away
 * from every terminal, runs the configured push command (his phone). The
 * orchestrator does the delivery (ToolExecutionContext.sendUserMessage); a
 * conversation that doesn't talk to him (a subagent, an app) has none.
 */

import type { ImageRef } from "../messages";
import { SEND_USER_MESSAGE_TOOL } from "@exocortex/shared/messages";
import { storeAttachmentFile } from "../video-attachments";
import { MAX_ATTACH_IMAGES, resolveAttachPath } from "./attach";
import { toolTextSource } from "./tool-text";
import type { SentUserMessage, Tool } from "./types";

/** Longer than any chat message; a report belongs in a file. */
export const MAX_USER_MESSAGE_CHARS = 20_000;

const TEXT = toolTextSource(SEND_USER_MESSAGE_TOOL);

function receipt(sent: SentUserMessage): string {
  switch (sent.route) {
    case "terminal": return "Sent. The user is at the terminal.";
    case "phone": return "Sent; the user is away, so it also went to their phone.";
    case "chat": return sent.pushError
      ? `Sent to their chat; the user is away and the push to their phone failed (${sent.pushError}).`
      : "Sent to their chat. The user is away and no phone route is configured; they see it when they return.";
  }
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
        description: "Image or video file paths to show with it.",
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
        output: "Nothing was sent: this conversation doesn't talk to the user directly. As a subagent, your final response is your report to your parent conversation; use exo message to reach it sooner.",
        isError: true,
      };
    }
    const raw = input.attachments;
    if (raw !== undefined && (!Array.isArray(raw) || raw.some(path => typeof path !== "string" || !path.trim()))) {
      return { output: "attachments must be an array of file paths.", isError: true };
    }
    const paths = (raw as string[] | undefined ?? []).map(path => resolveAttachPath(path.trim(), context.cwd));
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
    const sent = await context.sendUserMessage({ text, images, paths, ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}) });
    return { output: receipt(sent), isError: false };
  },
};
