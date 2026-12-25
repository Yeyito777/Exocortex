import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionReminders } from "./session-reminders";

const START = Date.parse("2026-12-25T01:00:00Z");
const entry = (attachment: object, timestamp = "2026-12-25T01:10:00.000Z", more: object = {}) =>
  `${JSON.stringify({ type: "attachment", timestamp, attachment, ...more })}\n`;

test("reads the reminders of this turn, each once, and nothing else of the session file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reminders-"));
  const file = join(dir, "s.jsonl");
  const reminders = new SessionReminders(dir, START);
  expect(await reminders.take("s")).toEqual([]);

  appendFileSync(file, entry({ type: "silent_turn_reminder", text: "an earlier turn's" }, "2026-12-25T00:59:00.000Z")
    + entry({ type: "hook_success", content: "a hook's" })
    + entry({ type: "todo_reminder", content: [] })
    + entry({ type: "silent_turn_reminder", text: "a subagent's" }, undefined, { isSidechain: true })
    + `${JSON.stringify({ type: "user", message: { content: entry({ type: "silent_turn_reminder", text: "quoted in a result" }) } })}\n`
    + entry({ type: "silent_turn_reminder", text: "Say what you're doing." })
    + entry({ type: "critical_system_reminder", content: "One of your commands was slow." }));
  expect(await reminders.take("s")).toEqual(["Say what you're doing.", "One of your commands was slow."]);
  expect(await reminders.take("s")).toEqual([]);

  // A line still being written waits for its end; a large tool result before the reminder is skipped.
  const next = entry({ type: "silent_turn_reminder", text: "Again." });
  appendFileSync(file, `${JSON.stringify({ type: "user", message: { content: "x".repeat(600_000) } })}\n${next.slice(0, 40)}`);
  expect(await reminders.take("s")).toEqual([]);
  appendFileSync(file, next.slice(40));
  expect(await reminders.take("s")).toEqual(["Again."]);
});
