/**
 * Map Exocortex history onto Codex app-server threads.
 *
 * Codex keeps each conversation as a thread it can resume, from its newest
 * point only. Each committed tool round and finished turn records the thread
 * and a fresh mark on its last message; `heads` remembers each thread's
 * newest mark. A turn whose latest recorded mark is still its thread's head
 * (same workspace, same host tools) continues that thread and sends only what
 * came after, with the new instructions first if they changed. After a rewind to a completed turn, fork
 * through that turn to preserve Codex's own compacted context. Otherwise
 * start a new thread: the earlier history goes in as native
 * Responses items (thread/inject_items), the trailing user messages as the
 * turn's input.
 */

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import type { QueuedInput } from "../../types";
import type { ApiMessage } from "../../../messages";
import { flushDiskSync, writeFileSoon } from "../../../disk-queue";
import { log } from "../../../log";
import { isValidImagePayload } from "../../../image-validation";
import { trailingUserMessages } from "../../anthropic/prompt";
import type { ToolDef } from "../../anthropic/host-tools";
import { buildOpenAIInput, userPromptParts, type OpenAIInputItem } from "../request";
import { codexHome } from "./binary";
import type { CodexAssistantProviderData } from "./types";

export type CodexResumePoint = CodexAssistantProviderData["codex"];

export interface CodexPromptPlan {
  resume: CodexResumePoint | null;
  fork?: {
    source: CodexResumePoint;
    through: { turnId: string } | { completedAt: number; text: string };
  };
  /** Messages the thread has not seen. */
  pending: ApiMessage[];
}

/** Codex turn input (UserInput). */
export type CodexUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "image"; url: string }
  | { type: "audio"; url: string };

const HEADS_FILE = "codex-thread-heads.json";
const MAX_HEADS = 2000;

let heads: Map<string, string> | null = null;

function headsPath(): string {
  return join(dataDir(), HEADS_FILE);
}

function loadHeads(): Map<string, string> {
  if (heads) return heads;
  heads = new Map();
  try {
    flushDiskSync(headsPath());
    if (existsSync(headsPath())) {
      const parsed = JSON.parse(readFileSync(headsPath(), "utf8")) as Record<string, string>;
      for (const [thread, mark] of Object.entries(parsed)) if (typeof mark === "string") heads.set(thread, mark);
    }
  } catch (error) {
    log("warn", `codex: could not read ${headsPath()} (${error instanceof Error ? error.message : error}); threads start fresh`);
  }
  return heads;
}

/** Record `mark` as the newest point of `threadId`. */
export function setThreadHead(threadId: string, mark: string): void {
  const map = loadHeads();
  map.delete(threadId);
  map.set(threadId, mark);
  while (map.size > MAX_HEADS) map.delete(map.keys().next().value!);
  saveHeads(map);
}

/** A write may move this thread past the transcript even if the RPC never answers. */
export function invalidateThreadHead(threadId: string, expected: string): boolean {
  const map = loadHeads();
  if (map.get(threadId) !== expected) return false;
  map.delete(threadId);
  saveHeads(map);
  return true;
}

function saveHeads(map: Map<string, string>): void {
  writeFileSoon(headsPath(), () => JSON.stringify(Object.fromEntries(map)), {
    onError: error => log("warn", `codex: could not save thread heads: ${error instanceof Error ? error.message : error}`),
  });
}

export function threadHead(threadId: string): string | undefined {
  return loadHeads().get(threadId);
}

/** For tests. */
export function resetThreadHeadsForTest(): void {
  heads = new Map();
}

/**
 * What a thread is started with and keeps: its instructions and host tools,
 * and, for a ChatGPT login, the account (`scope`). A thread's encrypted
 * reasoning and compaction belong to the login that wrote them, so switching
 * between the API key and a ChatGPT account starts a new thread with the
 * history injected. API-key threads (no scope) keep their fingerprint.
 */
export function codexFingerprint(system: string, tools: readonly ToolDef[], scope?: string | null): string {
  const hash = createHash("sha256").update(system).update("\u0000").update(JSON.stringify(tools.map(t => [t.name, t.description, t.input_schema])));
  if (scope) hash.update("\u0000").update(scope);
  return hash.digest("hex");
}

/** A tool schema without the prose in it: what a call may contain, not how it is explained. */
function schemaShape(value: unknown, inProperties = false): unknown {
  if (Array.isArray(value)) return value.map(item => schemaShape(item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    // Under `properties` a key is a parameter's name, "description" included.
    .filter(([key, item]) => inProperties || key !== "description" || typeof item !== "string")
    .map(([key, item]) => [key, schemaShape(item, !inProperties && key === "properties")]));
}

/**
 * What must match for a thread to go on: instructions, tool names and
 * schemas, account. Rewording a tool's description must not cost every
 * conversation its thread, and with it the context Codex compacted (on Dec 21
 * 2026 a new model id in an example did); the thread keeps the old wording.
 */
export function codexShape(system: string, tools: readonly ToolDef[], scope?: string | null): string {
  return codexFingerprint(system, tools.map(t => ({ ...t, description: "", input_schema: schemaShape(t.input_schema) as ToolDef["input_schema"] })), scope);
}

export function planCodexPrompt(messages: ApiMessage[], cwd: string, fingerprint?: string): CodexPromptPlan {
  for (let i = messages.length - 1; i >= 0; i--) {
    const data = messages[i].providerData?.codex;
    if (!data) continue;
    if (data.cwd !== cwd || (fingerprint !== undefined && data.fingerprint !== fingerprint)) break;
    const pending = messages.slice(i + 1);
    if (threadHead(data.threadId) === data.mark) return { resume: data, pending };
    const { role, metadata, content } = messages[i];
    if (role !== "assistant") break;
    if (data.completedTurnId) {
      return { resume: null, fork: { source: data, through: { turnId: data.completedTurnId } }, pending };
    }
    // Older marks lack a turn id. Only owner-chat finals have ownerReply.
    // Require an exact match against the thread before trusting this point.
    if (metadata?.ownerReply === undefined || metadata.endedAt == null) break;
    const text = typeof content === "string" ? content : content.findLast(block => block.type === "text")?.text;
    if (!text) break;
    const through = { completedAt: Math.floor(metadata.endedAt / 1000), text };
    return { resume: null, fork: { source: data, through }, pending };
  }
  return { resume: null, pending: messages };
}

/** Before attach took .ansi drawings. */
function beforeDrawings(tools: readonly ToolDef[]): ToolDef[] {
  return tools.map(tool => {
    if (tool.name !== "attach" && tool.name !== "send_user_message") return tool;
    const old = structuredClone(tool);
    const properties = old.input_schema.properties as Record<string, { description?: string }> | undefined;
    const paths = properties?.[tool.name === "attach" ? "paths" : "attachments"];
    if (paths?.description) paths.description = paths.description.replace("Image, audio, video or .ansi", "Image, audio or video");
    if (tool.name === "attach") {
      old.description = old.description.replace(" or .ansi drawings to", " to")
        .replace(" An .ansi file is shown as drawn, in character cells, and live: rewriting it changes what the user sees.", "");
    }
    return old;
  });
}

/** Only the descriptions changed when attach gained audio. Reconstruct
 * the old wording for the exact fingerprint check of existing threads. */
function beforeAudioAttachments(tools: readonly ToolDef[]): ToolDef[] {
  return tools.map(tool => {
    if (tool.name !== "attach" && tool.name !== "send_user_message") return tool;
    const old = structuredClone(tool);
    const properties = old.input_schema.properties as Record<string, { description?: string }> | undefined;
    const paths = properties?.[tool.name === "attach" ? "paths" : "attachments"];
    if (paths?.description) paths.description = paths.description.replace("Image, audio or video", "Image or video");
    if (tool.name === "attach") {
      old.description = old.description.replace("image, audio or video", "image or video")
        .replace("; MP3, WAV, M4A, FLAC, Ogg/Opus, AAC, AIFF", "")
        .replace("Audio shows as a playable waveform. ", "");
    }
    return old;
  });
}

/** The exo tool's example model id before Opus 5.6 (Dec 21 2026). */
function beforeOpus56Example(tools: readonly ToolDef[]): ToolDef[] {
  return editExoArgs(tools, args => {
    if (args.model?.description) args.model.description = args.model.description.replace("claude-opus-5-6", "claude-opus-5-5");
  });
}

/** The delegation menu before the persistent effort. */
function beforePersistentEffort(tools: readonly ToolDef[]): ToolDef[] {
  return editExoArgs(tools, args => {
    if (args.effort?.enum?.at(-1) === "persistent") args.effort.enum.pop();
  });
}

type ExoArgs = Record<string, { description?: string; enum?: string[] } | undefined>;

function editExoArgs(tools: readonly ToolDef[], edit: (args: ExoArgs) => void): ToolDef[] {
  return tools.map(tool => {
    if (tool.name !== "exo") return tool;
    const old = structuredClone(tool);
    const args = (old.input_schema as { properties?: { args?: { properties?: ExoArgs } } }).properties?.args?.properties;
    if (args) edit(args);
    return old;
  });
}

/**
 * Marks from before `shape` carry only the exact hash. Walk the tool wording
 * back through its past upgrades, newest first, and look for that hash.
 */
function matchesPastWording(fingerprint: string, system: string, tools: readonly ToolDef[], scope?: string | null): boolean {
  let past = [...tools];
  for (const undo of [beforeDrawings, beforeOpus56Example, beforeAudioAttachments, beforePersistentEffort]) {
    past = undo(past);
    if (fingerprint === codexFingerprint(system, past, scope)) return true;
  }
  return false;
}

/** What a thread cannot take on later: its host tools and its account. */
export function codexToolShape(tools: readonly ToolDef[], scope?: string | null): string {
  return codexShape("", tools, scope);
}

const HINTS_HEADING = "\n\n# Exocortex tools\n\n";

/** The developer instructions of a thread. */
export function codexDeveloperInstructions(system: string, toolHints: string | null | undefined): string {
  return [system, toolHints ? HINTS_HEADING.trimStart() + toolHints : ""].filter(Boolean).join("\n\n");
}

/** Codex writes a thread's tools and instructions first; both are far smaller than this. */
const ROLLOUT_HEAD_BYTES = 1024 * 1024;

/**
 * The Exocortex system prompt a thread was started with, from Codex's record
 * of it. Only for marks without `toolShape` (before Dec 25 2026).
 */
function recordedSystem(threadId: string, home: string): string | null {
  if (!/^[\w-]+$/.test(threadId)) return null;
  try {
    const [path] = new Bun.Glob(`sessions/*/*/*/rollout-*-${threadId}.jsonl`).scanSync({ cwd: home, absolute: true });
    if (!path) return null;
    const head = Buffer.alloc(ROLLOUT_HEAD_BYTES);
    const file = openSync(path, "r");
    let read: number;
    try { read = readSync(file, head, 0, head.length, 0); } finally { closeSync(file); }
    const lines = head.toString("utf8", 0, read).split("\n").slice(0, -1);
    // Codex's own instructions, then Exocortex's.
    const developer = lines.flatMap(line => {
      const { type, payload } = JSON.parse(line) as { type?: string; payload?: { type?: string; role?: string; content?: { text?: string }[] } };
      return type === "response_item" && payload?.type === "message" && payload.role === "developer" ? [payload.content?.[0]?.text ?? ""] : [];
    });
    const text = developer[1];
    if (!text) return null;
    const hints = text.lastIndexOf(HINTS_HEADING);
    return hints < 0 ? text : text.slice(0, hints);
  } catch (error) {
    log("warn", `codex: could not read how thread ${threadId} started: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

export interface CodexThreadPlan extends CodexPromptPlan {
  fingerprint: string;
  shape: string;
  toolShape: string;
  /** The thread goes on, but was last told other instructions: give it the current ones. */
  newInstructions: boolean;
}

/**
 * planCodexPrompt, reusing a thread only if it has these tools and this
 * account. The system prompt changes with every external tool, so other
 * instructions must not cost every conversation its thread and the context
 * Codex compacted in it (on Dec 25 2026 a new tool did).
 */
export function planCodexThread(
  messages: ApiMessage[], cwd: string, system: string, tools: readonly ToolDef[], scope?: string | null, home?: string,
): CodexThreadPlan {
  const current = { fingerprint: codexFingerprint(system, tools, scope), shape: codexShape(system, tools, scope), toolShape: codexToolShape(tools, scope) };
  const plan = planCodexPrompt(messages, cwd);
  const source = plan.resume ?? plan.fork?.source;
  if (!source || source.fingerprint === current.fingerprint || source.shape === current.shape
      || matchesPastWording(source.fingerprint, system, tools, scope)) return { ...plan, ...current, newInstructions: false };
  let sameTools = source.toolShape === current.toolShape;
  if (source.toolShape === undefined) {
    // The recorded instructions reproduce the mark only with the same tools and account.
    const before = recordedSystem(source.threadId, home ?? codexHome());
    sameTools = before !== null && (source.shape === codexShape(before, tools, scope) || source.fingerprint === codexFingerprint(before, tools, scope));
  }
  if (sameTools) return { ...plan, ...current, newInstructions: true };
  return { resume: null, pending: messages, ...current, newInstructions: false };
}

/** Tells a thread that goes on what its instructions are now. Codex itself uses them from its next compaction. */
export function codexInstructionsItem(instructions: string): Record<string, unknown> {
  return { type: "message", role: "developer", content: [{ type: "input_text", text: `The instructions from Exocortex have changed. These replace the earlier ones:\n\n${instructions}` }] };
}

/**
 * History a new thread has not seen, as Responses items. Reasoning items are
 * dropped (encrypted for the request that made them, and only a cache aid);
 * OpenAI-native compaction checkpoints stay, since the thread runs on the
 * same API key that wrote them.
 */
export function codexHistoryItems(history: ApiMessage[], nativeAudio = false): OpenAIInputItem[] {
  if (history.length === 0) return [];
  return buildOpenAIInput(history, nativeAudio).flatMap((item): OpenAIInputItem[] => {
    if (item.type === "reasoning" || item.type === "compaction_trigger" || item.type === "additional_tools") return [];
    if (item.type === "message" && item.role === "assistant") {
      const { id: _id, ...rest } = item;
      return [rest];
    }
    if (item.type === "function_call") {
      const { id: _id, ...rest } = item;
      return [rest];
    }
    return [item];
  });
}

const INTERRUPTED_TURN_PROMPT = "Your previous turn was interrupted before it finished, and anything it still had running was stopped. Continue where you left off.";

function codexTextParts(text: string, metadata: ApiMessage["metadata"] | QueuedInput, nativeAudio: boolean): CodexUserInput[] {
  if (!text) return [];
  return userPromptParts(text, metadata, nativeAudio).map(part => part.type === "audio"
    ? part
    : { type: "text", text: part.text, text_elements: [] });
}

function toInput({ content, metadata }: ApiMessage, nativeAudio: boolean): CodexUserInput[] {
  if (typeof content === "string") return codexTextParts(content, metadata, nativeAudio);
  const out: CodexUserInput[] = [];
  for (const block of content) {
    if (block.type === "text") out.push(...codexTextParts(block.text, metadata, nativeAudio));
    else if (block.type === "image" && block.source?.type === "base64" && isValidImagePayload(block.source.media_type, block.source.data)) {
      out.push({ type: "image", url: `data:${block.source.media_type};base64,${block.source.data}` });
    }
  }
  return out;
}

/** The pending history split into what goes in as history and the turn's own input. */
export function splitCodexPending(pending: ApiMessage[], nativeAudio = false): { history: ApiMessage[]; input: CodexUserInput[] } {
  const tail = trailingUserMessages(pending);
  const history = pending.slice(0, pending.length - tail.length);
  const input = tail.flatMap(message => toInput(message, nativeAudio));
  if (input.length === 0) input.push({ type: "text", text: INTERRUPTED_TURN_PROMPT, text_elements: [] });
  return { history, input };
}

/** A queued message as turn input. */
export function queuedCodexInput(queued: QueuedInput, nativeAudio: boolean): CodexUserInput[] {
  const out = codexTextParts(queued.text, queued, nativeAudio);
  for (const image of queued.images ?? []) out.push({ type: "image", url: `data:${image.mediaType};base64,${image.base64}` });
  return out;
}
