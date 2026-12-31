import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildConversationApiContext } from "./context-compaction";
import { createConversation, createMessageMetadata, createStoredUserMessage, SENT_MESSAGE_KIND, voiceMarker, type ApiMessage } from "./messages";
import { saveVoiceClips } from "./voice-clips";
import { sessionHandoff, selectHandoff } from "./session-handoff";
import { readClaudeSummary } from "./providers/anthropic/session-summary";
import { splitCodexPending } from "./providers/openai/codex/prompt";
import { planClaudePrompt } from "./providers/anthropic/prompt";

const point = { sessionId: crypto.randomUUID(), resumeAt: crypto.randomUUID(), cwd: "/example" };
const claude: ApiMessage = { role: "assistant", content: "final answer", providerData: { anthropic: point } };
const options = { id: "test-chat", provider: "openai", window: 272_000, overhead: 8000, resumed: false } as const;
const current: ApiMessage = { role: "user", content: "next question" };

test("a busy manager's handoff prioritizes human dialogue, uses a byte cap and preserves the exact new turn", async () => {
  const history: ApiMessage[] = [
    { role: "user", content: "original objective" },
    { role: "user", content: "my latest decision" },
    ...Array.from({ length: 2400 }, (_, i): ApiMessage => ({ role: "user", content: `[notification] Subagent completed: exo:${i} ${"猫".repeat(200)}` })),
    claude,
  ];
  const upload: ApiMessage = { role: "user", content: [{ type: "text", text: "long ".repeat(16_000) }, { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } }] };
  const messages = [...history, upload, current];
  const result = await sessionHandoff(messages, options);
  expect(result).toHaveLength(3);
  expect(result[1]).toBe(upload);
  expect(result[2]).toBe(current);
  const text = String(result[0].content);
  expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThanOrEqual(64_000);
  for (const line of ["original objective", "my latest decision", "exo:2399", "final answer"]) expect(text).toContain(line);
  expect(text).toContain("exo history test-chat");
  expect(text).not.toContain("next question");
  expect(text).not.toContain("exo:123 ");
  expect(result[0].providerData).toBeUndefined();
  expect(planClaudePrompt(messages, point.cwd).resume).toBe(point);
  expect(splitCodexPending(result).history).toEqual([result[0]]);
});

test("stored chat replies and owner decisions survive later notification turns in a bounded switch", async () => {
  const chat = createConversation(options.id, options.provider, "gpt-6.3-astra");
  const meta = createMessageMetadata(1, "claude-opus-5-6", { endedAt: 2 });
  const work = { ...meta, ownerReply: false };
  const sent = "I reserved the blue room.";
  chat.messages.push(
    createStoredUserMessage("plan the meeting", meta.model, 1),
    { role: "assistant", content: "Which day?", metadata: { ...meta, ownerReply: true } },
    createStoredUserMessage("keep Thursday", meta.model, 3),
    createStoredUserMessage("book blue", meta.model, 4),
    // The display entry can be saved before the tool round commits.
    { role: "system", content: sent, metadata: { ...meta, kind: SENT_MESSAGE_KIND, sent: { route: "chat", id: "ab123" } } },
    { role: "assistant", content: [{ type: "tool_use", id: "send", name: "send_user_message", input: { message: sent } }], metadata: null },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "send", content: "Sent (id ab123)." }], metadata: null },
    { role: "assistant", content: "Booking complete.", metadata: work },
  );
  for (let i = 0; i < 240; i++) {
    chat.messages.push(
      createStoredUserMessage(`notice ${i}`, meta.model, i + 5, undefined, { automation: { kind: "external_notification" } }),
      { role: "assistant", content: `checked ${i}: ${"猫".repeat(120)}`, metadata: work },
    );
  }
  chat.messages.push(createStoredUserMessage("what did we decide?", chat.model, 300));
  const { messages } = buildConversationApiContext(chat);
  const result = await sessionHandoff(messages, options);
  expect(result).toHaveLength(2);
  expect(result[1]).toBe(messages.at(-1)!);
  const { history, input } = splitCodexPending(result);
  expect(input).toEqual([{ type: "text", text: "what did we decide?", text_elements: [] }]);
  const text = String(history[0].content);
  expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThanOrEqual(64_000);
  expect(text.split(sent)).toHaveLength(2);
  expect(text.split("\n\n").slice(1, 6)).toEqual([
    "User: plan the meeting", "Assistant: Which day?", "User: keep Thursday", "User: book blue", "Assistant: " + sent,
  ]);
  expect(text).toContain("Earlier event: notice 239");
  expect(text).toContain("Assistant: checked 239");
  expect(text).not.toContain("what did we decide?");
});

test("a send is selected separately from tool commentary and failed deliveries", () => {
  const history: ApiMessage[] = [
    { role: "assistant", content: [
      { type: "text", text: "progress ".repeat(1000) },
      { type: "tool_use", name: "send_user_message", id: "ok", input: { message: "actual answer" } },
      { type: "tool_use", name: "send_user_message", id: "bad", input: { message: "undelivered" } },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "ok", content: "Sent (id ab123)." },
      { type: "tool_result", tool_use_id: "bad", content: "Nothing was sent.", is_error: true },
    ] },
  ];
  expect(selectHandoff(history, 1000)).toContain("Assistant: actual answer");
  const full = selectHandoff(history, 64_000);
  expect(full).not.toContain("undelivered");
  expect(full).toContain("Tool: send_user_message (bad) (error)");
});

test("tool-result hints and image-prefixed legacy notifications are not the owner's words", () => {
  const text = selectHandoff([
    { role: "user", content: "real request" },
    { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "cmd", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "cmd", content: "command verdict" },
      { type: "text", text: "context pressure hint" },
    ] },
    { role: "user", content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: "abc" } },
      { type: "text", text: "[notification] job completed" },
    ] },
  ], 4000);
  expect(text.match(/^User: .*/gm)).toEqual(["User: real request"]);
  expect(text).toContain("command verdict");
  expect(text).toContain("[notification] job completed");
});

test("a bounded handoff to Astra quotes earlier recordings as words and keeps the new clip native", async () => {
  const id = crypto.randomUUID();
  const marker = voiceMarker(id);
  const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
  saveVoiceClips(marker, [{ id, base64, transcript: "ship the blue one" }]);
  const { content, metadata } = createStoredUserMessage("please " + marker, "gpt-6.3-astra", 1);
  const past: ApiMessage = { role: "user", content, metadata };
  const latest: ApiMessage = { role: "user", content: marker, metadata };
  const result = await sessionHandoff([past, { ...claude, content: "a".repeat(80_000) }, latest], { ...options, resumed: true });
  expect(result[0].role).toBe("assistant");
  expect(String(result[0].content).slice(0, 400)).toContain("User: please ship the blue one");
  expect(result[0].content).not.toContain(marker);
  expect(Buffer.byteLength(JSON.stringify(result[0].content))).toBeLessThanOrEqual(64_000);
  expect(result[1]).toBe(latest);
  expect(splitCodexPending(result, true).input.filter(part => part.type === "audio")).toHaveLength(1);
  expect(past.content).toBe("please " + marker);
});

test("selection omits foreign reasoning and dynamic tool payloads, and keeps the command verdict", () => {
  const selected = selectHandoff([
    { role: "assistant", content: [
      { type: "thinking", thinking: "private", signature: "x" },
      { type: "tool_use", name: "search", id: "other", input: { query: "unneeded" } },
      { type: "tool_use", name: "Bash", id: "cmd", input: {} },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "other", content: "discard this result" },
      { type: "tool_result", tool_use_id: "cmd", content: "old stdout" + "x".repeat(5000) + "tests passed" },
    ] },
    { role: "assistant", content: [{ type: "tool_use", name: "send_user_message", id: "sent", input: { message: "visible reply" } }] },
  ], 64000, "known earlier decision");
  for (const kept of ["known earlier decision", "search", "tests passed", "visible reply"]) expect(selected).toContain(kept);
  for (const absent of ["private", "unneeded", "discard this result", "old stdout"]) expect(selected).not.toContain(absent);
});

test("small transfers and same-provider sessions preserve native messages", async () => {
  const small = [claude, current];
  expect(await sessionHandoff(small, options)).toBe(small);
  const large = [{ ...claude, content: "a".repeat(150_000) }, current];
  expect(await sessionHandoff(large, { ...options, provider: "anthropic" })).toBe(large);
  const resume = { ...options, provider: "gemini", window: 20_000, overhead: 4000, resumed: true } as const;
  const reduced = await sessionHandoff(large, resume);
  expect(Buffer.byteLength(String(reduced[0].content))).toBeLessThan(6000);
  expect(reduced.at(-1)).toBe(current);
  expect(await sessionHandoff(large, { ...resume, overhead: 12_000 })).toEqual([current]);
});

test("use only the Claude summary on the recorded branch, never a later summary or a sibling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "exo-handoff-"));
  try {
    const path = join(dir, point.sessionId + ".jsonl");
    const boundary = { type: "system", subtype: "compact_boundary", uuid: crypto.randomUUID() };
    const summary = (content: string) => ({ type: "user", uuid: crypto.randomUUID(), parentUuid: boundary.uuid, isCompactSummary: true, message: { content } });
    const valid = summary("the decision");
    const turn = { type: "assistant", uuid: point.resumeAt, parentUuid: valid.uuid };
    const rows = [boundary, valid, summary("other fork"), turn, summary("later")];
    await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n"));
    expect(await readClaudeSummary(point, undefined, dir)).toBe("the decision");
    expect(await readClaudeSummary({ ...point, resumeAt: boundary.uuid }, undefined, dir)).toBeUndefined();
    expect(await readClaudeSummary({ ...point, resumeAt: crypto.randomUUID() }, undefined, dir)).toBeUndefined();
    await writeFile(path, JSON.stringify({ ...turn, parentUuid: turn.uuid }));
    expect(await readClaudeSummary(point, undefined, dir)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true });
  }
});
