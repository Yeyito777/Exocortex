import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PromptDraftStore } from "./promptdrafts";
import { RouteDraftStore } from "./routedrafts";
import { toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

describe("direct sends during reconnect", () => {
  const launch = useVoiceTui();

  test("closing while the reconnect pong is pending keeps each offline prompt for manual recall", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, fakeDaemon, runtime } = await launch("local");
    const convId = "held-send";
    fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    const pings = () => fakeDaemon.commands.filter(c => c.type === "ping").length;
    const before = pings();
    fakeDaemon.holdPong();
    fakeDaemon.dropConnections();
    await waitFor(() => pings() > before);
    proc.stdin.write("first offline\rsecond offline\rmid-edit");
    await waitFor(() => screen.plainRows().some(row => row.includes("mid-edit")));
    proc.kill("SIGTERM");
    await proc.exited;
    expect(fakeDaemon.commands.filter(c => c.type === "send_message")).toHaveLength(0);
    expect(new PromptDraftStore(join(runtime, "prompt-drafts")).claim()?.text).toBe("mid-edit");
    const saved = new RouteDraftStore(join(runtime, "prompt-drafts", "unconfirmed"));
    expect([...saved.forRoute("local")].map(([message, id]) => [message.text, id]))
      .toEqual([["first offline", convId], ["second offline", convId]]);
  }, 15_000);

  test.each(["first", "queued", "direct", "aside"])("an unconfirmed %s prompt survives a local restart without resending", async kind => {
    if (process.platform === "win32") return;
    const { proc, fakeDaemon, relaunch } = await launch("local");
    const convId = "held-send";
    if (kind !== "first") {
      fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
      await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    }
    const sent = () => fakeDaemon.commands.filter(c =>
      c.type === "send_message" || c.type === "new_conversation" || c.type === "queue_message" || c.type === "btw_query");
    if (kind === "queued") {
      proc.stdin.write("already accepted\r");
      const direct = await waitFor(() => fakeDaemon.commands.find(c => c.type === "send_message"));
      fakeDaemon.broadcast({ type: "ack", convId, reqId: direct.reqId });
    }
    const count = sent().length + 1;
    const prompt = kind === "aside" ? "/btw keep this" : "keep this";
    proc.stdin.write(prompt + (kind === "queued" ? " /queue 5m" : "") + "\r");
    await waitFor(() => sent().length === count);
    expect(sent().at(-1)?.type).toBe(kind === "first" ? "new_conversation" : kind === "queued" ? "queue_message"
      : kind === "aside" ? "btw_query" : "send_message");
    proc.kill("SIGTERM");
    await proc.exited;
    const next = await relaunch();
    const rows = () => next.screen.plainRows().join("\n");
    await waitFor(() => rows().includes("Delivery unconfirmed"));
    expect(rows().split(prompt)).toHaveLength(2);
    expect(rows()).not.toContain("already accepted");
    expect(sent()).toHaveLength(count);
  }, 15_000);

  test.each(["modern", "legacy", "sign-in"])("a new send waits for the reconnect pong (%s)", async kind => {
    const supported = kind !== "legacy";
    if (process.platform === "win32") return;
    const { proc, screen, fakeDaemon } = await launch("local");
    const convId = "held-send";
    fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    if (kind === "sign-in") {
      const tools = toolsAvailableEvent();
      fakeDaemon.broadcast({ ...tools, authByProvider: { ...tools.authByProvider, openai: false } });
      fakeDaemon.broadcast({ type: "auth_status", message: "offline provider" });
      await waitFor(() => screen.plainRows().some(row => row.includes("offline provider")));
      proc.stdin.write("held\r");
      await waitFor(() => screen.plainRows().some(row => row.includes("Sign in to send")));
    }
    const pings = () => fakeDaemon.commands.filter(c => c.type === "ping").length;
    const before = pings();
    fakeDaemon.holdPong();
    fakeDaemon.dropConnections();
    await waitFor(() => pings() > before);
    if (kind === "sign-in") await waitFor(() => screen.plainRows().some(row => row.includes("Reloaded voice history")));
    proc.stdin.write(kind === "sign-in" ? "next" : "held\rnext");
    await waitFor(() => screen.plainRows().some(row => row.includes("next")));
    const sends = () => fakeDaemon.commands.filter(c => c.type === "send_message");
    expect(sends()).toHaveLength(0);
    fakeDaemon.broadcast({ type: "pong", ...(supported ? { directSendIds: true } : {}) });
    const command = await waitFor(() => sends()[0]);
    expect(command.text).toBe("held");
    expect(!!command.directSendId).toBe(supported);
    fakeDaemon.dropConnections();
    await waitFor(() => sends().length === 2);
    expect(sends()[1]).toEqual(command);
  }, 15_000);
});
