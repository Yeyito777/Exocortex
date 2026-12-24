/**
 * Bring one chat's rows into the system's file cache, many pages at a time.
 *
 * SQLite waits for one page after another, and the pages of one chat lie all
 * over the database: 63,000 of them, in nearly as many places, for a chat of
 * 54,000 rows. A row's key and the start of its content are in the table's
 * b-tree, whose upper pages name the leaves; the rest of a longer row follows
 * in overflow pages, nearly always one after another. So the system is asked
 * for all leaves of a range at once, then for all those runs.
 *
 * Nothing is kept or trusted: a page the log has a newer copy of is read in its
 * old state here, or as whatever it holds by now, and the reader just finds
 * less in memory. This blocks, so it runs in a worker.
 */
import type { Database } from "bun:sqlite";
import { dlopen } from "bun:ffi";
import { openSync, readSync } from "node:fs";

const POSIX_FADV_WILLNEED = 3;
/** SQLite's page types (file format, "B-tree Pages") of an index, which a WITHOUT ROWID table is stored as. */
const INTERIOR_INDEX_PAGE = 0x02, LEAF_INDEX_PAGE = 0x0a;
/** Deeper is no b-tree of ours but something else that page holds now. */
const MAX_DEPTH = 12;
/** Overflow pages of one row; nor is it one of ours if it claims far more. */
const MAX_RUN = 4096;

/** The first columns of a key: a chat's id, then numbers. */
type Key = readonly [id: string, ...rest: number[]];
/** The database file. */
export interface FilePages {
  /** False: there is no such page (yet). */
  read(page: number, into: Buffer): boolean;
  ask(page: number, count: number): void;
}

const INTEGER_BYTES = [0, 1, 2, 3, 4, 6, 8];

export class RowPages {
  private readonly usable: number;
  /** How much of a row stays in the b-tree: up to `most`, or at least `least` when it does not fit. */
  private readonly most: number;
  private readonly least: number;
  private readonly page: Buffer;
  private at = 0;

  constructor(private readonly file: FilePages, private readonly size: number, reserved = 0) {
    this.usable = size - reserved;
    this.most = Math.floor((this.usable - 12) * 64 / 255) - 23;
    this.least = Math.floor((this.usable - 12) * 32 / 255) - 23;
    this.page = Buffer.allocUnsafe(size);
  }

  /** Ask for the pages of a table's rows from `from` to `to`, both included. Returns how many were asked for. */
  ask(root: number, from: Key, to: Key): number {
    const id = Buffer.from(from[0]);
    let asked = 0, level = [root];
    const runs: Array<[page: number, count: number]> = [];
    for (let depth = 0; level.length > 0 && depth < MAX_DEPTH; depth++) {
      const below: number[] = [];
      for (const number of level) if (this.file.read(number, this.page)) this.visit(id, from, to, below, runs);
      for (const number of below) this.file.ask(number, 1);
      asked += below.length;
      level = below;
    }
    for (const [page, count] of runs) { this.file.ask(page, count); asked += count; }
    return asked;
  }

  private visit(id: Buffer, from: Key, to: Key, below: number[], runs: Array<[number, number]>): void {
    const { page } = this, leaf = page[0] === LEAF_INDEX_PAGE;
    if (!leaf && page[0] !== INTERIOR_INDEX_PAGE) return;
    const cells = page.readUInt16BE(3), pointers = leaf ? 8 : 12;
    if (pointers + 2 * cells > this.size) return;
    const cell = (i: number) => page.readUInt16BE(pointers + 2 * i);
    // The first cell that is not before the range.
    let low = 0;
    for (let high = cells; low < high;) {
      const middle = (low + high) >> 1;
      if (this.compare(cell(middle) + (leaf ? 0 : 4), id, from) < 0) low = middle + 1; else high = middle;
    }
    for (let i = low; ; i++) {
      // Left of each cell is what comes before it.
      if (!leaf) {
        const child = i < cells ? cell(i) : 8;
        if (child + 4 <= this.size) below.push(page.readUInt32BE(child));
      }
      if (i >= cells) return;
      const start = cell(i) + (leaf ? 0 : 4);
      if (this.compare(start, id, to) > 0) return;
      this.at = start;
      const length = this.varint();
      if (length <= this.most) continue;
      const kept = this.least + (length - this.least) % (this.usable - 4), local = kept <= this.most ? kept : this.least;
      if (this.at + local + 4 > this.size) continue;
      runs.push([page.readUInt32BE(this.at + local), Math.min(MAX_RUN, Math.ceil((length - local) / (this.usable - 4)))]);
    }
  }

  /** The row at `start` against a key: 0 when it begins with it. */
  private compare(start: number, id: Buffer, key: Key): number {
    const { page } = this;
    this.at = start;
    this.varint(); // the row's length
    const header = this.at;
    let value = header + this.varint();
    const text = (this.varint() - 13) / 2;
    if (!Number.isInteger(text) || text < 0 || value + text > this.size) return 1;
    const order = page.compare(id, 0, id.length, value, value + text);
    if (order) return order;
    value += text;
    for (let i = 1; i < key.length; i++) {
      const type = this.varint(), bytes = INTEGER_BYTES[type] ?? 0;
      if (value + bytes > this.size) return 1;
      const number = type === 9 ? 1 : bytes === 0 ? 0 : bytes === 8 ? Number(page.readBigInt64BE(value)) : page.readIntBE(value, bytes);
      const wanted = key[i] as number;
      if (number !== wanted) return number - wanted;
      value += bytes;
    }
    return 0;
  }

  private varint(): number {
    let value = 0;
    for (let i = 0; i < 9; i++) {
      const byte = this.page[this.at++] ?? 0;
      if (i === 8) return value * 256 + byte;
      value = value * 128 + (byte & 0x7f);
      if (byte < 0x80) break;
    }
    return value;
  }
}

/** The system takes no more than its read-ahead size from one call: 128 kB unless configured. */
const ASK_BYTES = 128 * 1024;
let advise: ((file: number, offset: number, length: number, advice: number) => unknown) | undefined;
/**
 * Never closed: closing any descriptor of the database drops the locks this
 * process holds on it (POSIX), and another program could then delete the log in use.
 */
const files = new Map<string, number>();

function filePages(path: string, size: number): FilePages {
  advise ??= dlopen("libc.so.6", { posix_fadvise: { args: ["i32", "i64", "i64", "i32"], returns: "i32" } }).symbols.posix_fadvise;
  let file = files.get(path);
  if (file === undefined) files.set(path, file = openSync(path, "r"));
  return {
    read: (page, into) => page > 0 && readSync(file, into, 0, size, (page - 1) * size) === size,
    ask: (page, count) => {
      const end = (page - 1 + count) * size;
      for (let at = (page - 1) * size; at < end; at += ASK_BYTES) advise!(file, at, Math.min(ASK_BYTES, end - at), POSIX_FADV_WILLNEED);
    },
  };
}

/** Rows asked for in one step, and how far ahead of the reader. */
const STEP_ROWS = 512;
/** Display entries asked for first; each step asks for twice as many as the one before. */
const FIRST_ENTRIES = 32;

/** For one connection: stays ahead of a reader that goes through a chat's messages in order, or back through its display. */
export class ChatReadAhead {
  private pages: RowPages | null = null;
  private roots: number[] = [];
  private displayRoots: number[] = [];
  /** Display entries from this one on have been asked for, and how many come next. */
  private entries = { id: "", from: 0, step: 0 };
  private id = "";
  /** Every row before this one has been asked for. */
  private asked = 0;
  private read = 0;

  constructor(private readonly db: Database, private readonly path: string) {}

  /** The reader is about to read these rows. */
  messages(id: string, from: number, to: number, last: number): void {
    if (process.platform !== "linux") return;
    if (id !== this.id || from !== this.read) { this.id = id; this.asked = from; }
    this.read = to;
    while (this.asked < last && this.asked < to + STEP_ROWS) {
      const end = Math.min(last, this.asked + STEP_ROWS);
      this.open();
      for (const root of this.roots) this.pages!.ask(root, [id, this.asked], [id, end - 1]);
      this.asked = end;
    }
  }

  /** The reader starts at the display entry `last` and goes back, as far as its page reaches. */
  entriesBack(id: string, last: number): void {
    this.entries = { id, from: last + 1, step: FIRST_ENTRIES };
    this.askEntries();
  }

  /** The reader of entriesBack is at this one. */
  entry(index: number): void {
    // The second half of what was asked for last.
    if (index < this.entries.from + this.entries.step / 4) this.askEntries();
  }

  private askEntries(): void {
    const { id, from: before, step } = this.entries, from = Math.max(0, before - step);
    if (process.platform !== "linux" || before === 0) return;
    this.open();
    for (const root of this.displayRoots) this.pages!.ask(root, [id, 0, from], [id, 0, before - 1]);
    this.entries = { id, from, step: step * 2 };
  }

  private open(): void {
    if (this.pages) return;
    const size = this.db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    this.pages = new RowPages(filePages(this.path, size), size);
    const rootsOf = (names: string[]) => names.flatMap(name =>
      this.db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name=?").get(name)?.rootpage ?? []);
    this.roots = rootsOf(["messages", "message_integrity", "message_blobs", "message_blob_aliases"]);
    this.displayRoots = rootsOf(["display_entries", "display_integrity", "sqlite_autoindex_display_parts_1"]);
  }
}
