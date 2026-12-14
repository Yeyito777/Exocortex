import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInitialState } from "./state";
import { TerminalScreen } from "./testhelpers/terminalscreen";

/**
 * A sidebar toggled while the TUI is still starting stays as the user left it:
 * the daemon's first data (and, over --ssh, the route switch) arrives after the
 * key and must not undo it. The bootstrap is held until the key was handled.
 */
test.each([
  { route: "local", savedOpen: false, preview: "none" },
  { route: "local", savedOpen: true, preview: "none" },
  { route: "ssh", savedOpen: false, preview: "none" },
  { route: "ssh", savedOpen: true, preview: "none" },
  { route: "ssh", savedOpen: false, preview: "changed" },
  { route: "ssh", savedOpen: true, preview: "nested" },
  { route: "ssh", savedOpen: true, preview: "legacy" },
  { route: "ssh", savedOpen: false, preview: "deleted" },
  { route: "ssh", savedOpen: false, preview: "mismatch" },
  { route: "ssh", savedOpen: false, preview: "cancel" },
  { route: "ssh", savedOpen: false, preview: "wrong-chat" },
] as const)("a sidebar toggle during $route startup (saved open: $savedOpen, cache: $preview) sticks", async ({ route, savedOpen, preview: kind }) => {
  const preview = kind === "none" ? null : kind;
  const cached = preview === "changed" || preview === "deleted" || preview === "cancel" || preview === "nested" || preview === "legacy";
  if (process.platform === "win32") return; // executable SSH fixture uses a shebang
  const root = resolve(import.meta.dir, "../..");
  const temp = mkdtempSync(join(tmpdir(), "exo-startup-sidebar-"));
  const bin = join(temp, "bin");
  const release = join(temp, "release");
  const history = join(temp, "history");
  mkdirSync(bin);
  const env = {
    ...process.env,
    EXOCORTEX_CONFIG_DIR: join(temp, "config"),
    EXOCORTEX_TEST: "1",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
  const storage = join(env.EXOCORTEX_CONFIG_DIR, "storage");
  mkdirSync(storage, { recursive: true });
  const statePath = join(storage, "tui-state.json");
  writeFileSync(statePath, JSON.stringify({
    ...(preview && { routes: { "ssh:fixture": {
      focusedConversationId: "fixture-conv",
      sidebarCursor: savedOpen ? { currentFolderId: "school", selectedItem: { type: "conversation", id: "fixture-conv" }, scrollOffset: 0 } : null,
      expandedFolderIds: savedOpen ? ["school"] : [], conversationScrollPositions: {},
    } } }),
    version: 2, focusedConversationId: "fixture-conv", conversationScrollPositions: {},
    sidebar: savedOpen
      ? { open: true, currentFolderId: null, selectedItem: null, scrollOffset: 0 }
      : { open: false },
  }));
  const pathResult = Bun.spawnSync([process.execPath, "-e",
    'import { socketPath, runtimeDir } from "./shared/src/paths"; process.stdout.write(JSON.stringify([socketPath(), runtimeDir()]));'],
  { cwd: root, env });
  expect(pathResult.exitCode).toBe(0);
  const [socketPath, runtime] = JSON.parse(pathResult.stdout.toString()) as [string, string];
  mkdirSync(dirname(socketPath), { recursive: true });

  const initial = createInitialState();
  const now = Date.now();
  const summary = (id: string, title: string, sortOrder: number) => ({
    id, provider: "openai", model: "gpt-6.1-sol", effort: "high", fastMode: false,
    createdAt: now, updatedAt: now, messageCount: 2, title, marked: false, pinned: false,
    streaming: false, unread: false, sortOrder, folderId: null, ownerChat: true,
  });
  const answer = {
    type: "conversation_loaded", convId: "fixture-conv", provider: "openai", model: "gpt-6.1-sol",
    effort: "high", fastMode: false, contextTokens: 10,
    entries: [{ type: "user", text: "Canonical history" }],
  };
  if (preview) {
    const dir = join(runtime, "ssh-view-cache", "fixture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "last-chat.json"), JSON.stringify({
      alias: preview === "mismatch" ? "another" : "fixture",
      summary: { ...summary(preview === "wrong-chat" ? "other-conv" : "fixture-conv", "Cached title", 0),
        folderId: savedOpen ? "school" : null },
      ...(preview === "nested" ? {
        sidebar: {
          folders: ["school", "archive"].map((name, sortOrder) => ({ id: name, name, parentId: null, pinned: false, sortOrder })),
          conversations: [summary("pinned", "Saved neighbor", -1)],
          folderConversationCounts: { school: 1, archive: 2698 },
        },
        meters: { fiveHour: null, sevenDay: { utilization: 5, resetsAt: null } },
      } : {}),
    }));
    writeFileSync(join(dir, "fixture-conv@old@f.json"), JSON.stringify({
      format: 1, convId: "fixture-conv",
      loaded: { ...answer, entries: [
        { type: "user", text: "Cached history" },
        { type: "ai", blocks: [{ type: "text", text: "Quiet work" }], metadata: { ownerReply: false } },
      ], historyStartIndex: 1, hasOlderHistory: true },
      backfill: { type: "conversation_history_loaded", convId: "fixture-conv", historyStartIndex: 0,
        historyEndIndex: 1, historyTotalEntries: 3, historyStartUserIndex: 0, hasOlderHistory: false,
        entries: [{ type: "user", text: "Older cached prompt" }] },
    }));
    mkdirSync(join(runtime, "prompt-drafts"), { recursive: true });
    writeFileSync(join(runtime, "prompt-drafts", "99999999.json"), JSON.stringify({ format: 1, text: "Private draft", cursor: 7 }));
  }
  const bootstrap = [
    { type: "tools_available", providers: [], tools: [],
      authByProvider: initial.authByProvider, authInfoByProvider: initial.authInfoByProvider },
    // The restored conversation is not the top row.
    { type: "conversations_list", conversations: [summary("other-conv", "Other chat", -1), ...(preview === "deleted" ? [] : [summary("fixture-conv", "Fixture chat", 0)])] },
  ];
  // The remote daemon answers the probe only once the test releases it.
  writeFileSync(join(bin, "ssh"), `#!${process.execPath}
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
const send = event => process.stdout.write(JSON.stringify(event) + "\\n");
const whenReleased = run => { const timer = setInterval(() => { if (existsSync(${JSON.stringify(release)})) { clearInterval(timer); run(); } }, 5); };
// Like ssh, go when the TUI does, even with a reply still held back.
createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", line => {
  const command = JSON.parse(line);
  if (command.type === "load_conversation" && ${!!preview}) {
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(history)})) return;
      clearInterval(timer);
      send({ ...${JSON.stringify(answer)}, reqId: command.reqId });
    }, 5);
  }
  if (command.type !== "ping") return;
  if (command.updateStatusOnly) send({ type: "pong", reqId: command.reqId, updateStatus: "none" });
  else whenReleased(() => { send({ type: "pong", reqId: command.reqId }); for (const event of ${JSON.stringify(bootstrap)}) send(event); });
});
`, { mode: 0o755 });

  // The local daemon holds its bootstrap the same way; over --ssh it only answers status checks.
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    const send = (event: unknown) => {
      if (!socket.destroyed) socket.write(JSON.stringify(event) + "\n");
    };
    socket.on("data", chunk => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const command = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (command.type !== "ping") continue;
        if (command.updateStatusOnly) {
          send({ type: "pong", reqId: command.reqId, updateStatus: "none" });
          continue;
        }
        const timer = setInterval(() => {
          if (!existsSync(release)) return;
          clearInterval(timer);
          timers.delete(timer);
          send({ type: "pong", reqId: command.reqId });
          for (const event of bootstrap) send(event);
        }, 5);
        timers.add(timer);
      }
    });
  });

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let stderr = "";
  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolveListen);
    });
    proc = Bun.spawn([process.execPath, "run", "tui/src/main.ts", ...(route === "ssh" ? ["--ssh", "fixture"] : [])], {
      cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const screen = new TerminalScreen();
    const consume = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onText(decoder.decode(value, { stream: true }));
      }
    };
    const stdoutDone = consume(proc.stdout as ReadableStream<Uint8Array>, text => screen.feed(text));
    const stderrDone = consume(proc.stderr as ReadableStream<Uint8Array>, text => { stderr += text; });
    const deadline = Date.now() + 5_000;
    const waitFor = async (ready: (rows: string) => boolean) => {
      while (!ready(screen.plainRows().join("\n")) && Date.now() < deadline) await Bun.sleep(10);
      return screen.plainRows().join("\n");
    };
    const sidebarShown = (rows: string) => /^ Conversations /m.test(rows);

    // The startup screen is up: over --ssh the connecting progress, locally the empty draft.
    const first = await waitFor(rows => /Exocortex/.test(rows));
    if (cached) {
      expect(first).toContain("Cached history");
      expect(first).toContain("Older cached prompt");
      expect(first).toContain("updating");
      const lines = first.split("\n");
      const prompt = lines.findIndex(line => line.includes("updating"));
      expect(lines[prompt - 1]).toContain("─".repeat(20));
      expect(lines[prompt + 1]).toContain("─".repeat(20));
      if (preview === "nested") {
        expect(first).toContain("Saved neighbor");
        expect(first).toContain("school/");
        expect(first).toContain("archive/ 2698");
        expect(first).toMatch(/▸ +Cached title/);
        expect(first).toContain("Weekly");
      }
      if (preview === "legacy") expect(first).toContain("▸ Cached title");
      expect(first).not.toMatch(/Connecting to remote|Quiet work|Private draft|[INV] > /);
    } else if (route === "ssh") {
      expect(first).toContain("Connecting to remote");
      expect(first).not.toContain("Cached history");
    }
    const stdin = proc.stdin as import("bun").FileSink;
    if (cached) stdin.write("ignored");
    stdin.write("\x13"); // Ctrl+S
    stdin.flush();
    const toggled = await waitFor(rows => sidebarShown(rows) !== savedOpen);
    expect(sidebarShown(toggled)).toBe(!savedOpen);

    if (cached) expect(toggled).toContain("Cached history");
    if (preview === "cancel") {
      stdin.write("\x1b");
      stdin.flush();
      const cancelled = await waitFor(rows => rows.includes("Private draft"));
      expect(cancelled).toContain("Private draft");
      expect(cancelled).not.toMatch(/Cached|updating|ignored/);
      expect(stderr).toBe("");
      return;
    }
    writeFileSync(release, "");
    if (preview === "deleted") {
      const deleted = await waitFor(rows => rows.includes("Private draft"));
      expect(deleted).toContain("Other chat");
      expect(deleted).not.toMatch(/Cached|updating|ignored/);
      expect(stderr).toBe("");
      return;
    }
    if (preview === "changed") {
      // The sidebar and tools normally unlock the prompt. The cached chat
      // must stay read-only and visible while its own load is still pending.
      const waiting = await waitFor(rows => rows.includes("Other chat"));
      expect(waiting).toContain("Other chat");
      expect(waiting).toContain("Cached history");
      expect(waiting).toContain("updating");
      expect(waiting).not.toContain("Private draft");
    }
    writeFileSync(history, "");
    // The list has landed once the restored conversation's title is in the top bar.
    const settled = await waitFor(rows => !/Connecting|Loading/.test(rows) && /Exocortex — Fixture chat/.test(rows));
    expect(stderr).toBe("");
    expect(settled).toMatch(/Exocortex — Fixture chat/);
    expect(sidebarShown(settled)).toBe(!savedOpen);
    if (preview) {
      const live = await waitFor(rows => rows.includes("Canonical history"));
      expect(live).toContain("Canonical history");
      expect(live).toContain("Private draft");
      expect(live).not.toMatch(/Cached|updating|ignored/);
    }
    // Opened before the list, its cursor lands on the open conversation, as opening it later does.
    if (!savedOpen) expect(settled).toMatch(/▸ Fixture chat/);

    if (preview === "legacy") {
      const upgraded = JSON.parse(readFileSync(join(runtime, "ssh-view-cache", "fixture", "last-chat.json"), "utf8"));
      expect(upgraded.sidebar.conversations[0].id).toBe("other-conv");
    }
    proc.kill("SIGTERM");
    await proc.exited;
    await Promise.all([stdoutDone, stderrDone]);
    expect(JSON.parse(readFileSync(statePath, "utf8")).sidebar.open).toBe(!savedOpen);
    if (preview) {
      const saved = JSON.parse(readFileSync(join(runtime, "ssh-view-cache", "fixture", "last-chat.json"), "utf8"));
      expect(saved.alias).toBe("fixture");
      expect(saved.summary.title).toBe("Fixture chat");
      expect(saved.sidebar.conversations.map((row: { id: string }) => row.id)).toEqual(["other-conv"]);
    }
  } finally {
    if (proc && proc.exitCode === null) { proc.kill("SIGTERM"); await proc.exited; }
    for (const timer of timers) clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    rmSync(socketPath, { force: true });
    rmSync(temp, { recursive: true, force: true });
  }
}, 15_000);
