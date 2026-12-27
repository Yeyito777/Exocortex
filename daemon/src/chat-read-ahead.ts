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
import type { DisplayBlocksRequest } from "./display-blocks";
import { dlopen } from "bun:ffi";
import { fstatSync, openSync, readSync, statSync } from "node:fs";

const POSIX_FADV_WILLNEED = 3;
/** SQLite's page types (file format, "B-tree Pages") of an index, which a WITHOUT ROWID table is stored as. */
const INTERIOR_INDEX_PAGE = 0x02, LEAF_INDEX_PAGE = 0x0a;
const INTERIOR_TABLE_PAGE = 0x05, LEAF_TABLE_PAGE = 0x0d;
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

  /** Ask for a range, both ends included. With sorted `only` keys, limit
   * overflow to those rows and to the pages left after asking for leaves. */
  ask(root: number, from: Key, to: Key, only?: readonly Key[], pageLimit = MAX_RUN): number {
    const id = Buffer.from(from[0]);
    let asked = 0, level = [root];
    const runs: Array<[page: number, count: number]> = [];
    for (let depth = 0; level.length > 0 && depth < MAX_DEPTH; depth++) {
      const below: number[] = [];
      for (const number of level) if (this.file.read(number, this.page)) this.visit(id, from, to, below, runs, only);
      // A newly written chat can span thousands of consecutive leaves.
      // Issue each run together, without reading gaps owned by other chats.
      for (let i = 0; i < below.length;) {
        const first = below[i++]!;
        let count = 1;
        while (below[i] === first + count) { count++; i++; }
        this.file.ask(first, count);
      }
      asked += below.length;
      level = below;
    }
    for (const [page, count] of runs) {
      // A batch of tool outputs may contain many huge results. Keep the
      // speculation for the entire batch within one long row's allowance.
      const take = only ? Math.min(count, pageLimit - asked) : count;
      if (take <= 0) break;
      this.file.ask(page, take);
      asked += take;
    }
    return asked;
  }

  /** Follow only the branches containing chat messages. Stop at the leaves:
   * walking overflow for every assistant reply in between costs more
   * than the query. Return the bytes left for the rest of this scan. */
  askPrompts(root: number, keys: Key[], budget: number): number {
    const id = Buffer.from(keys[0]![0]);
    let level = new Map([[root, keys]]);
    // Cluster nearby leaves when prompts are frequent. Leave gaps alone
    // for sparse prompts or when the pages are out of sequence on disk.
    const sparse = keys.at(-1)![1]! - keys[0]![1]! > 16 * keys.length;
    const gap = sparse ? 1 : 192 * 1024 / this.size;
    for (let depth = 0; level.size && depth < MAX_DEPTH; depth++) {
      const below = new Map<number, Key[]>();
      for (const [number, rows] of level) {
        if (!this.file.read(number, this.page)) continue;
        if (this.page[0] === LEAF_INDEX_PAGE) return budget;
        for (const key of rows) {
          const children: number[] = [];
          this.visit(id, key, key, children);
          // A single key descends one branch unless it is already here.
          const child = children[0];
          if (!child) continue;
          const bucket = below.get(child);
          if (bucket) bucket.push(key); else below.set(child, [key]);
        }
      }
      budget = this.askNearby([...below.keys()], gap, budget);
      level = below;
    }
    return budget;
  }

  private askNearby(pages: number[], gap: number, budget: number): number {
    for (let i = 0; i < pages.length;) {
      const first = pages[i++]!;
      while (i < pages.length && pages[i]! > pages[i - 1]! && pages[i]! - pages[i - 1]! <= gap) i++;
      const count = Math.min(Math.floor(budget / this.size), pages[i - 1]! - first + 1);
      if (!count) return 0;
      this.file.ask(first, count);
      budget -= count * this.size;
      if (!budget) return 0;
    }
    return budget;
  }

  /** Stop at the first leaf instead of decoding every key. A count
   * needs just the index pages. A checkpoint also reads row bodies. */
  askIndex(root: number, from: Key, to: Key, budget?: number): void {
    const id = Buffer.from(from[0]);
    let level = [root];
    const seen = new Set(level);
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth++) {
      const below: number[] = [];
      const runs: Array<[number, number]> | undefined = budget === undefined ? undefined : [];
      for (const number of level) {
        if (!this.file.read(number, this.page)) continue;
        if (this.page[0] === LEAF_INDEX_PAGE) return;
        this.visit(id, from, to, below, runs);
      }
      level = [];
      for (const number of below) if (!seen.has(number)) {
        seen.add(number);
        if (!runs) this.file.ask(number, 1);
        level.push(number);
      }
      if (budget !== undefined) {
        // Overflow on these interior rows suggests more between the
        // leaves. Otherwise leave gaps (often separate tool blobs) alone.
        const gap = (runs?.length ? 320 : 8) * 1024 / this.size;
        budget = this.askNearby(level.sort((a, b) => a - b), gap, budget);
        if (!budget) return;
      }
    }
  }

  /**
   * display_parts is a rowid table. Its index gives us the rows in a turn,
   * but doesn't contain their content. Ask for the branches leading
   * to those rowids together, then the overflow the reader needs.
   */
  askDisplayParts(root: number, ids: readonly number[], folded: boolean, overflow = Infinity): void {
    const { page } = this;
    let level = [{ number: root, from: 0, to: ids.length }];
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth++) {
      const below: typeof level = [];
      for (const { number, from, to } of level) {
        if (!this.file.read(number, page)) continue;
        const leaf = page[0] === LEAF_TABLE_PAGE;
        if (!leaf && page[0] !== INTERIOR_TABLE_PAGE) continue;
        const cells = page.readUInt16BE(3), pointers = leaf ? 8 : 12;
        if (pointers + cells * 2 > this.size) continue;
        let start = from;
        for (let i = 0; i < cells && start < to; i++) {
          const cell = page.readUInt16BE(pointers + 2 * i);
          this.at = cell;
          if (leaf) {
            const length = this.varint(), rowid = this.varint();
            while (start < to && ids[start]! < rowid) start++;
            if (start < to && ids[start] === rowid) {
              if (overflow > 0) overflow -= this.askTableOverflow(length, folded, overflow);
              start++;
            }
          } else if (cell + 4 <= this.size) {
            this.at += 4;
            const last = this.varint(), first = start;
            while (start < to && ids[start]! <= last) start++;
            if (start > first) below.push({ number: page.readUInt32BE(cell), from: first, to: start });
          }
        }
        if (!leaf && start < to) below.push({ number: page.readUInt32BE(8), from: start, to });
      }
      for (const { number } of below) this.file.ask(number, 1);
      level = below;
    }
  }

  /** Ask for the entire startup table, including overflow of long policy rows. */
  askRowidTable(root: number): number {
    const { page } = this;
    let level = [root], asked = 0;
    // There is no selection of rowids to bound this walk. A stale branch
    // must not send us round a cycle or multiply the same page.
    const seen = new Set(level);
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth++) {
      const below: number[] = [];
      const child = (at: number) => {
        if (at + 4 > this.size) return;
        const number = page.readUInt32BE(at);
        if (!number || seen.has(number)) return;
        seen.add(number);
        this.file.ask(number, 1);
        below.push(number);
      };
      for (const number of level) {
        if (!this.file.read(number, page)) continue;
        const cells = page.readUInt16BE(3);
        if (page[0] === INTERIOR_TABLE_PAGE && 12 + cells * 2 <= this.size) {
          for (let i = 0; i < cells; i++) child(page.readUInt16BE(12 + 2 * i));
          child(8);
        } else if (page[0] === LEAF_TABLE_PAGE && 8 + cells * 2 <= this.size) {
          for (let i = 0; i < cells; i++) {
            this.at = page.readUInt16BE(8 + 2 * i);
            const length = this.varint();
            this.varint(); // rowid
            asked += this.askTableOverflow(length, false);
          }
        }
      }
      asked += below.length;
      level = below;
    }
    return asked;
  }

  private askTableOverflow(length: number, folded: boolean, limit = Infinity): number {
    // Table leaves keep up to usable - 35 bytes, more than index pages.
    const most = this.usable - 35;
    if (length <= most) return 0;
    const kept = this.least + (length - this.least) % (this.usable - 4);
    const local = kept <= most ? kept : this.least;
    const pointer = this.at + local;
    if (pointer + 4 > this.size) return 0;
    if (folded) {
      // The last column is full_json. Leave its bytes out: only the
      // prefix through fold_json is needed. The record header supplies
      // each column's serial type (text: 13 + twice its byte length).
      const headerEnd = this.at + this.varint();
      if (headerEnd > pointer) return 0;
      let last = 0;
      while (this.at < headerEnd) last = this.varint();
      const full = (last - 13) / 2;
      if (!Number.isInteger(full) || full < 0 || this.at !== headerEnd) return 0;
      length -= full;
    }
    const count = Math.min(limit, MAX_RUN, Math.ceil((length - local) / (this.usable - 4)));
    if (count <= 0) return 0;
    this.file.ask(this.page.readUInt32BE(pointer), count);
    return count;
  }

  private visit(id: Buffer, from: Key, to: Key, below: number[], runs?: Array<[number, number]>, only?: readonly Key[]): void {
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
      if (!runs) continue;
      this.at = start;
      const length = this.varint();
      if (length <= this.most) continue;
      const kept = this.least + (length - this.least) % (this.usable - 4), local = kept <= this.most ? kept : this.least;
      const pointer = this.at + local;
      if (pointer + 4 > this.size || (only && !this.selected(start, id, only))) continue;
      const first = page.readUInt32BE(pointer), count = Math.min(MAX_RUN, Math.ceil((length - local) / (this.usable - 4)));
      // Neighbouring messages often spill onto consecutive pages. Ask
      // for them together so the kernel can issue larger reads.
      const previous = runs.at(-1);
      if (previous && previous[0] + previous[1] === first) previous[1] += count;
      else runs.push([first, count]);
    }
  }

  private selected(start: number, id: Buffer, keys: readonly Key[]): boolean {
    let low = 0;
    for (let high = keys.length; low < high;) {
      const middle = (low + high) >> 1;
      const order = this.compare(start, id, keys[middle]!);
      if (!order) return true;
      if (order < 0) high = middle; else low = middle + 1;
    }
    return false;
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
 * A worker and its replacements share process descriptors but not their JS
 * maps. Send them one slot per path (0 until opened, then fd + 1). Open
 * only on a worker, and only when there are pages to read ahead.
 */
const slots = new Map<string, Int32Array>();
export function readAheadSlot(path: string): Int32Array {
  let slot = slots.get(path);
  if (!slot) slots.set(path, slot = new Int32Array(new SharedArrayBuffer(4)));
  return slot;
}

function readerFile(path: string, slot: Int32Array): number {
  const known = Atomics.load(slot, 0);
  if (known) {
    // The database can be replaced while an old snapshot is still open.
    const opened = fstatSync(known - 1), current = statSync(path);
    if (opened.dev === current.dev && opened.ino === current.ino) return known - 1;
  }
  const file = openSync(path, "r");
  // Simultaneous first reads can each open a file. Keep the first for
  // subsequent workers. Never close any descriptor: on POSIX that would
  // drop this process's SQLite locks, even on other connections.
  Atomics.compareExchange(slot, 0, known, file + 1);
  return file;
}

export function filePages(path: string, size: number, slot = readAheadSlot(path)): FilePages {
  let file: number;
  try {
    advise ??= dlopen("libc.so.6", { posix_fadvise: { args: ["i32", "i64", "i64", "i32"], returns: "i32" } }).symbols.posix_fadvise;
    file = readerFile(path, slot);
  } catch {
    // The SQLite connection can still read its snapshot after a rename,
    // or on a system without glibc. Only the extra hints are unavailable.
    return { read: () => false, ask: () => {} };
  }
  return {
    read(page, into) {
      try { return page > 0 && readSync(file, into, 0, size, (page - 1) * size) === size; }
      catch { return false; } // SQLite decides whether it needs this page.
    },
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

/** Stay ahead of one connection reading messages, streaming a whole display, or paging backwards. */
export class ChatReadAhead {
  private pages: RowPages | null = null;
  private roots: number[] = [];
  private displayRoots: number[] = [];
  private partsRoot?: number;
  private blobsRoot?: number;
  private aliasesRoot?: number;
  /** Display entries from this one on have been asked for, and how many come next. */
  private entries = { id: "", from: 0, step: 0 };
  private id = "";
  /** Every row before this one has been asked for. */
  private asked = 0;
  private read = 0;

  constructor(
    private readonly db: Database,
    private readonly path: string,
    private readonly slot?: Int32Array,
    private readonly laneFull?: () => boolean,
  ) {}

  /** One allowance for both prompts and sent messages in an id lookup. */
  messageHints(id: string): ((sequences: number[]) => boolean) | undefined {
    if (process.platform !== "linux") return;
    let budget = 128 * 1024 * 1024;
    return sequences => {
      if (!budget || !sequences.length) return false;
      try {
        this.open();
        budget = this.pages!.askPrompts(this.roots[0]!, sequences.map(sequence => [id, sequence]), budget);
      } catch { budget = 0; } // File replaced or unavailable. SQLite still gives the answer.
      return budget > 0;
    };
  }

  /** Follow the exact lookup's cursor, one batch ahead. */
  promptScan(id: string, before: number, reverse = false, hints = this.messageHints(id)): ((sequence: number) => void) | undefined {
    if (!hints || before <= 2 * STEP_ROWS) return;
    let through = reverse ? Infinity : 0;
    return sequence => {
      if (reverse ? sequence > through : sequence < through) return;
      through = reverse ? -1 : Infinity;
      try {
        const rows = this.db.query<{ sequence: number }, [string, number, number]>(`
          SELECT sequence FROM messages INDEXED BY messages_page_idx
          WHERE conversation_id=? AND is_real_user=1 AND sequence>? AND sequence<?
          ORDER BY sequence ${reverse ? "DESC" : "ASC"} LIMIT 128
        `).all(id, reverse ? -1 : sequence, reverse ? sequence : before);
        const keys = rows.map(row => row.sequence);
        if (hints(reverse ? keys.reverse() : keys) && rows.length === 128) through = rows.at(-1)!.sequence;
      } catch { /* The covering index is only a hint. */ }
    };
  }

  /** The writer will scan this prefix once for the checkpoint receipt. */
  checkpoint(id: string, floor: number): void {
    if (process.platform !== "linux" || floor < STEP_ROWS) return;
    this.open();
    // Allow at most 128 MiB per checkpoint, including the separate 8 MiB
    // replay index walk. A short prefix also limits the gaps we bridge.
    const budget = Math.min(120 * 1024 * 1024, floor * 16 * 1024);
    this.pages!.askIndex(this.roots[0]!, [id, 0], [id, floor - 1], budget);
  }

  /** Short loads still count the replay rows and the users before the prompt. */
  countBefore(id: string, sequence: number, kind: "replay" | "user", budget?: number): void {
    if (process.platform !== "linux" || sequence < STEP_ROWS) return;
    const user = kind === "user";
    const root = this.db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name=?")
      .get(user ? "messages_page_idx" : "messages_replay_idx")?.rootpage;
    if (!root) return;
    this.open();
    if (user) this.pages!.askIndex(root, [id, 1, 0], [id, 1, sequence - 1], budget);
    else this.pages!.askIndex(root, [id, 0], [id, sequence - 1], budget);
  }

  /** The reader is about to read these rows. */
  messages(id: string, from: number, to: number, last: number): void {
    if (process.platform !== "linux") return;
    if (id !== this.id || from !== this.read) { this.id = id; this.asked = from; }
    this.read = to;
    // A cold tree walk blocks this worker. On a full lane, stay one
    // 128-row loader turn ahead. Splitting chats that already fit in
    // a single walk costs more than it saves.
    const step = last > STEP_ROWS && this.laneFull?.() ? 128 : STEP_ROWS;
    while (this.asked < last && this.asked < to + step) {
      const end = Math.min(last, this.asked + step);
      this.open();
      for (const root of this.roots) this.pages!.ask(root, [id, this.asked], [id, end - 1]);
      if (this.aliasesRoot && this.blobsRoot) this.copiedBodies(id, this.asked, end - 1);
      this.asked = end;
    }
  }

  /** The copy's own trees lack the overflow of shared images and tool
   * results. Its aliases may still be in the WAL. Take at most one
   * nearby batch of owner rows from this read's snapshot. */
  private copiedBodies(id: string, first: number, last: number): void {
    const aliases = this.db.query<{ sequence: number; owner: string; bytes: number }, [string, number, number, number]>(`
      SELECT owner_message_sequence AS sequence, owner_conversation_id AS owner, payload_bytes AS bytes
      FROM message_blob_aliases WHERE conversation_id=? AND message_sequence BETWEEN ? AND ? LIMIT ?
    `).all(id, first, last, STEP_ROWS);
    // Small results usually fit on the leaf. They don't warrant another walk.
    const keys: Array<[string, number]> = [];
    for (const row of aliases) {
      if (row.bytes < 1024 || (keys.length && keys[0]![0] !== row.owner)) continue;
      keys.push([row.owner, row.sequence]);
    }
    if (!keys.length) return;
    keys.sort((a, b) => a[1] - b[1]);
    const from = keys[0]!, to = keys.at(-1)!;
    if (to[1] - from[1] < STEP_ROWS) this.pages!.ask(this.blobsRoot!, from, to, keys);
  }

  /** A few point reads usually cost less than walking the tree again.
   * But on a cold lookup even one result needs every sibling in the
   * same message for verification. Leave scattered selections alone. */
  toolResults(id: string, rows: readonly { message_sequence: number }[], cold = false): void {
    if (process.platform !== "linux" || !rows.length || rows.length > STEP_ROWS) return;
    if (rows.length < 16 && (!cold || rows.some(row => row.message_sequence !== rows[0]!.message_sequence))) return;
    const sequences = rows.map(row => row.message_sequence).sort((a, b) => a - b);
    if (sequences.at(-1)! - sequences[0]! >= STEP_ROWS) return;
    this.open();
    if (!this.blobsRoot) return;
    const owner = this.toolResultOwner(id, sequences);
    const keys = sequences.map(sequence => [owner, sequence] as const);
    this.pages!.ask(this.blobsRoot, keys[0]!, keys.at(-1)!, keys);
  }

  /** A copy normally points to the same rows in one other chat. Keep
   * the hint to a single tree walk and exactly the requested sequences. */
  private toolResultOwner(id: string, sequences: number[]): string {
    if (!this.aliasesRoot) return id;
    const aliases = this.db.query<{ sequence: number; owner: string }, [string, number, number, number]>(`
      SELECT message_sequence AS sequence, owner_conversation_id AS owner
      FROM message_blob_aliases
      WHERE conversation_id=? AND kind='tool_result' AND message_sequence BETWEEN ? AND ?
        AND owner_message_sequence=message_sequence
      LIMIT ?
    `).all(id, sequences[0]!, sequences.at(-1)!, STEP_ROWS);
    const owner = aliases[0]?.owner;
    if (!owner) return id;
    const seen = new Set<number>();
    for (const alias of aliases) if (alias.owner === owner) seen.add(alias.sequence);
    return sequences.every(sequence => seen.has(sequence)) ? owner : id;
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

  /** A whole display streams forward. Ask in bounded batches as it is consumed. */
  entryForward(id: string, index: number, total: number): void {
    if (index < total && index % STEP_ROWS === 0) this.askDisplayEntries(id, index, Math.min(index + STEP_ROWS, total));
  }

  /** Ctrl+O can ask for hidden work from hundreds of entries, newest first.
   * Leave single turns to displayParts and wide gaps to SQLite. */
  displayBlocks(id: string, { ranges, maxBytes }: DisplayBlocksRequest): void {
    if (process.platform !== "linux") return;
    const entries = new Set<number>();
    for (const range of ranges) {
      entries.add(range.entry);
      // Estimate a few hundred bytes per reply, even for tiny folded calls.
      if (entries.size >= maxBytes / 256) break;
    }
    if (entries.size < 8) return;
    const ids = [...entries].sort((a, b) => a - b);
    if (ids.at(-1)! - ids[0]! > Math.min(2048, 16 * ids.length)) return;
    this.open();
    const keys = ids.map(index => [id, 0, index] as const);
    const first = keys[0]!, last = keys.at(-1)!;
    this.pages!.ask(this.displayRoots[0]!, first, last, keys, Math.min(MAX_RUN, ids.length * 2));
    this.pages!.askIndex(this.displayRoots[1]!, first, last);
  }

  /** The reader will use every part of this entry or a batch of a long block range. */
  displayParts(id: string, pinned: number, index: number, folded: boolean, batch?: { from: number; count: number }): void {
    if (process.platform !== "linux") return;
    this.open();
    if (!this.partsRoot) return;
    const ids = this.db.query<{ rowid: number }, [string, number, number, number, number]>(
      "SELECT rowid FROM display_parts WHERE conversation_id=? AND pinned=? AND entry_index=? AND part>=? ORDER BY part LIMIT ?",
    ).all(id, pinned, index, batch?.from ?? 0, batch?.count ?? -1);
    // A range can end early (the next part might be enormous). Limit all
    // its speculative overflow to what we'd ask for a single long row.
    if (ids.length > 1) this.pages!.askDisplayParts(this.partsRoot, ids.map(row => row.rowid).sort((a, b) => a - b), folded, batch ? MAX_RUN : Infinity);
  }

  private askEntries(): void {
    const { id, from: before, step } = this.entries, from = Math.max(0, before - step);
    if (before === 0) return;
    this.askDisplayEntries(id, from, before);
    this.entries = { id, from, step: step * 2 };
  }

  private askDisplayEntries(id: string, from: number, before: number): void {
    if (process.platform !== "linux") return;
    this.open();
    for (const root of this.displayRoots) this.pages!.ask(root, [id, 0, from], [id, 0, before - 1]);
  }

  private open(): void {
    if (this.pages) return;
    const size = this.db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    this.pages = new RowPages(filePages(this.path, size, this.slot), size);
    const rootsOf = (names: string[]) => names.flatMap(name =>
      this.db.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_master WHERE name=?").get(name)?.rootpage ?? []);
    this.roots = rootsOf(["messages", "message_integrity"]);
    this.blobsRoot = rootsOf(["message_blobs"])[0];
    if (this.blobsRoot) this.roots.push(this.blobsRoot);
    this.aliasesRoot = rootsOf(["message_blob_aliases"])[0];
    if (this.aliasesRoot) this.roots.push(this.aliasesRoot);
    this.partsRoot = rootsOf(["display_parts"])[0];
    this.displayRoots = rootsOf(["display_entries", "display_integrity", "sqlite_autoindex_display_parts_1"]);
  }
}
