import { Database } from "bun:sqlite";
import { expect, test as anyTest } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatReadAhead, filePages, RowPages, type FilePages } from "./chat-read-ahead";
import { heldLocks } from "./held-locks-test-helper";

const test = anyTest.skipIf(process.platform !== "linux");
const SIZE = 1024;
/** Every width SQLite stores a whole number in. */
const WIDE = [40_000, 70_000, 9_000_000, 3_000_000_000, 2 ** 40, 2 ** 50];

function withDatabase(run: (db: Database, path: string, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "exo-chat-ahead-")), path = join(dir, "store.sqlite3");
  try {
    using db = new Database(path);
    db.run(`PRAGMA page_size=${SIZE}`);
    db.run("PRAGMA journal_mode=WAL");
    for (const table of ["messages", "message_integrity", "message_blobs"]) {
      db.run(`CREATE TABLE ${table} (id TEXT, sequence INTEGER, body TEXT, PRIMARY KEY (id, sequence)) WITHOUT ROWID`);
    }
    run(db, path, dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Rows of several chats that grew side by side, some of them long. */
function fill(db: Database): void {
  db.transaction(() => {
    for (const sequence of [...Array(1_500).keys(), ...WIDE]) for (const id of ["a", "chat", "chat-2", "z"]) {
      db.run("INSERT INTO messages VALUES (?, ?, ?)", [id, sequence, `<${id} ${sequence}>`.repeat(sequence % 7 === 0 ? 700 : 10)]);
    }
  })();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
}
const rootOf = (db: Database) => db.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name='messages'").get()!.rootpage;

function recorded(bytes: Buffer): { file: FilePages; pages: Set<number> } {
  const pages = new Set<number>();
  return { pages, file: {
    read: (page, into) => page > 0 && page * SIZE <= bytes.length && bytes.copy(into, 0, (page - 1) * SIZE, page * SIZE) === SIZE,
    ask: (page, count) => { for (let i = 0; i < count; i++) pages.add(page + i); },
  } };
}

test("the pages asked for are all that a range is read from, and few others", () => withDatabase((db, path, dir) => {
  fill(db);
  const root = rootOf(db), bytes = readFileSync(path), copy = join(dir, "copy.sqlite3");
  const all = db.query<{ pageno: number; path: string; pagetype: string }, []>("SELECT pageno, path, pagetype FROM dbstat WHERE name='messages' ORDER BY path").all();
  const of = "FROM messages WHERE id=? AND sequence BETWEEN ? AND ? ORDER BY sequence";
  for (const [id, from, to] of [["chat", 0, 2 ** 50], ["chat", 300, 420], ["chat", 1_499, 2 ** 40], ["chat", 9_000_000, 9_000_000], ["a", 0, 0], ["z", 1_000, 2 ** 52]] as const) {
    const { file, pages } = recorded(bytes);
    expect(new RowPages(file, SIZE).ask(root, [id, from], [id, to])).toBe(pages.size);
    // The rest of each long row of the range, taken to follow its first page (it nearly always does).
    const rest = new Set<number>();
    for (const { pageno, path } of all.filter(page => page.path.endsWith("+000000"))) {
      const text = bytes.toString("latin1", (pageno - 1) * SIZE + 4, pageno * SIZE); // After the next page's number.
      const [, owner, sequence] = /<([\w-]+) (\d+)>/.exec(text)!;
      if (owner !== id || +sequence! < from || +sequence! > to) continue;
      const count = all.filter(page => page.path.startsWith(path.slice(0, -6)) && page.pagetype === "overflow").length;
      for (let i = 0; i < count; i++) rest.add(pageno + i);
    }
    const tree = new Set(all.filter(page => page.pagetype !== "overflow").map(page => page.pageno));
    expect([...pages].filter(page => !tree.has(page) || rest.has(page)).sort()).toEqual([...rest].sort());
    // A copy without the others that hold rows. (Of long ones SQLite also reads those it passes on its way.)
    const others = [...tree].filter(page => page !== root && !pages.has(page));
    copyFileSync(path, copy);
    const left = Buffer.from(bytes);
    for (const page of others) left.fill(0, (page - 1) * SIZE, page * SIZE);
    writeFileSync(copy, left);
    using reader = new Database(copy, { readonly: true });
    const rows = db.query<{ body: string }, [string, number, number]>(`SELECT * ${of}`).all(id, from, to);
    expect(rows.length).toBeGreaterThan(0);
    expect(reader.query(`SELECT * ${of}`).all(id, from, to)).toEqual(rows);
    // What the rows fill, half of it again, and the way down on both sides.
    expect(pages.size).toBeLessThan(rows.reduce((sum, row) => sum + row.body.length + 40, 0) / SIZE * 1.5 + 12);
  }
  const { file, pages } = recorded(bytes);
  new RowPages(file, SIZE).ask(root, ["missing", 0], ["missing", 9]);
  expect(pages.size).toBeLessThan(6);
}));

for (const [kind, count, length] of [["leaf", 1_000, 120], ["overflow", 128, 1_800]] as const) {
  test(`adjacent message ${kind} pages share read-ahead requests`, () => withDatabase((db, path) => {
    const insert = db.prepare("INSERT INTO messages VALUES ('chat', ?, ?)");
    db.transaction(() => {
      for (let i = 0; i < count; i++) insert.run(i, "x".repeat(length));
    })();
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const { file, pages } = recorded(readFileSync(path));
    let calls = 0;
    const ask = file.ask;
    file.ask = (page, count) => { calls++; ask(page, count); };
    const root = rootOf(db);
    new RowPages(file, SIZE).ask(root, ["chat", 0], ["chat", count - 1]);
    const rows = db.query<{ pageno: number }, [number]>(
      "SELECT pageno FROM dbstat WHERE name='messages' AND pageno!=?",
    ).all(root);
    expect(pages).toEqual(new Set(rows.map(row => row.pageno)));
    expect(calls).toBeLessThan(100);
  }));
}

test("prompt hints skip distant leaves and charge only the remaining budget", () => withDatabase((db, path) => {
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<3999)
    INSERT INTO messages SELECT 'chat', i, zeroblob(100) FROM seq`);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path), root = rootOf(db);
  const keys = Array.from({ length: 15 }, (_, i) => ["chat", 250 * i] as const);
  const { file, pages } = recorded(bytes);
  const budget = SIZE * 100;
  const remaining = new RowPages(file, SIZE).askPrompts(root, keys, budget);
  expect(remaining).toBe(budget - pages.size * SIZE);
  const leaves = db.query<{ pageno: number }, []>("SELECT pageno FROM dbstat WHERE name='messages' AND pagetype='leaf'").all();
  expect(leaves.filter(row => pages.has(row.pageno))).toHaveLength(keys.length);
  for (const key of keys) {
    const point = recorded(bytes);
    new RowPages(point.file, SIZE).ask(root, key, key);
    expect(leaves.some(row => pages.has(row.pageno) && point.pages.has(row.pageno))).toBe(true);
  }
  const limited = recorded(bytes);
  expect(new RowPages(limited.file, SIZE).askPrompts(root, keys, SIZE * 3)).toBe(0);
  expect(limited.pages.size).toBe(3);
}));

test("checkpoint hints cover the message leaves and stop at the byte limit", () => withDatabase((db, path) => {
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<999)
    INSERT INTO messages SELECT 'chat', i, zeroblob(1100) FROM seq`);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path), root = rootOf(db);
  const { file, pages } = recorded(bytes);
  new RowPages(file, SIZE).askIndex(root, ["chat", 0], ["chat", 999], bytes.length * 4);
  const leaves = db.query<{ pageno: number }, []>("SELECT pageno FROM dbstat WHERE name='messages' AND pagetype='leaf'").all();
  expect(leaves.length).toBeGreaterThan(10);
  expect(leaves.every(row => pages.has(row.pageno))).toBe(true);
  let asked = 0;
  file.ask = (_, count) => { asked += count; };
  new RowPages(file, SIZE).askIndex(root, ["chat", 0], ["chat", 999], SIZE * 11);
  expect(asked).toBe(11);
}));

test("a short load asks only for the index ranges counted before its prompt", () => withDatabase((db, path, dir) => {
  db.run("CREATE TABLE flags (id TEXT, sequence INTEGER, user INTEGER, replay INTEGER)");
  db.run("CREATE INDEX messages_page_idx ON flags(id,user,sequence)");
  db.run("CREATE INDEX messages_replay_idx ON flags(id,sequence) WHERE replay=1");
  const insert = db.prepare("INSERT INTO flags VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    for (const id of ["a", "chat", "z"]) {
      for (let i = 0; i < 8_000; i++) insert.run(id, i, Number(i % 5 === 0), Number(i % 3 !== 0));
    }
  })();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path), ahead = new ChatReadAhead(db, path);
  for (const kind of ["user", "replay"] as const) {
    const name = kind === "user" ? "messages_page_idx" : "messages_replay_idx";
    const rows = db.query<{ pageno: number; pagetype: string; path: string }, [string]>(
      "SELECT pageno,pagetype,path FROM dbstat WHERE name=?",
    ).all(name);
    const { file, pages } = recorded(bytes);
    const ask = RowPages.prototype.askIndex;
    let reads = 0;
    const read = file.read;
    file.read = (number, into) => { reads++; return read(number, into); };
    RowPages.prototype.askIndex = (...args) => ask.call(new RowPages(file, SIZE), ...args);
    try { ahead.countBefore("chat", 4_000, kind); }
    finally { RowPages.prototype.askIndex = ask; }
    expect(reads).toBeLessThanOrEqual(rows.filter(row => row.pagetype === "internal").length + 1);
    expect(pages.size).toBeGreaterThan(5);
    expect(pages.size).toBeLessThan(rows.length / 3);
    const left = Buffer.from(bytes), copy = join(dir, kind + ".sqlite3");
    for (const { pageno, path } of rows) if (path !== "/" && !pages.has(pageno)) left.fill(0, (pageno - 1) * SIZE, pageno * SIZE);
    writeFileSync(copy, left);
    using reader = new Database(copy, { readonly: true });
    const count = `SELECT COUNT(*) FROM flags INDEXED BY ${name} WHERE id='chat' AND ${kind}=1 AND sequence<4000`;
    expect(reader.query(count).get()).toEqual(db.query(count).get());
  }
}));

test("asking for tool results leaves unrelated message overflow alone", () => withDatabase((db, path) => {
  const insert = db.prepare("INSERT INTO message_blobs VALUES ('chat', ?, ?)");
  for (let i = 0; i < 32; i++) insert.run(i, (i % 2 ? "x" : "y").repeat(4_000));
  db.run(`CREATE TABLE message_blob_aliases AS
    SELECT 'copy' AS conversation_id, sequence AS message_sequence, 'tool_result' AS kind,
           id AS owner_conversation_id, sequence AS owner_message_sequence FROM message_blobs`);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path);
  const { file, pages } = recorded(bytes);
  const ahead = new ChatReadAhead(db, path), ask = RowPages.prototype.ask;
  const rows = Array.from({ length: 16 }, (_, i) => ({ message_sequence: 30 - 2 * i }));
  RowPages.prototype.ask = (...args) => ask.call(new RowPages(file, SIZE), ...args);
  try {
    ahead.toolResults("chat", rows.slice(0, 2));
    ahead.toolResults("chat", [...rows, { message_sequence: 10_000 }]);
    ahead.toolResults("chat", rows.slice(0, 2), true);
    expect(pages.size).toBe(0);
    // Even a single selected result requires the whole verified message.
    const one = rows.slice(0, 1);
    ahead.toolResults("chat", one, true);
    const selected = new Set(pages);
    expect(selected.size).toBeGreaterThan(0);
    pages.clear();
    ahead.toolResults("copy", [...one, ...one], true);
    expect(pages).toEqual(selected);
    pages.clear();
    ahead.toolResults("chat", rows);
    const direct = new Set(pages);
    expect(selected.size).toBeLessThan(direct.size);
    pages.clear();
    ahead.toolResults("copy", rows);
    expect(pages).toEqual(direct);
    // The alias changed in the WAL. We cannot use the same range of
    // the owner anymore, even if all the other sequences still line up.
    db.run("UPDATE message_blob_aliases SET owner_message_sequence=3 WHERE message_sequence=2");
    pages.clear();
    ahead.toolResults("copy", rows);
    expect(pages.size).toBeLessThan(direct.size);
    pages.clear();
    ahead.toolResults("chat", rows);
  } finally { RowPages.prototype.ask = ask; }
  const overflow = db.query<{ pageno: number }, []>(
    "SELECT pageno FROM dbstat WHERE name='message_blobs' AND path LIKE '%+000000'",
  ).all();
  expect(overflow).toHaveLength(32);
  for (const { pageno } of overflow) {
    const payload = (pageno - 1) * SIZE + 4;
    expect(pages.has(pageno)).toBe(bytes[payload] === "y".charCodeAt(0));
  }
}));

test("a new copy in the WAL reads ahead only the large bodies its rows point to", () => withDatabase((db, path) => {
  db.run(`CREATE TABLE message_blob_aliases (
    conversation_id TEXT, message_sequence INTEGER, owner_conversation_id TEXT,
    owner_message_sequence INTEGER, payload_bytes INTEGER,
    PRIMARY KEY (conversation_id, message_sequence)
  ) WITHOUT ROWID`);
  for (let i = 0; i < 8; i++) {
    db.run("INSERT INTO message_blobs VALUES ('owner', ?, ?)", [i, (i === 3 || i === 6 ? "y" : "x").repeat(4_000)]);
  }
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = readFileSync(path);
  const { file, pages } = recorded(bytes);
  db.run(`INSERT INTO message_blob_aliases VALUES
    ('copy', 0, 'owner', 6, 4000), ('copy', 1, 'owner', 3, 4000), ('copy', 2, 'owner', 7, 4000)`);
  const ahead = new ChatReadAhead(db, path), ask = RowPages.prototype.ask;
  RowPages.prototype.ask = (...args) => ask.call(new RowPages(file, SIZE), ...args);
  try { ahead.messages("copy", 0, 2, 2); } finally { RowPages.prototype.ask = ask; }
  const overflow = db.query<{ pageno: number }, []>(
    "SELECT pageno FROM dbstat WHERE name='message_blobs' AND path LIKE '%+000000'",
  ).all();
  expect(overflow).toHaveLength(8);
  for (const { pageno } of overflow) {
    expect(pages.has(pageno)).toBe(bytes[(pageno - 1) * SIZE + 4] === "y".charCodeAt(0));
  }
}));

test("pages that hold something else by now do no harm", () => {
  let seed = 1;
  const random = () => (seed = seed * 48_271 % 2_147_483_647);
  for (let round = 0; round < 300; round++) {
    const bytes = Buffer.from(Array.from({ length: 16 * SIZE }, random));
    // Pages that claim to be of an index, with few enough entries to be looked at.
    for (let page = 0; page < 16; page++) { bytes[page * SIZE] = random() % 2 ? 0x02 : 0x0a; bytes.writeUInt16BE(random() % 8, page * SIZE + 3); bytes.writeUInt32BE(random() % 20, page * SIZE + 8); }
    const rows = new RowPages(recorded(bytes).file, SIZE);
    rows.ask(1, ["chat", 0], ["chat", 2 ** 50]);
    for (let page = 0; page < 16; page++) bytes[page * SIZE] = random() % 2 ? 0x05 : 0x0d;
    rows.askDisplayParts(1, [0, 1, ...WIDE], round % 2 === 0);
    rows.askRowidTable(1);
  }
});

test("stays ahead of a reader, starts over with another, and leaves this process its locks", () => withDatabase((db, path) => {
  fill(db);
  let full = false;
  const ahead = new ChatReadAhead(db, path, undefined, () => full), asked: string[] = [];
  const ask = RowPages.prototype.ask;
  RowPages.prototype.ask = function (root, from, to) { if (root === rootOf(db)) asked.push(`${from.join(" ")}-${to[1]}`); return ask.call(this, root, from, to); };
  try {
    ahead.messages("chat", 0, 128, 1_500);
    expect(asked.splice(0)).toEqual(["chat 0-511", "chat 512-1023"]);
    ahead.messages("chat", 128, 256, 1_500);
    expect(asked).toEqual([]);
    ahead.messages("chat", 256, 640, 1_500);
    expect(asked.splice(0)).toEqual(["chat 1024-1499"]);
    ahead.messages("chat", 640, 1_500, 1_500);
    expect(asked).toEqual([]);
    ahead.messages("z", 1_400, 1_500, 1_500);
    ahead.messages("chat", 1_400, 1_500, 1_500);
    expect(asked.splice(0)).toEqual(["z 1400-1499", "chat 1400-1499"]);
    // Smaller reads while the lane is full. No gaps or re-reading
    // when another load finishes or arrives midway through this one.
    full = true;
    ahead.messages("chat", 0, 128, 1_500);
    expect(asked.splice(0)).toEqual(["chat 0-127", "chat 128-255"]);
    ahead.messages("chat", 128, 256, 1_500);
    expect(asked.splice(0)).toEqual(["chat 256-383"]);
    full = false;
    ahead.messages("chat", 256, 384, 1_500);
    expect(asked.splice(0)).toEqual(["chat 384-895"]);
    full = true;
    ahead.messages("chat", 384, 512, 1_500);
    expect(asked).toEqual([]);
    ahead.messages("z", 0, 128, 400);
    expect(asked).toEqual(["z 0-399"]);
  } finally { RowPages.prototype.ask = ask; }
  expect(heldLocks([path])).toHaveLength(1);
}));

test("a replacement database and an earlier copy each keep their own pages", () => withDatabase((db, path, dir) => {
  const snapshot = join(dir, "snapshot"), copy = join(dir, "copy");
  db.run("PRAGMA user_version=7");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  copyFileSync(path, snapshot);
  copyFileSync(path, copy);
  const first = filePages(snapshot, SIZE), earlier = filePages(copy, SIZE);
  db.run("PRAGMA user_version=9");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  copyFileSync(path, snapshot + ".new");
  renameSync(snapshot + ".new", snapshot);
  const version = (pages: FilePages) => {
    const page = Buffer.alloc(SIZE);
    expect(pages.read(1, page)).toBe(true);
    return page.readUInt32BE(60); // SQLite header's user_version
  };
  expect(version(filePages(snapshot, SIZE))).toBe(9);
  expect(version(first)).toBe(7);
  expect(version(earlier)).toBe(7);
  expect(version(filePages(copy, SIZE))).toBe(7);
}));

test("stays ahead of a page that goes back through the display", () => withDatabase((db, path) => {
  db.run("CREATE TABLE display_entries (id TEXT, pinned INTEGER, entry_index INTEGER, body TEXT, PRIMARY KEY (id, pinned, entry_index)) WITHOUT ROWID");
  const ahead = new ChatReadAhead(db, path), asked: string[] = [];
  const ask = RowPages.prototype.ask;
  RowPages.prototype.ask = function (_root, from, to) { asked.push(`${from.join(" ")}-${to[2]}`); return 0; };
  const read = (from: number, to: number) => { for (let index = from; index >= to; index--) ahead.entry(index); return asked.splice(0); };
  try {
    ahead.entriesBack("chat", 299);
    expect(asked.splice(0)).toEqual(["chat 0 268-299"]);
    expect(read(299, 284)).toEqual([]);
    expect(read(283, 236)).toEqual(["chat 0 204-267"]);
    expect(read(235, 200)).toEqual(["chat 0 76-203"]);
    expect(read(199, 0)).toEqual(["chat 0 0-75"]);
    // A page of another chat, and one that ends before the first entry.
    ahead.entriesBack("z", 3);
    expect(asked.splice(0)).toEqual(["z 0 0-3"]);
    ahead.entriesBack("z", -1);
    expect(read(3, 0)).toEqual([]);
    for (let i = 0; i <= 1_200; i++) ahead.entryForward("chat", i, 1_200);
    expect(asked.splice(0)).toEqual(["chat 0 0-511", "chat 0 512-1023", "chat 0 1024-1199"]);
  } finally { RowPages.prototype.ask = ask; }
}));

test("folded turns fetch the table pages and folded overflow, skipping unrelated rows and full inputs", () => withDatabase((db, path, dir) => {
  db.run(`CREATE TABLE display_parts (
    conversation_id TEXT, pinned INTEGER, entry_index INTEGER, part INTEGER, fold_json TEXT, full_json TEXT,
    PRIMARY KEY (conversation_id, pinned, entry_index, part))`);
  const insert = db.query("INSERT INTO display_parts VALUES (?, 0, 1, ?, ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < 256; i++) {
      // Interleaved rowids. The larger columns span several overflow pages.
      for (const id of ["chat", "other"]) insert.run(id, i, `${id}-${i} ` + "字".repeat(i % 2 ? 500 : 30), "x".repeat(8_000));
    }
  })();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");

  const bytes = readFileSync(path);
  const { file, pages } = recorded(bytes);
  const read = RowPages.prototype.askDisplayParts;
  RowPages.prototype.askDisplayParts = (root, ids, folded) => {
    expect(ids).toHaveLength(256);
    read.call(new RowPages(file, SIZE), root, ids, folded);
  };
  try {
    new ChatReadAhead(db, path).displayParts("chat", 0, 1, true);
  } finally { RowPages.prototype.askDisplayParts = read; }
  expect(pages.size).toBeGreaterThan(128);
  expect(pages.size).toBeLessThan(256 * 4);

  // Leave only the pages asked for, plus the table's root page.
  const copy = join(dir, "folded.sqlite3");
  const left = Buffer.from(bytes);
  const parts = db.query<{ pageno: number }, []>("SELECT pageno FROM dbstat WHERE name='display_parts' AND path<>'/'").all();
  for (const { pageno } of parts) if (!pages.has(pageno)) left.fill(0, (pageno - 1) * SIZE, pageno * SIZE);
  writeFileSync(copy, left);
  using reader = new Database(copy, { readonly: true });
  const get = reader.query("SELECT fold_json FROM display_parts WHERE rowid=?");
  const rows = db.query<{ rowid: number; fold_json: string }, []>("SELECT rowid, fold_json FROM display_parts WHERE conversation_id='chat'").all();
  for (const { rowid, fold_json } of rows) expect(get.get(rowid)).toEqual({ fold_json });

  // If a requested range ends early, its speculation is bounded across
  // the whole batch, even if every part has more overflow than the cap.
  const ids = rows.map(row => row.rowid).sort((a, b) => a - b).slice(0, 32);
  const root = db.query<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE name='display_parts'").get()!.rootpage;
  const limited = recorded(bytes), tree = recorded(bytes);
  new RowPages(limited.file, SIZE).askDisplayParts(root, ids, false, 5);
  new RowPages(tree.file, SIZE).askDisplayParts(root, ids, false, 0);
  expect(limited.pages.size - tree.pages.size).toBe(5);
}));
