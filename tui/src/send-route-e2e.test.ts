import { expect, test } from "bun:test";
import { useVoiceTui, waitFor } from "./testhelpers/voicee2e";
import type { ConversationSummary } from "./messages";

const launch = useVoiceTui();
const convId = "same-id";
const summary: ConversationSummary = {
  id: convId, title: "Chat", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
  createdAt: 1, updatedAt: 1, marked: false, pinned: false, streaming: false, unread: false,
  messageCount: 0, sortOrder: 0, ownerChat: true,
};
const created = { type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false } as const;

test("a refused SSH send cannot leak through an identical local chat id", async () => {
  if (process.platform === "win32") return;
  const { fakeDaemon: remote, localDaemon: local, screen, proc } = await launch("ssh");
  const rows = () => screen.plainRows().join("\n");
  remote.broadcast(created);
  remote.broadcast({ type: "conversation_updated", summary });
  await waitFor(() => remote.commands.some(c => c.type === "subscribe" && c.convId === convId));
  proc.stdin.write("private\r");
  const command = await waitFor(() => remote.commands.find(c => c.type === "send_message"));
  remote.broadcast({ type: "error", convId, reqId: command.reqId, message: "refused" });
  await waitFor(() => rows().includes("not delivered"));
  proc.stdin.write("\x7f".repeat(7) + "/ssh cancel\r");
  await waitFor(() => rows().includes("Connected daemon: local"));
  local.broadcast(created);
  local.broadcast({ type: "conversation_updated", summary });
  local.broadcast({ type: "conversation_loaded", convId, provider: "openai", model: "gpt-5.5", effort: "high",
    fastMode: false, entries: [{ type: "user", text: "local chat" }], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => rows().includes("local chat"));
  expect(rows()).not.toContain("private");
}, 15_000);

test("a sign-in wait survives /ssh cancel and goes only on its original route", async () => {
  if (process.platform === "win32") return;
  const { fakeDaemon: remote, localDaemon: local, screen, proc } = await launch("ssh");
  const rows = () => screen.plainRows().join("\n");
  remote.broadcast({ ...created, provider: "anthropic", model: "claude-opus-5-6" });
  await waitFor(() => remote.commands.some(c => c.type === "subscribe" && c.convId === convId));
  proc.stdin.write("original draft\r");
  await waitFor(() => rows().includes("Sign in to send"));
  proc.stdin.write("/ssh cancel\r");
  await waitFor(() => rows().includes("Connected daemon: local"));
  local.broadcast(created);
  await waitFor(() => local.commands.some(c => c.type === "subscribe" && c.convId === convId));
  expect(rows()).not.toContain("original draft");
  expect(local.commands.some(c => c.type === "send_message")).toBe(false);
  proc.stdin.write("/ssh fixture\r");
  await waitFor(() => remote.commands.some(c => c.type === "load_conversation" && c.convId === convId));
  remote.broadcast(created);
  remote.broadcast({ type: "system_message", convId, text: "same chat" });
  await waitFor(() => rows().includes("same chat"));
  await waitFor(() => remote.commands.some(c => c.type === "send_message"));
  expect(remote.commands.filter(c => c.type === "send_message").map(c => c.text)).toEqual(["original draft"]);
}, 15_000);

test("an unsent SSH draft appears in Ctrl-W only on a blank draft on its own route", async () => {
  if (process.platform === "win32") return;
  const { fakeDaemon: remote, screen, proc } = await launch("ssh");
  const rows = () => screen.plainRows().join("\n");
  proc.stdin.write("for the remote only\r");
  const command = await waitFor(() => remote.commands.find(c => c.type === "new_conversation"));
  remote.broadcast({ type: "error", convId: command.convId, reqId: command.reqId, message: "remote refused" });
  await waitFor(() => rows().includes("remote refused"));
  proc.stdin.write("/ssh cancel\r");
  await waitFor(() => rows().includes("Connected daemon: local"));
  proc.stdin.write("\x17/ssh fixture");
  await waitFor(() => rows().includes("/ssh fixture") || rows().includes("Edit message:"));
  expect(rows()).not.toContain("for the remote only");
  expect(rows()).not.toContain("Edit message:");
  proc.stdin.write("\r");
  await waitFor(() => rows().includes("Connected daemon: SSH alias fixture"));
  proc.stdin.write("\x10\x17");
  await waitFor(() => rows().includes("Edit message:"));
  expect(rows()).toContain("for the remote only");
  expect(remote.commands.filter(c => c.type === "new_conversation")).toHaveLength(1);
}, 15_000);
