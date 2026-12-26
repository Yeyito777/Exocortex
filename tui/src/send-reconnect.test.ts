import { describe, expect, test } from "bun:test";
import { useVoiceTui, waitFor } from "./testhelpers/voicee2e";

describe("direct sends during reconnect", () => {
  const launch = useVoiceTui();

  test.each([true, false])("a new send waits for the reconnect pong (direct ids %s)", async supported => {
    if (process.platform === "win32") return;
    const { proc, screen, fakeDaemon } = await launch("local");
    const convId = "held-send";
    fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    const pings = () => fakeDaemon.commands.filter(c => c.type === "ping").length;
    const before = pings();
    fakeDaemon.holdPong();
    fakeDaemon.dropConnections();
    await waitFor(() => pings() > before);
    proc.stdin.write("held\rnext");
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
