import { writeFileSync } from "node:fs";
import { SqliteConversationStore } from "./sqlite-conversation-store";

let schema: Buffer | undefined;

/**
 * Keep one copy of the migrated schema. Each fixture gets a new file,
 * connection and WAL. Reopens and migration tests use the normal constructor.
 */
export function openEmptyTestStore(options: { path: string; faultInjection?: (point: string) => void }): SqliteConversationStore {
  writeFileSync(options.path, schema ?? "", { flag: "wx", mode: 0o600 });
  const store = new SqliteConversationStore(options);
  // Unlike a file copy, serialize() includes committed WAL pages.
  schema ??= store.db.serialize();
  return store;
}
