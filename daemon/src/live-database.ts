/**
 * No code in the daemon may open the live database's files except through
 * SQLite. Closing any descriptor of a file drops every POSIX lock the process
 * holds on it, SQLite's included; another program that opens and closes the
 * database could then take itself for its last user and delete the log the
 * daemon is writing (https://sqlite.org/howtocorrupt.html, 2.2).
 * Whatever opens a path somebody else chose asks here first.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";

export function sqliteConversationStorePath(): string {
  return join(dataDir(), "exocortex.sqlite3");
}

/** Throws when `path` is one of the live database's files, under whatever name (links included). */
export async function refuseLiveDatabase(path: string): Promise<void> {
  const target = await stat(path).catch(() => null);
  if (!target) return;
  const database = sqliteConversationStorePath();
  for (const file of [database, `${database}-shm`, `${database}-wal`]) {
    const live = await stat(file).catch(() => null);
    if (live && live.ino === target.ino && live.dev === target.dev) {
      throw new Error("this is Exocortex's live database, which only SQLite may open; use `sqlite3 -readonly` in a shell command");
    }
  }
}
