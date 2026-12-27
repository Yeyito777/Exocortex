import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DaemonClient } from "../../tui/src/client";
import type { Event } from "../../tui/src/protocol";

const root = resolve(import.meta.dir, "../..");
/** Only a daemon that hangs waits this long. */
const PATIENCE_MS = 30_000;

/** Stands in for Claude Code: notes each prompt, and answers one once the file `finish` is there. */
const FAKE_CLAUDE = `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2), dir = import.meta.dir;
if (args[0] === "--version") { console.log("2.1.295 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"t@example.com","orgId":"org","subscriptionType":"max"}'); process.exit(0); }
const session_id = crypto.randomUUID();
const note = (what) => appendFileSync(dir + "/notes", JSON.stringify({ pid: process.pid, relay: process.ppid, ...what }) + "\\n");
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const say = (message) => out({ ...message, parent_tool_use_id: null, session_id, uuid: crypto.randomUUID() });
async function turn(content) {
  note({ prompt: JSON.stringify(content) });
  say({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model: "claude-opus-5-6", permissionMode: "bypassPermissions", slash_commands: [], apiKeySource: "none", claude_code_version: "2.1.295", output_style: "default" });
  while (!existsSync(dir + "/finish")) await Bun.sleep(10);
  const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
  say({ type: "assistant", message: { id: "msg_" + crypto.randomUUID(), type: "message", role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "answered" }], stop_reason: "end_turn", usage } });
  say({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: "answered", stop_reason: "end_turn", total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] });
}
let turns = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request") out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], output_style: "default", available_output_styles: ["default"], models: [], account: {} } } });
  else if (message.type === "user") turns = turns.then(() => turn(message.message.content));
}).on("close", () => process.exit(0));
`;

/** Polling can see the newly created file before the first append, or
 * a prefix of its last line. Still fail on malformed completed records. */
function promptNotes(text: string): { pid: number; relay: number; prompt: string }[] {
  return text.split("\n").slice(0, -1).map(line => JSON.parse(line));
}

test("only completed lines count while the prompt log is being appended", () => {
  const first = { pid: 1, relay: 2, prompt: "first" };
  const line = JSON.stringify(first) + "\n";
  expect(promptNotes("")).toEqual([]);
  expect(promptNotes(line + '{"pid":')).toEqual([first]);
  expect(() => promptNotes(line + '{"pid":\n')).toThrow();
});

test("a prompt sent as the daemon starts again leaves the running Claude Code turn alone and comes after it, once", async () => {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "exo-restart-turn-"));
  const config = join(dir, "config"), home = join(dir, "home"), claude = join(dir, "claude"), notesFile = join(dir, "notes");
  mkdirSync(join(config, "secrets"), { recursive: true }); mkdirSync(home);
  writeFileSync(claude, FAKE_CLAUDE); chmodSync(claude, 0o755);
  writeFileSync(join(config, "config.json"), JSON.stringify({ agent: { workingDirectory: home } }));
  writeFileSync(join(config, "secrets", "credentials.json"), JSON.stringify({ version: 2, providers: { anthropic: {
    tokens: { accessToken: "", refreshToken: null, expiresAt: Number.MAX_SAFE_INTEGER, scopes: ["claude-code"], subscriptionType: "max", rateLimitTier: null },
    profile: { accountUuid: "org", email: "t@example.com", displayName: null, organizationUuid: "org", organizationName: null, organizationType: "max", organizationRole: null, workspaceRole: null },
    updatedAt: "2026-01-01T00:00:00.000Z", source: "claude-code", cliVersion: "2.1.295",
  } } }));
  const env = {
    PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8", TMPDIR: dir,
    EXOCORTEX_CONFIG_DIR: config, EXOCORTEX_TEST: "1", EXOCORTEX_CONVERSATION_STORE: "sqlite",
    EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS: "0", CLAUDE_CODE_BIN: claude, EXOCORTEX_AGY_BIN: join(dir, "none"),
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", GIT_SSH_COMMAND: "false",
  };
  const socket = Bun.spawnSync([process.execPath, "-e", 'import { socketPath } from "./shared/src/paths"; process.stdout.write(socketPath());'], { cwd: root, env }).stdout.toString();
  const start = () => Bun.spawn([process.execPath, "run", "daemon/src/main.ts"], { cwd: root, env, stdout: Bun.file(join(dir, "out")), stderr: Bun.file(join(dir, "err")) });
  const notes = () => existsSync(notesFile) ? promptNotes(readFileSync(notesFile, "utf8")) : [];
  const prompts = (text: string) => notes().filter(note => note.prompt.includes(text));
  let child = start();
  let events: Event[] = [];
  const waitFor = async (what: string, done: () => boolean) => {
    const deadline = Date.now() + PATIENCE_MS;
    while (!done()) {
      if (child.exitCode !== null) throw new Error(`The daemon exited with ${child.exitCode} before: ${what}\n${readFileSync(join(dir, "err"), "utf8").slice(-4_000)}`);
      if (Date.now() >= deadline) throw new Error(`Timed out: ${what}\n${JSON.stringify(events).slice(-4_000)}\n${JSON.stringify(notes())}`);
      await Bun.sleep(2);
    }
  };
  const connect = async () => {
    const client = new DaemonClient(event => { events.push(event); }, socket);
    for (;;) try { await client.connect(); return client; } catch { await waitFor("a socket", () => true); await Bun.sleep(2); }
  };
  let client = await connect();
  try {
    client.createConversation("anthropic", "claude-opus-5-6", "chat");
    await waitFor("the chat", () => events.some(event => event.type === "conversation_created"));
    const { convId } = events.find(event => event.type === "conversation_created") as { convId: string };
    client.sendMessage(convId, "FIRST prompt", Date.now());
    await waitFor("the first turn", () => prompts("FIRST").length === 1);
    client.disconnect();
    child.kill("SIGTERM");
    await child.exited;

    events = [];
    child = start();
    client = await connect();
    const answers = () => events.filter(event => event.type === "error" || event.type === "ack");
    client.sendMessage(convId, "SECOND prompt", Date.now());
    client.listConversations();
    client.loadConversation(convId);
    await waitFor("the sidebar and the chat", () => ["conversations_list", "conversation_loaded"].every(type => events.some(event => event.type === type)));
    expect(answers()).toEqual([]);
    await waitFor("an answer to the prompt", () => answers().length > 0);
    // The chat's turn goes on: the TUI queues the prompt behind it.
    expect(answers()).toMatchObject([{ type: "error", convId, message: "Already streaming" }]);
    expect(prompts("SECOND")).toEqual([]);
    client.queueMessage(convId, "SECOND prompt", "message-end", undefined, { queueId: "second" });
    writeFileSync(join(dir, "finish"), "");
    await waitFor("the second turn", () => prompts("SECOND").length === 1);
    await waitFor("both answers", () => events.filter(event => event.type === "message_complete").length >= 2);

    // One process did both turns, and each prompt is in the chat once.
    expect(new Set(notes().map(note => note.pid)).size).toBe(1);
    events = [];
    client.loadConversation(convId);
    await waitFor("the chat again", () => events.some(event => event.type === "conversation_loaded"));
    const loaded = JSON.stringify(events.findLast(event => event.type === "conversation_loaded"));
    for (const text of ["FIRST prompt", "SECOND prompt"]) expect(loaded.split(`"text":"${text}`).length - 1).toBe(1);
  } finally {
    client.disconnect();
    child.kill("SIGKILL");
    await child.exited;
    for (const pid of new Set(notes().flatMap(note => [note.relay, note.pid]))) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
}, 3 * PATIENCE_MS);
