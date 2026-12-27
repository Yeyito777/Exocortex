import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

describe("voice recall real TUI flow", () => {
  const launchVoiceTui = useVoiceTui({ bundle: true });

  test("SSH: recording submission immediately queues a placeholder and sends only final locally transcribed text remotely", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon, localDaemon, stderrText } = await launchVoiceTui("ssh");
    fakeDaemon.broadcast({
      type: "conversation_created", convId: "remote-voice", provider: "openai", model: "gpt-5.5",
      effort: "high", fastMode: false,
    });
    fakeDaemon.broadcast({
      type: "streaming_started", convId: "remote-voice", provider: "openai", model: "gpt-5.5",
      startedAt: Date.now(),
    });
    await waitFor(() => screen.plainRows().some(row => row.includes("Working")));
    await holdSpace();
    // Enter during recording retains the automatic message-end queue behavior.
    proc.stdin.write("\r");
    const transcriptionCommand = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    await waitFor(() => screen.plainRows().some(row => row.includes("Transcribing…")));
    expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);

    localDaemon.broadcast({ type: "transcription_result", reqId: transcriptionCommand.reqId, text: "queued local voice" });
    const queued = await waitFor(() => fakeDaemon.commands.find(command => command.type === "queue_message"));
    expect(queued).toMatchObject({
      type: "queue_message", convId: "remote-voice", text: "queued local voice", timing: "message-end",
      queueId: expect.any(String),
    });
    expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    expect(fakeDaemon.commands.filter(isTranscribeAudioCommand)).toEqual([]);
    expect(stderrText()).not.toContain("Fatal:");
  }, 20_000);

  test("SSH: a submitted local transcription survives a remote disconnect and reconnect", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon, localDaemon, stderrText } = await launchVoiceTui("ssh");
    fakeDaemon.broadcast({
      type: "conversation_created", convId: "remote-voice", provider: "openai", model: "gpt-5.5",
      effort: "high", fastMode: false,
    });
    await waitFor(() => fakeDaemon.commands.some(command => command.type === "subscribe" && command.convId === "remote-voice"));
    await holdSpace();
    proc.stdin.write("\r");
    const transcriptionCommand = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    await waitFor(() => screen.plainRows().some(row => row.includes("Transcribing…")));
    const connectionsBefore = fakeDaemon.commands.filter(command => command.type === "client_capabilities").length;
    fakeDaemon.dropConnections();
    await waitFor(() => fakeDaemon.commands.filter(command => command.type === "client_capabilities").length > connectionsBefore);
    await waitFor(() => fakeDaemon.commands.some(command => command.type === "load_conversation" && command.convId === "remote-voice"));
    // Wait for a row that only arrives with the canonical history, so
    // the old screen cannot satisfy the pending-transcription check.
    await waitFor(() => screen.plainRows().some(row => row.includes("Reloaded voice history")));
    expect(screen.plainRows().some(row => row.includes("Transcribing…"))).toBe(true);

    localDaemon.broadcast({ type: "transcription_result", reqId: transcriptionCommand.reqId, text: "voice after reconnect" });
    const sent = await waitFor(() => fakeDaemon.commands.find(command => command.type === "send_message"));
    expect(sent).toMatchObject({
      type: "send_message", convId: "remote-voice", text: "voice after reconnect",
    });
    expect(fakeDaemon.commands.filter(isTranscribeAudioCommand)).toEqual([]);
    expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    expect(stderrText()).not.toContain("Fatal:");
  }, 20_000);

  test("an SSH voice send waits for the replacement daemon to advertise its receipt support", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon, localDaemon } = await launchVoiceTui("ssh");
    const { broadcast, commands } = fakeDaemon;
    const convId = "held-dictation";
    broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
    await holdSpace();
    proc.stdin.write("\r");
    const upload = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    const before = commands.length;
    fakeDaemon.holdPong();
    fakeDaemon.dropConnections();
    const rows = () => screen.plainRows().join("\n");
    const ping = await waitFor(() => commands.slice(before).find(c => c.type === "ping"));
    localDaemon.broadcast({ type: "transcription_result", reqId: upload.reqId, text: "waiting for network" });
    const sends = () => commands.filter(isUserMessageDispatchCommand);
    await waitFor(() => sends().length || rows().includes("waiting for network"));
    expect(sends()).toEqual([]);
    expect(rows()).not.toContain("Working");
    broadcast({ type: "pong", reqId: ping.reqId, directSendIds: true });
    await waitFor(() => sends().length);
    expect(sends()).toEqual([expect.objectContaining({
      type: "send_message", convId, text: "waiting for network", directSendId: expect.any(String),
    })]);
  }, 15_000);

  for (const kind of ["sent", "queued", "first", "aside"] as const) {
    test(`switching daemons keeps an unconfirmed ${kind} prompt only on the original route`, async () => {
      if (process.platform === "win32") return;
      const { proc, screen, fakeDaemon, localDaemon } = await launchVoiceTui("ssh");
      const rows = () => screen.plainRows().join("\n");
      const paste = (text: string) => proc.stdin.write("\x1b[200~" + text + "\x1b[201~\r");
      const convId = "original";
      if (kind !== "first") {
        fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5",
          effort: "high", fastMode: false });
        await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
      }
      const text = "only on original";
      paste(kind === "queued" ? text + " /queue 5m" : kind === "aside" ? "/btw " + text : text);
      const dispatched = () => fakeDaemon.commands.filter(c => isUserMessageDispatchCommand(c) || c.type === "btw_query");
      const request = await waitFor(() => dispatched()[0]);
      expect(request.type).toBe(kind === "sent" ? "send_message" : kind === "first" ? "new_conversation"
        : kind === "aside" ? "btw_query" : "queue_message");
      const localBefore = localDaemon.commands.length;
      paste("/ssh cancel");
      await waitFor(() => localDaemon.commands.slice(localBefore).some(c => c.type === "ping"));
      await waitFor(() => rows().includes("Connected daemon: local"));
      const notice = "1 message to fixture wasn't confirmed. Kept.";
      expect(rows()).toContain(notice);
      expect(rows()).not.toContain(text);
      const before = fakeDaemon.commands.length;
      paste("/ssh fixture");
      await waitFor(() => fakeDaemon.commands.slice(before).some(c => c.type === "ping"));
      if (kind !== "first") await waitFor(() => fakeDaemon.commands.slice(before).some(c => c.type === "load_conversation" && c.convId === convId));
      await waitFor(() => rows().includes("Delivery unconfirmed"));
      expect(rows()).toContain(notice);
      expect(rows()).toContain(text);
      proc.stdin.write("\x17\x1b[200~probe\x1b[201~");
      await waitFor(() => rows().includes("Edit message:") || rows().includes("probe"));
      expect(rows()).toContain(text);
      proc.stdin.write("\r");
      await waitFor(() => !rows().includes("Edit message:"));
      expect(rows()).toContain(kind === "aside" ? "/btw " + text : text);
      expect(rows()).not.toContain("Delivery unconfirmed");
      expect(dispatched()).toEqual([request]);
      expect(localDaemon.commands.filter(c => isUserMessageDispatchCommand(c) || c.type === "btw_query")).toEqual([]);
    }, 20_000);
  }

  test("a second Ctrl-W keeps the first unconfirmed edit in its original chat", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, fakeDaemon, localDaemon, runtime } = await launchVoiceTui("ssh");
    const rows = () => screen.plainRows().join("\n");
    const prompt = () => screen.plainRows().slice(17).join("");
    const convId = "original";
    fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5",
      effort: "high", fastMode: false });
    await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    const sends = () => fakeDaemon.commands.filter(isUserMessageDispatchCommand);
    for (const text of ["one", "two"]) {
      const before = sends().length;
      proc.stdin.write("proposal " + text + " /queue 5m\r");
      await waitFor(() => sends().length > before);
    }
    proc.stdin.write("/ssh cancel\r");
    await waitFor(() => rows().includes("Connected daemon: local"));
    proc.stdin.write("/ssh fixture\r");
    await waitFor(() => rows().includes("Delivery unconfirmed") && rows().includes("proposal two"));
    const recall = async (text: string) => {
      proc.stdin.write("\x17");
      await waitFor(() => rows().includes("Edit message:"));
      proc.stdin.write("\r");
      await waitFor(() => !rows().includes("Edit message:") && prompt().includes(text));
    };
    await recall("proposal two");
    proc.stdin.write(" edited");
    await waitFor(() => prompt().includes("proposal two edited"));
    await recall("proposal one");
    expect(rows()).toContain("proposal two edited");

    // A refused pullback restores the prompt it displaced, with its
    // original binding. It should not also leave a second copy in Queue.
    fakeDaemon.broadcast({ type: "queue_updated", messages: [{ id: "real", convId,
      text: "another entry", createdAt: 14, timing: "message-end", source: "daemon" }] });
    await waitFor(() => rows().includes("another entry"));
    await recall("another entry");
    const remove = await waitFor(() => fakeDaemon.commands.find(c => c.type === "unqueue_message"));
    fakeDaemon.broadcast({ type: "error", reqId: remove.reqId, convId, message: "change refused" });
    await waitFor(() => prompt().includes("proposal one"));
    proc.kill("SIGTERM");
    await proc.exited;
    const file = join(runtime, "prompt-drafts", "unconfirmed", proc.pid + ".json");
    expect(JSON.parse(readFileSync(file, "utf8")).drafts).toEqual([
      { route: "ssh:fixture", convId, text: "proposal one" },
      { route: "ssh:fixture", convId, text: "proposal two edited" },
    ]);
    expect(sends()).toHaveLength(2);
    expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
  }, 20_000);

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    test(`a switched first prompt survives ${signal} and a fresh TUI without resubmission`, async () => {
      if (process.platform === "win32") return;
      const { proc, screen, fakeDaemon, localDaemon, runtime, relaunch } = await launchVoiceTui("ssh");
      const text = "my unconfirmed first prompt";
      const commands = () => fakeDaemon.commands.filter(isUserMessageDispatchCommand);
      proc.stdin.write(text + "\r");
      await waitFor(() => commands()[0]);
      proc.stdin.write("/ssh cancel\r");
      await waitFor(() => screen.plainRows().some(row => row.includes("Connected daemon: local")));
      expect(screen.plainRows().join("\n")).not.toContain(text);
      const path = (pid: number) => join(runtime, "prompt-drafts", "unconfirmed", pid + ".json");
      if (signal === "SIGKILL") await waitFor(() => existsSync(path(proc.pid)));
      proc.kill(signal);
      await proc.exited;

      // A local window that starts first must leave the SSH copy available.
      if (signal === "SIGTERM") {
        const local = await relaunch("local");
        expect(local.screen.plainRows().join("\n")).not.toContain(text);
        expect(existsSync(path(proc.pid))).toBe(true);
      }
      const next = await relaunch();
      const rows = () => next.screen.plainRows().join("\n");
      await waitFor(() => rows().includes("Delivery unconfirmed"));
      expect(rows()).toContain(text);
      expect(rows()).toContain("1 message to fixture wasn't confirmed. Kept.");
      expect(existsSync(path(next.proc.pid))).toBe(true);
      next.proc.stdin.write("\x17");
      await waitFor(() => rows().includes("Edit message:"));
      next.proc.stdin.write("\r");
      await waitFor(() => !rows().includes("Delivery unconfirmed") && rows().includes(text));
      expect(existsSync(path(next.proc.pid))).toBe(true);
      expect(rows()).toContain(text);
      if (signal === "SIGKILL") {
        // A crash while editing must still leave the recalled text with this daemon.
        next.proc.kill("SIGKILL");
        await next.proc.exited;
        const afterRecall = await relaunch();
        expect(afterRecall.screen.plainRows().join("\n")).toContain(text);
      }
      expect(commands()).toHaveLength(1);
      expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    }, 20_000);
  }

  test("a recalled unconfirmed SSH message never opens in the local prompt after restart", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, fakeDaemon, localDaemon, relaunch } = await launchVoiceTui("ssh");
    const text = "remote report for review";
    const rows = () => screen.plainRows().join("\n");
    proc.stdin.write(text + "\r");
    await waitFor(() => fakeDaemon.commands.some(isUserMessageDispatchCommand));
    proc.stdin.write("/ssh cancel\r");
    await waitFor(() => rows().includes("Connected daemon: local"));
    proc.stdin.write("/ssh fixture\r");
    await waitFor(() => rows().includes("Delivery unconfirmed"));
    proc.stdin.write("\x17");
    await waitFor(() => rows().includes("Edit message:"));
    proc.stdin.write("\r");
    await waitFor(() => !rows().includes("Delivery unconfirmed") && rows().includes(text));
    proc.kill("SIGTERM");
    await proc.exited;
    const local = await relaunch("local");
    const localRows = () => local.screen.plainRows().join("\n");
    expect(localRows()).not.toContain(text);
    local.proc.stdin.write("/ssh fixture\r");
    await waitFor(() => localRows().includes(text));
    expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toHaveLength(1);
    expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);

    // A new draft started in the same input batch as an explicit resend
    // is an ordinary unsent prompt, independent of that old message.
    local.proc.stdin.write("\x17");
    await waitFor(() => localRows().includes("Edit message:"));
    local.proc.stdin.write("\r");
    await waitFor(() => localRows().includes(text) && !localRows().includes("Delivery unconfirmed"));
    const next = "independent draft";
    local.proc.stdin.write("\r\x1b[200~" + next + "\x1b[201~");
    await waitFor(() => localRows().includes(next) && fakeDaemon.commands.filter(isUserMessageDispatchCommand).length === 2);
    local.proc.kill("SIGTERM");
    await local.proc.exited;
    const restarted = await relaunch("local");
    expect(restarted.screen.plainRows().join("\n")).toContain(next);
    expect(restarted.screen.plainRows().join("\n")).not.toContain(text);
  }, 20_000);

  test.each(["pending", "confirmed", "refused", "refused before transcript"])("a voice follow-up stays recallable (creation %s)", async creation => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon, localDaemon, runtime } = await launchVoiceTui("ssh");
    proc.stdin.write("first prompt\r");
    const create = await waitFor(() => fakeDaemon.commands.find(c => c.type === "new_conversation"));
    const convId = create.convId!;
    proc.stdin.write("follow up");
    await waitFor(() => screen.plainRows().some(row => row.includes("follow up")));
    await holdSpace();
    proc.stdin.write("\r");
    const upload = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    if (creation === "confirmed") {
      fakeDaemon.broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5",
        effort: "high", fastMode: false });
      await waitFor(() => fakeDaemon.commands.some(c => c.type === "subscribe" && c.convId === convId));
    } else if (creation.startsWith("refused")) {
      fakeDaemon.broadcast({ type: "error", reqId: create.reqId, convId, message: "Creation refused" });
      await waitFor(() => screen.plainRows().some(row => row.includes("Creation refused")));
    }
    if (creation === "refused before transcript") {
      localDaemon.broadcast({ type: "transcription_result", reqId: upload.reqId, text: "dictated words" });
      const rows = () => screen.plainRows().join("\n");
      await waitFor(() => rows().includes("Conversation no longer available") || fakeDaemon.commands.filter(isUserMessageDispatchCommand).length > 1);
      proc.stdin.write("\x17");
      await waitFor(() => rows().includes("Edit message:"));
      expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([create]);
      expect(rows()).toContain("follow up dictated words");
      return;
    }
    proc.kill("SIGTERM");
    await proc.exited;
    const file = join(runtime, "prompt-drafts", "unconfirmed", proc.pid + ".json");
    // Ctrl-W can only reach a never-created chat's drafts from the blank prompt.
    expect(JSON.parse(readFileSync(file, "utf8")).drafts).toContainEqual({
      route: "ssh:fixture", convId: creation === "confirmed" ? convId : null, text: "follow up [dictation failed]",
    });
    expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([create]);
  }, 20_000);

  test.each(["switch", "exit"])("%s keeps submitted dictation on its original route for manual recall", async action => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon, localDaemon, relaunch } = await launchVoiceTui("ssh");
    const rows = () => screen.plainRows().join("\n");
    const paste = (text: string) => proc.stdin.write("\x1b[200~" + text + "\x1b[201~\r");
    proc.stdin.write("original draft");
    await waitFor(() => rows().includes("original draft"));
    await holdSpace();
    proc.stdin.write("\x1b[32;1:3u");
    const first = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    await holdSpace();
    proc.stdin.write("\r");
    const upload = await waitFor(() => localDaemon.commands.filter(isTranscribeAudioCommand)[1]);
    localDaemon.broadcast({ type: "transcription_result", reqId: first.reqId, text: "working part" });
    await waitFor(() => rows().includes("working part") && rows().includes("Transcribing…"));
    if (action === "exit") {
      proc.kill("SIGTERM");
      await proc.exited;
      const next = await relaunch();
      await waitFor(() => next.screen.plainRows().some(row => row.includes("Delivery unconfirmed")));
      const restored = next.screen.plainRows().join("\n");
      expect(restored).toContain("original draft working part [dictation failed]");
      expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
      expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
      return;
    }
    paste("/ssh cancel");
    await waitFor(() => rows().includes("Connected daemon: local"));
    localDaemon.broadcast({ type: "transcription_result", reqId: upload.reqId, text: "late request" });
    expect(rows()).not.toContain("original draft");
    expect(rows()).toContain("Dictation not sent");
    paste("/ssh fixture");
    await waitFor(() => rows().includes("Connected daemon: SSH alias fixture"));
    proc.stdin.write("\x17\x1b[200~probe\x1b[201~");
    await waitFor(() => rows().includes("Edit message:") || rows().includes("probe"));
    expect(rows()).toContain("original draft working part");
    expect(rows()).toContain("[dictation failed]");
    proc.stdin.write("\r");
    await waitFor(() => !rows().includes("Edit message:"));
    expect(rows()).toContain("original draft working part [dictation failed]");
    expect(localDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    expect(fakeDaemon.commands.filter(isUserMessageDispatchCommand)).toEqual([]);
  }, 20_000);
});
