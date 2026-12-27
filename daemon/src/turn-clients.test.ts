import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Load the real
// orchestrator, handler and TUI once per store. The suites own and remove
// their chats, servers and clients, so each can also run on its own.
const midTurn = [
  join(import.meta.dir, "model-midturn.cases.ts"),
  join(import.meta.dir, "conversation-instructions-midturn.cases.ts"),
];
const reconnect = [
  join(import.meta.dir, "queued-message-resync.cases.ts"),
  join(import.meta.dir, "send-ack.cases.ts"),
];

test.concurrent("model and instruction changes during a turn on JSON", () =>
  runSqliteCases(midTurn, 9 + 5, { stores: ["json"] }), 60_000);

for (const store of ["inline", "writer"]) {
  test.concurrent(`mid-turn changes and sends across reconnects on SQLite (${store})`, () =>
    runSqliteCases([...midTurn, ...reconnect], 9 + 5 + 6 + 5, { stores: [store] }), 60_000);
}
