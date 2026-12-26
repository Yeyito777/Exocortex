// Standalone smoke test. Both commands see only a generated database and disposable preferences.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversation } from "../../daemon/src/messages";
import { SqliteConversationStore } from "../../daemon/src/sqlite-conversation-store";

const root = mkdtempSync(join(tmpdir(), "bench-tui-paths-"));
const path = join(root, "fixture.db");
const config = join(root, "config.json");
const saved = JSON.stringify({ tui: { showAllMessages: true, showTurnWork: true } });

beforeAll(() => {
  const store = new SqliteConversationStore({ path });
  const chat = createConversation("fixture", "openai", "gpt-6-astra");
  for (let i = 0; i < 64; i++) {
    const quiet = i % 4 === 0;
    const meta = { startedAt: i * 1000, endedAt: i * 1000 + 500, tokens: 10, model: chat.model };
    chat.messages.push(
      { role: "user", content: quiet ? "[chrono wake: chrono:1] synthetic" : "question " + i,
        metadata: quiet ? { ...meta, automation: { kind: "chrono_wake" } } : meta },
      { role: "assistant", content: [{ type: "text", text: "work" },
        { type: "tool_use", id: "t" + i, name: "bash", input: { command: "true" } }], metadata: meta },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: "ok", is_error: false }], metadata: null },
      { role: "assistant", content: "answer " + i, metadata: { ...meta, ownerReply: !quiet } },
    );
  }
  store.save(chat);
  store.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(name: string, ...args: string[]) {
  writeFileSync(config, saved);
  const child = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "bench-tui-" + name + ".ts"), path, "fixture", ...args], {
    env: { ...process.env, HOME: root, EXOCORTEX_CONFIG_DIR: root },
  });
  expect(child.exitCode).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(saved);
  return child.stdout.toString().trim().split("\n").map(line => JSON.parse(line));
}

test("unfold switches Chat views, including a scrolled work view", () => {
  const [result] = run("unfold", "--runs", "1");
  expect(result.ctrlOScrolled.p50).toBeGreaterThanOrEqual(0);
  expect(result.ctrlIScrolled.p50).toBeGreaterThanOrEqual(0);
  expect(result.ctrlShiftI.p50).toBeGreaterThanOrEqual(0);
  expect(result.unfoldedLines).toBeGreaterThan(result.allMessagesLines);
  expect(result.allMessagesLines).toBeGreaterThan(result.chatLines);
});

test("a short page never claims a scrolled toggle", () => {
  const [result] = run("unfold", "--turns", "1", "--runs", "1");
  expect(result.ctrlOScrolled).toBeNull();
  expect(result.ctrlIScrolled).toBeNull();
});

test("paging keeps scrolling to the loaded edge for each request", () => {
  const pages = run("history-paging");
  expect(pages.at(-1).page).toBeGreaterThan(1);
  expect(pages.at(-1).messages).toBe(128);
  for (const page of pages) {
    expect(page.spinnerFrameMs).toBeNumber();
    expect(page.viewStart).toBe(0);
  }
});
