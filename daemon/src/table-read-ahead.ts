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
import { dlopen } from "bun:ffi";
import { openSync, readSync } from "node:fs";

const POSIX_FADV_WILLNEED = 3;
/** SQLite's page types (file format, "B-tree Pages"). */
const INTERIOR_TABLE_PAGE = 0x05;

/** The pages an upper page of a table points to; none for a page with rows. */
export function childPages(page: Uint8Array): number[] {
  if (page[0] !== INTERIOR_TABLE_PAGE) return [];
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
  const cells = view.getUint16(3);
  const children = Array.from({ length: cells }, (_, i) => view.getUint32(view.getUint16(12 + 2 * i)));
  return [...children, view.getUint32(8)];
}

/**
 * `column` is one whose long values continue on pages of their own; those are
 * read last, one by one. Returns how many of the other pages were asked for.
 */
export function readTableAhead(path: string, table: string, column: string): number {
  using db = new Database(path, { readonly: true });
  const root = db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE type='table' AND name=?").get(table)?.rootpage;
  if (!root) return 0;
  const asked = process.platform === "linux" ? askForPages(path, root, db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size) : 0;
  // Overflow pages still need individual reads. Start at the other end so this
  // worker and the forward startup scan don't wait on the same page. Order
  // the input to max(), since ordering its single result wouldn't change the scan.
  db.query(`
    SELECT max(length("${column}"))
    FROM (SELECT "${column}" FROM "${table}" NOT INDEXED ORDER BY rowid DESC)
  `).get();
  return asked;
}

function askForPages(path: string, root: number, size: number): number {
  const { symbols, close } = dlopen("libc.so.6", { posix_fadvise: { args: ["i32", "i64", "i64", "i32"], returns: "i32" } });
  // Never closed: closing any descriptor of the database drops the locks this
  // process holds on it (POSIX), and another program could then delete the log in use.
  const file = openSync(path, "r"), page = Buffer.allocUnsafe(size);
  try {
    let asked = 0;
    // A page the log has a newer copy of, or the only one, is simply not found this way.
    const children = (number: number) => readSync(file, page, 0, size, (number - 1) * size) === size ? childPages(page) : [];
    for (let level = [root]; level.length > 0;) {
      const below = level.flatMap(children);
      for (const number of below) symbols.posix_fadvise(file, (number - 1) * size, size, POSIX_FADV_WILLNEED);
      asked += below.length;
      // Every branch is equally deep: rows below one page mean rows below all.
      level = below.length > 0 && children(below[0]!).length > 0 ? below : [];
    }
    return asked;
  } finally {
    close();
  }
}
