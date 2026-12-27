/**
 * Bring a table's pages into the system's file cache, many at a time.
 *
 * SQLite reads one page after another. The chat list's rows lie scattered over
 * the whole database (1,700 pages in as many places, 17 GB), so after a restart
 * on a busy machine it waited for the disk 1,700 times. The table's upper pages
 * name all the others, so the system is asked for those at once. Nothing is kept
 * or trusted: whoever queries the table afterwards just finds it in memory. This
 * blocks, so it runs in a worker.
 */

import { Database } from "bun:sqlite";
import { filePages, RowPages } from "./chat-read-ahead";

/** Also read long values of `column` in SQLite, in case their overflow pages
 * weren't consecutive. Returns how many file pages were asked for. */
export function readTableAhead(path: string, table: string, column: string): number {
  using db = new Database(path, { readonly: true });
  const root = db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE type='table' AND name=?").get(table)?.rootpage;
  if (!root) return 0;
  let asked = 0;
  if (process.platform === "linux") {
    const size = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    asked = new RowPages(filePages(path, size), size).askRowidTable(root);
  }
  // Some overflow pages still need individual reads. Start at the other end so this
  // worker and the forward startup scan don't wait on the same page. Order
  // the input to max(), since ordering its single result wouldn't change the scan.
  db.query(`
    SELECT max(length("${column}"))
    FROM (SELECT "${column}" FROM "${table}" NOT INDEXED ORDER BY rowid DESC)
  `).get();
  return asked;
}
