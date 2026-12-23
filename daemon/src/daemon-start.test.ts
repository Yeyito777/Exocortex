import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DaemonClient } from "../../tui/src/client";
import type { Event } from "../../tui/src/protocol";
import { createConversation } from "./messages";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const root = resolve(import.meta.dir, "../..");
/** Only a daemon that hangs waits this long. */
const PATIENCE_MS = 30_000;

/**
 * The real process on the SQLite store. The other tests that start main.ts run
 * on the JSON store, EXOCORTEX_TEST's default, and so never start the writer.
 */
async function startsServesAndStops(diagnostics: { inlineSaves?: boolean }): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "exo-daemon-start-"));
  const config = join(dir, "config"), home = join(dir, "home");
  mkdirSync(config); mkdirSync(home);
  writeFileSync(join(config, "config.json"), JSON.stringify({ agent: { workingDirectory: home }, diagnostics }));
  // Nothing inherited: no login, no running daemon's files, and no way out to the network.
  const env = {
    PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8", TMPDIR: dir,
    EXOCORTEX_CONFIG_DIR: config, EXOCORTEX_TEST: "1", EXOCORTEX_CONVERSATION_STORE: "sqlite",
    EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS: "0",
    CLAUDE_CODE_BIN: join(dir, "none"), EXOCORTEX_AGY_BIN: join(dir, "none"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", GIT_SSH_COMMAND: "false",
  };
  const paths = Bun.spawnSync([process.execPath, "-e",
    'import { socketPath } from "./shared/src/paths"; import { sqliteConversationStorePath } from "./daemon/src/sqlite-conversation-store"; process.stdout.write(JSON.stringify([sqliteConversationStorePath(), socketPath()]));'],
  { cwd: root, env });
  const [path, socket] = JSON.parse(paths.stdout.toString()) as [string, string];
  const seed = new SqliteConversationStore({ path });
  const conv = createConversation("chat", "openai", "gpt-6.1-sol", 1, "Before");
  conv.messages.push({ role: "user", content: "a stored prompt", metadata: null });
  seed.save(conv);
  seed.close();

  const child = Bun.spawn([process.execPath, "run", "daemon/src/main.ts"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  let output = "";
  const pumps = [child.stdout, child.stderr].map(async stream => {
    for await (const chunk of stream) output = (output + new TextDecoder().decode(chunk)).slice(-32_000);
  });
  const events: Event[] = [];
  const client = new DaemonClient(event => { events.push(event); }, socket);
  const waitFor = async (what: string, done: () => boolean) => {
    const deadline = Date.now() + PATIENCE_MS;
    while (!done()) {
      if (child.exitCode !== null) throw new Error(`The daemon exited with ${child.exitCode} before: ${what}\n${output}`);
      if (Date.now() >= deadline) throw new Error(`Timed out: ${what}\n${output}`);
      await Bun.sleep(10);
    }
  };
  const got = (type: Event["type"]) => events.some(event => event.type === type);
  try {
    await waitFor("ready", () => output.includes("Waiting for connections"));
    await client.connect();
    client.ping();
    await waitFor("pong", () => got("pong"));
    client.loadConversation("chat");
    await waitFor("the chat", () => got("conversation_loaded"));
    expect(JSON.stringify(events.find(event => event.type === "conversation_loaded"))).toContain("a stored prompt");
    client.renameConversation("chat", "After");
    await waitFor("the rename", () => JSON.stringify(events).includes('"After"'));

    client.disconnect();
    child.kill("SIGTERM");
    await Promise.race([child.exited, Bun.sleep(PATIENCE_MS)]);
    expect({ code: child.exitCode, signal: child.signalCode }).toEqual({ code: 0, signal: null });
    const stored = new SqliteConversationStore({ path, readonly: true });
    try { expect(stored.load("chat")?.title).toBe("After"); } finally { stored.close(); }
  } finally {
    client.disconnect();
    child.kill("SIGKILL");
    await child.exited;
    await Promise.all(pumps);
    rmSync(dir, { recursive: true, force: true });
  }
}

test.concurrent("the daemon starts, answers and stops with the writer", () => startsServesAndStops({}), 2 * PATIENCE_MS);
test.concurrent("the daemon starts, answers and stops with inline saves", () => startsServesAndStops({ inlineSaves: true }), 2 * PATIENCE_MS);
