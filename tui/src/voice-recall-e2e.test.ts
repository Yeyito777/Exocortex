import { describe, expect, test } from "bun:test";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

describe("voice recall real TUI flow", () => {
  const launchVoiceTui = useVoiceTui();

  test("local reconnect delivers a submitted clip once after replaying its upload", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon } = await launchVoiceTui("local");
    fakeDaemon.broadcast({
      type: "conversation_created", convId: "local-voice", provider: "openai", model: "gpt-5.5",
      effort: "high", fastMode: false,
    });
    await waitFor(() => fakeDaemon.commands.some(command => command.type === "subscribe" && command.convId === "local-voice"));
    await holdSpace();
    proc.stdin.write("\r");
    const upload = await waitFor(() => fakeDaemon.commands.find(isTranscribeAudioCommand));
    fakeDaemon.dropConnections();
    await waitFor(() => fakeDaemon.commands.filter(isTranscribeAudioCommand).length === 2);
    expect(fakeDaemon.commands.filter(isTranscribeAudioCommand)[1]).toEqual(upload);
    fakeDaemon.broadcast({ type: "transcription_result", reqId: upload.reqId, text: "replayed voice" });
    await waitFor(() => fakeDaemon.commands.some(isUserMessageDispatchCommand));
    expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([
      expect.objectContaining({ type: "send_message", convId: "local-voice", text: "replayed voice" }),
    ]);
    await waitFor(() => !screen.plainRows().some(row => row.includes("Transcribing…")));
  }, 20_000);

  for (const route of ["local", "ssh"] as const) {
    test(`${route}: Enter-recalling a submitted transcription ignores the Enter release and keeps completion in the prompt`, async () => {
      if (process.platform === "win32") return; // fake recorder is a POSIX shell fixture
      const { proc, screen, holdSpace, stdoutText, stderrText, fakeDaemon, localDaemon } = await launchVoiceTui(route);
      // Start hold-to-talk from normal mode, release to begin transcribing in the
      // prompt, then press Enter to submit that still-running transcription into
      // chat history. This matches the real workflow that regressed more closely
      // than pressing Enter while the recorder is still active.
      await holdSpace();
      proc.stdin.write("\x1b[32;1:3u");
      const transcriptionCommand = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
      proc.stdin.write("\r");
      await waitFor(() => screen.plainRows().slice(0, 17).some(row => row.includes("Transcribing…")));

      // Reproduce the user's recall path: open Ctrl-W, then press Enter. Real
      // kitty-keyboard terminals send both a press and a release event; the release
      // must not submit the recalled still-transcribing prompt job back to history.
      proc.stdin.write("\x17");
      await waitFor(() => screen.plainRows().some(row => row.includes("Edit message:")));
      proc.stdin.write("\x1b[13;1:1u");
      const prompt = () => screen.plainRows().slice(17).join("");
      await waitFor(() => prompt().includes("Transcribing…"));
      // A character on the same input pipe proves the release was processed
      // before we supply the transcript on a separate socket.
      proc.stdin.write("\x1b[13;1:3u~");
      await waitFor(() => prompt().includes("~"));
      expect(prompt()).toContain("Transcribing…");
      proc.stdin.write("\x7f");
      await waitFor(() => !prompt().includes("~"));

      const sendsBeforeCompletion = fakeDaemon.commands.filter(isUserMessageDispatchCommand);
      expect(sendsBeforeCompletion).toEqual([]);

      localDaemon.broadcast({ type: "transcription_result", reqId: transcriptionCommand.reqId, text: "recalled transcript" });
      await waitFor(() => screen.plainRows().some(row => row.includes("recalled transcript")));

      const sendsAfterCompletion = fakeDaemon.commands.filter(isUserMessageDispatchCommand);
      const rows = screen.plainRows();
      const transcriptRows = rows
        .map((row, index) => ({ row: row.trimEnd(), index }))
        .filter(({ row }) => row.includes("recalled transcript"));
      expect(sendsAfterCompletion).toEqual([]);
      expect(stdoutText()).toContain("recalled transcript");
      expect(transcriptRows).toHaveLength(1);
      expect(transcriptRows[0].index).toBeGreaterThanOrEqual(17);
      expect(stderrText()).not.toContain("Fatal:");
      if (route === "ssh") expect(fakeDaemon.commands.filter(isTranscribeAudioCommand)).toEqual([]);
    }, 20_000);
  }
});
