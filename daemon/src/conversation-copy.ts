/**
 * The rows a copy of a conversation consists of, and storing them.
 *
 * A large copy is stored in slices with other saves in between
 * (copy-in-slices.ts). Until the last one it is in the trash without an undo
 * entry, which hides it everywhere, and store_metadata names it: what an
 * interrupted copy left is found there and removed.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { ConversationCloneTarget } from "./conversation-clone";

type Row = SQLQueryBindings[];
export interface CopySlice { table: string; columns: string[]; rows: Row[] }
export interface ChatCopy { slices: CopySlice[]; unsplit: boolean }

/** store_metadata: a copy with this ID is being made. */
export const COPYING_KEY = "copying:";
/** Blobs to share with the source, for message_blob_aliases. */
const SHARED = "shared blobs";
const SHARED_COLUMNS = ["message_sequence", "kind", "ordinal", "payload_bytes", "content_hash", "source_id", "source_sequence", "envelope_hash", "message_hash"];
/** What other saves may have to wait for; a single longer row goes alone. */
const SLICE_ROWS = 100, SLICE_CHARS = 256 * 1024;
const STATEMENT_ROWS = 20;

/** A message whose blobs were to be shared is not the source's any more: its tail was taken back or trimmed since it was read. */
export class CopySourceChangedError extends Error {
  override name = "CopySourceChangedError";
  constructor() { super("The conversation changed while it was copied; try again"); }
}

const columnsOf = (db: Database, table: string) =>
  db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(column => column.name);

function rowsOf(db: Database, table: string, id: string, copyId: string): CopySlice {
  const columns = columnsOf(db, table);
  const rows = db.query(`SELECT * FROM ${table} WHERE conversation_id=?`).values(id) as Row[];
  for (const row of rows) row[0] = copyId;
  return { table, columns, rows };
}

/** Prompts of a copy have identities of their own. They derive from stored content hashes, so nothing of the prompts is parsed. */
function rebindPrompts(db: Database, id: string, entries: CopySlice, hashes: CopySlice, displayHash: (row: DisplayRow) => string): void {
  const users = db.query<{ content_hash: string }, [string]>(
    "SELECT content_hash FROM messages WHERE conversation_id=? AND is_real_user=1 ORDER BY sequence").all(id);
  const at = (slice: CopySlice, name: string) => slice.columns.indexOf(name);
  const [pinned, index, user, type, payload] = ["pinned", "entry_index", "user_index", "type", "payload_json"].map(name => at(entries, name)) as [number, number, number, number, number];
  const hash = at(hashes, "payload_hash");
  const hashRows = new Map(hashes.rows.map(row => [`${row[at(hashes, "pinned")]}:${row[at(hashes, "entry_index")]}`, row]));
  for (const row of entries.rows) {
    if (row[type] !== "user") continue;
    const source = row[pinned] === 0 ? users[row[user] as number] : undefined;
    if (source) row[payload] = db.query<{ json: string }, [string, string]>("SELECT json_set(?, '$.unwindFingerprint', ?) AS json")
      .get(row[payload] as string, `page-v2:${source.content_hash.slice(0, 24)}`)!.json;
    const sealed = hashRows.get(`${row[pinned]}:${row[index]}`);
    if (sealed) sealed[hash] = displayHash({
      pinned: row[pinned] as number, entry_index: row[index] as number, user_index: row[user] as number | null,
      type: row[type] as string, payload_json: row[payload] as string,
    });
  }
}
interface DisplayRow { pinned: number; entry_index: number; user_index: number | null; type: string; payload_json: string }

function chatRow(db: Database, id: string, changes: Record<string, SQLQueryBindings>): CopySlice {
  const row = { ...db.query<Record<string, SQLQueryBindings>, [string]>("SELECT * FROM conversations WHERE id=?").get(id)!, ...changes };
  return { table: "conversations", columns: Object.keys(row), rows: [Object.values(row)] };
}

/** A whole conversation, read in the caller's transaction. */
export function wholeCopy(db: Database, sourceId: string, target: ConversationCloneTarget, displayHash: (row: DisplayRow) => string): ChatCopy {
  const rows = (table: string) => rowsOf(db, table, sourceId, target.id);
  const messages = rows("messages"), entries = rows("display_entries"), hashes = rows("display_integrity");
  rebindPrompts(db, sourceId, entries, hashes, displayHash);
  const shared = db.query(`
    SELECT b.message_sequence, b.kind, b.ordinal, b.payload_bytes, b.content_hash, ?1, b.message_sequence, i.envelope_hash, m.content_hash
    FROM (SELECT conversation_id, message_sequence, kind, ordinal, payload_bytes, content_hash FROM message_blobs WHERE conversation_id=?1
      UNION ALL SELECT conversation_id, message_sequence, kind, ordinal, payload_bytes, content_hash FROM message_blob_aliases WHERE conversation_id=?1) b
    JOIN messages m ON m.conversation_id=b.conversation_id AND m.sequence=b.message_sequence
    LEFT JOIN message_integrity i ON i.conversation_id=b.conversation_id AND i.sequence=b.message_sequence
  `).values(sourceId) as Row[];
  return {
    slices: [
      chatRow(db, sourceId, {
        id: target.id, title: target.title, sort_order: target.sortOrder, created_at: target.createdAt, updated_at: target.updatedAt,
        goal_json: null, subagent_max_depth: null, subagent_policy_json: null, storage_generation: 1,
      }),
      messages, rows("message_integrity"), rows("tool_outputs"), { table: SHARED, columns: SHARED_COLUMNS, rows: shared },
      entries, hashes, rows("display_parts"),
    ],
    unsplit: db.query("SELECT 1 FROM display_splits_pending WHERE conversation_id=?").get(sourceId) !== null,
  };
}

/**
 * A copy that was made in a database of its own. `source` has the conversation
 * it was made from; the copy's messages are that one's last ones, `offset`
 * further down. What is the same there is shared, not stored again.
 */
export function copyMadeApart(db: Database, id: string, source: { db: Database; id: string; offset: number }): ChatCopy {
  const rows = (table: string) => rowsOf(db, table, id, id);
  const shared: CopySlice = { table: SHARED, columns: SHARED_COLUMNS, rows: [] };
  const own: CopySlice = { table: "message_blobs", columns: columnsOf(db, "message_blobs"), rows: [] };
  const blobs = db.query<{ message_sequence: number; kind: string; ordinal: number; payload_bytes: number; content_hash: string; message_hash: string }, [string]>(`
    SELECT b.message_sequence, b.kind, b.ordinal, b.payload_bytes, b.content_hash, m.content_hash AS message_hash
    FROM message_blobs b JOIN messages m ON m.conversation_id=b.conversation_id AND m.sequence=b.message_sequence WHERE b.conversation_id=?`).all(id);
  for (const blob of blobs) {
    const sequence = blob.message_sequence + source.offset;
    const envelope = envelopeOf(source.db, source.id, sequence);
    if (contentHashOf(source.db, source.id, sequence) === blob.message_hash) {
      shared.rows.push([blob.message_sequence, blob.kind, blob.ordinal, blob.payload_bytes, blob.content_hash, source.id, sequence, envelope, blob.message_hash]);
    } else own.rows.push((db.query("SELECT * FROM message_blobs WHERE conversation_id=? AND message_sequence=? AND kind=? AND ordinal=?")
      .values(id, blob.message_sequence, blob.kind, blob.ordinal) as Row[])[0]!);
  }
  return {
    slices: [
      chatRow(db, id, {}), rows("messages"), rows("message_integrity"), rows("tool_outputs"), shared, own,
      rows("display_entries"), rows("display_integrity"), rows("display_parts"), rows("active_contexts"), rows("checkpoint_integrity"),
    ],
    unsplit: false,
  };
}

/** In pieces that can each be stored at once. */
export function* pieces({ slices }: ChatCopy): Generator<CopySlice> {
  for (const { table, columns, rows } of slices) {
    for (let from = 0; from < rows.length;) {
      let end = from, chars = 0;
      while (end < rows.length && end - from < SLICE_ROWS) {
        const size = rows[end]!.reduce<number>((sum, value) => sum + (typeof value === "string" ? value.length : 0), 0);
        if (end > from && chars + size > SLICE_CHARS) break;
        chars += size;
        end++;
      }
      yield { table, columns, rows: rows.slice(from, end) };
      from = end;
    }
  }
}

export function storePiece(db: Database, copyId: string, { table, columns, rows }: CopySlice): void {
  if (table === SHARED) { insert(db, "message_blob_aliases", columnsOf(db, "message_blob_aliases"), rows.map(row => shared(db, copyId, row))); return; }
  insert(db, table, columns, rows);
}

/** Several rows a statement: for each statement SQLite first notes the pages it changes in a temporary file. */
function insert(db: Database, table: string, columns: string[], rows: Row[]): void {
  const row = `(${columns.map(() => "?").join(",")})`;
  for (let from = 0; from < rows.length;) {
    const count = rows.length - from >= STATEMENT_ROWS ? STATEMENT_ROWS : 1;
    db.query(`INSERT INTO ${table}(${columns.join(",")}) VALUES ${Array(count).fill(row).join(",")}`).run(...rows.slice(from, from + count).flat());
    from += count;
  }
}

/**
 * The blob may be another conversation's by now: whoever has it for the source's
 * message. Only small rows are looked at: to find a row by its key SQLite reads
 * the long ones next to it whole, and in `messages` and `message_blobs` those
 * are hundreds of KB.
 */
function shared(db: Database, copyId: string, [sequence, kind, ordinal, bytes, hash, sourceId, sourceSequence, envelope, messageHash]: Row): Row {
  const id = sourceId as string, at = sourceSequence as number;
  // The envelope covers more than the content.
  const same = (envelope !== null && envelopeOf(db, id, at) === envelope) || contentHashOf(db, id, at) === messageHash;
  const key: Row = [id, at, kind!, ordinal!];
  const where = "conversation_id=? AND message_sequence=? AND kind=? AND ordinal=?";
  const owner = !same ? null
    : db.query(`SELECT 1 FROM message_blobs INDEXED BY message_blobs_lookup_idx WHERE ${where}`).get(...key) ? key
      : (db.query(`SELECT owner_conversation_id, owner_message_sequence, owner_kind, owner_ordinal FROM message_blob_aliases WHERE ${where}`).values(...key) as Row[])[0];
  if (!owner) throw new CopySourceChangedError();
  return [copyId, sequence!, kind!, ordinal!, ...owner, bytes!, hash!];
}

const envelopeOf = (db: Database, id: string, sequence: number) => db.query<{ envelope_hash: string }, [string, number]>(
  "SELECT envelope_hash FROM message_integrity WHERE conversation_id=? AND sequence=?").get(id, sequence)?.envelope_hash ?? null;
const contentHashOf = (db: Database, id: string, sequence: number) => db.query<{ content_hash: string }, [string, number]>(
  "SELECT content_hash FROM messages WHERE conversation_id=? AND sequence=?").get(id, sequence)?.content_hash;
