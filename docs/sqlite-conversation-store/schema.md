# SQLite Conversation Schema

Canonical database: `<dataDir>/exocortex.sqlite3`

Current schema version: **16**

## Lifecycle tables

- `schema_migrations(version, name, applied_at)` — ordered transactional schema
  migrations; future versions are rejected.
- `store_metadata(key, value, updated_at)` — canonical-backend and resumable
  import state, and `copying:<id>` for each copy of a conversation under way.
- `import_sources(conversation_id, source_size, source_mtime_ms,
  source_generation, source_sha256, imported_at)` — stable legacy-source identity.

## Canonical conversation tables

### `conversations`

One live or soft-deleted row per conversation. It stores provider/model/effort,
fast mode, timestamps, context total, marked/pinned/order/folder/title, goal,
subagent identity/depth, inert historical `tool_policy_json`,
`storage_generation`, summary message counts, compact display count, and
`deleted_at`.

Schema 10 adds `ultrafast_mode` (0/1, default 0), preserving the existing
`fast_mode` boolean column and all old selections. The domain/IPC `fastMode`
setting is `false` (standard), `true` (Fast), or `"ultrafast"`. Summaries, display
pages, exports, queues, and clones preserve this distinction.

`folder_id` intentionally has no foreign key. A soft-deleted conversation must
retain its historical folder membership while its folder is temporarily absent
from the live tree but recoverable from the undo stack. The domain layer validates
folder IDs when projecting live summaries.

### `messages`

One row per `(conversation_id, sequence)`, `WITHOUT ROWID`. Fields are split so
small attribution/checkpoint changes do not rewrite large content:

- role and compact `content_json`
- metadata, provider data, context-token attribution, and user checkpoint JSON
- explicit `has_*` bits preserving the semantic distinction between an absent
  optional property and a present JSON `null` (schema v2)
- indexed real-user/replay-history flags
- byte size, content hash, and normalized message hash

`conversations.message_count` is derived with domain semantics rather than raw row
count. In particular, model-hidden call status rows left by the retired realtime-call
feature (`realtime_call_status`) remain canonical and auditable while being excluded
from that summary count.

`content_json` contains ordinary text and block structure. Large tool-result bodies
and image base64 are replaced by empty placeholders and stored in `message_blobs`.
A full load joins those blobs and reconstructs the exact original message before it
leaves the repository.

`messages` cascades when a conversation is permanently removed. Normal user
operations use soft delete, so rows remain available for instant restore.

### `active_contexts`

One optional row per conversation with indexed replay/window/hash cursors and the
complete versioned provider replay payload. Loads validate it against canonical
message prefixes before use.

## Transactional derived tables

- `display_entries(conversation_id, pinned, entry_index, user_index, type,
  payload_json)` — compact page-addressable display rows. An append adds only
  what is new to the open entry; the affected user-turn suffix is rebuilt when the
  new messages may change an earlier entry, and everything after destructive
  edits. Tool output is omitted, and so are pasted images' bytes, which reads take
  from `message_blobs`.
- `display_parts(conversation_id, pinned, entry_index, part, first_block,
  fold_hash, full_hash, fold_json, full_json)` — the blocks of assistant entries
  over 32 KB, cut between tool rounds into parts of about that size (schema v16,
  `display-parts.ts`). Their `display_entries` row keeps only the head and the
  number of blocks. Each part holds its blocks twice, folded as a folded client
  gets them and whole, so an open reads no tool input it leaves out and an append
  rewrites the last part, not the turn. It has row ids, unlike `display_entries`:
  finding a row of a table without them reads whole every row the search passes.
- `display_splits_pending(conversation_id)` — conversations that may still hold
  long entries stored whole before v16. A background pass (`display-splitting.ts`)
  splits them, newest first: a worker reads, the daemon's connection stores.
- `tool_outputs(conversation_id, message_sequence, ordinal, tool_call_id, output,
  is_error)` — direct deferred tool-result identity lookup. As of schema v5 its
  legacy `output` column is intentionally empty; payload bytes are not duplicated.
- `message_blobs(conversation_id, message_sequence, kind, ordinal, payload_json,
  payload_bytes, content_hash)` — separately selected tool-result and image payloads
  introduced in schema v6. Its composite foreign key cascades from `messages`, so
  deleting a message/conversation cannot leave orphan payloads.

These are rebuildable but are committed in the same transaction as message
changes, so readers never observe a projection generation different from
canonical history.

## Sidebar and user-state tables

- `folders` — nested folder metadata/order (self-referencing deferred FK).
- `folder_instructions` — inherited instructions, cascading with folders.
- `unread_conversations` — live unread membership and order timestamp.
- `sidebar_history(stack, position, entry_json)` — ordered `undo` and `redo`
  stacks for all existing sidebar history entry variants.

## Queue, rewind, and BTW

- `queued_messages` — stable ID, target conversation/draft ID, FIFO position,
  timing, source, timestamp, and complete versioned payload.
- `unwind_receipts` — idempotent operation ID, user identity, resulting display
  count, and exact superseded queue IDs. Rewind and queue deletion share a
  transaction in SQLite; legacy tombstone APIs map to this table for compatibility.
- `btw_sessions` and `btw_receipts` — conversation-owned panel state and accepted
  session dedupe. These may load before conversation summaries, so they do not
  use a conversation FK; deletion integration removes them transactionally.

## Critical indexes

- `conversations_live_sidebar_idx`: live folder/pin/order listing
- `conversations_live_updated_idx`: recent/indexed metadata listing
- `conversations_goal_idx`: non-null goal recovery candidates
- `messages_page_idx`: real-user sequence bounds
- `display_user_page_idx`: user-turn cursor to display-entry range
- queue position/target indexes
- undo/redo descending stack index

Schema v4 maintains `conversation_title_fts`, an FTS5 title-only index synchronized
by insert/update/delete triggers. Content/image/tool-output FTS is intentionally
absent; raw tool outputs and base64 are never indexed.

## SQLite configuration

The daemon owns one connection per instance and verifies:

```text
journal_mode = WAL
synchronous = NORMAL
foreign_keys = ON
busy_timeout = 5000 ms
wal_autocheckpoint = 1000 pages (65536 while the checkpoint worker runs)
journal_size_limit = 0 (the log is cut when it starts over: rewriting old pages
                        that left the page cache reads them back from disk first)
```

Checkpoints wait for the disk, so the daemon runs them in `wal-checkpoint-worker.ts`
on a connection of its own: PASSIVE once the log reaches 16 MB, and RESTART, which
holds writers up for the last few frames, once it reaches 64 MB without a gap
between writes. If the worker dies the daemon's connection checkpoints by itself
again until it is back, a minute later; a 256 MB log does the same whatever the
worker is doing. On an SQLite before 3.51.3 (macOS
brings its own, 3.43.2 on macOS 15) they stay on the daemon's connection: there
a checkpoint beside a writer can, rarely, corrupt the database
(https://www.sqlite.org/wal.html#walresetbug).

Clean shutdown—including an instance-local restart—flushes conversations, closes
the connection, and truncates the WAL. Online backup checkpoints, uses
`VACUUM INTO` a new path, and quick-checks the result before
publishing it.

## Migration history

1. Normalized conversation, message, page, folder, queue, undo, unwind, BTW, and
   import schema.
2. Optional-message-field presence bits.
3. Constant-time canonical content-byte totals on conversation rows.
4. Trigger-maintained FTS5 title index.
5. Removal of duplicate tool-output payload bytes from the direct lookup table.
6. Separate message payload rows for tool results and image base64.

Migrations 7 to 15 are described where they are made, in
`SqliteConversationStore`'s `migrate`.

16. Long display entries in parts, with folded copies. The migration only creates
    the two tables and lists the conversations; the background pass does the rest
    while the daemon runs, and a stop at any point loses nothing.

Each migration is transactional. Startup rejects a database whose highest version
is newer than the binary and leaves both SQLite and legacy JSON data untouched on
failure.

### Going back from v16

Messages are the same in v15 and v16; only the display tables differ. With the
daemon stopped, and with a checkout that knows v16:

```bash
bun scripts/dev/sqlite-store-admin.ts backup /path/before-downgrade.sqlite3
bun scripts/dev/sqlite-store-admin.ts downgrade-to-15 --daemon-stopped
```

It writes every display entry whole again, drops `display_parts` and
`display_splits_pending`, and removes migration 16's row; an older daemon then
opens the store. Stopped halfway it is still a v16 store, and can be run again.

## Inspection

Run the instance-aware administration script from the repository root:

```bash
bun scripts/dev/sqlite-store-admin.ts check
bun scripts/dev/sqlite-store-admin.ts diagnostics
bun scripts/dev/sqlite-store-admin.ts --database /explicit/path/exocortex.sqlite3 check
```

Diagnostics report schema/database/WAL sizes, live and soft-deleted rows, message
and blob counts/bytes, display/tool references, queue and undo counts, and import
state without reading transcript text.
