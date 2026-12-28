# SQLite Conversation Store Design

Status: approved implementation design, 2026-08-01

## Repository boundary

The daemon keeps its existing `Conversation` domain model and IPC payloads. Storage
is selected at the `persistence.ts` boundary:

- `json-persistence.ts` is the compatibility/import/rollback adapter.
- `sqlite-conversation-store.ts` is the normalized canonical repository.
- `persistence.ts` is a narrow backend facade. Production defaults to SQLite;
  tests may explicitly select JSON to preserve migration compatibility coverage.

The repository owns lifecycle, summaries, conversations, messages, folders,
unread state, queue state, undo/redo, BTW state, paging, import/export, backup,
and integrity operations. Streaming blocks, process/task catalogs, live leases, and
subscriber state remain ephemeral.

## Connection and transaction model

One daemon process owns `<dataDir>/exocortex.sqlite3`. A commit waits for the
disk, so the daemon's main thread makes none: its connection is read-only, and
one worker (`conversation-writer-worker.ts`) has the connection that writes.
The main thread's side of it is `conversation-writer.ts`, and
`writer-conversation-store.ts` is the store the daemon uses on top.

- **Order.** Writes are stored strictly in the order they were sent. Those that
  wait together share a commit; one that is refused undoes only itself.
- **Conversation saves are posted.** `chat-writes.ts` compares the conversation
  with what was last sent and makes one plain value of the difference, which
  the worker checks and applies. The caller goes on at once, so a save says
  nothing about being stored: whoever promises that awaits
  `convStore.saved(id)`. A turn does so before it acknowledges a prompt, before
  every model request and before it is reported as ended (`message_complete`).
  After that it waits for no save: a client may send the next prompt at once,
  so what changes later (a goal's count, unread) is only posted.
- **So are the writes nobody reads back**: folders, unread marks, the queue,
  settings waiting for a conversation's next save, a rename, pin or move, and
  the undo step each of those adds. Adding to the queue is the exception to
  "nobody waits": `add` in `message-queue.ts`, the one way in, resolves once
  the entry is stored, and only then is its sender told and do clients see it.
  A turn may take it before that; what the turn saves is stored behind it.
- **So is deleting.** The conversation is gone from memory, and for clients, at
  once. Its workspace moves to the trash only when that is stored, so one that
  comes back after a crash still has its files. An app hears that its
  conversation is deleted once it is.
- **A clone is awaited**: nothing blocks, and clients hear of it once it is stored.
  A large one goes [in slices](#copying-a-large-conversation).
- **Every other write blocks** until the worker has stored it, behind all that
  was posted before: restoring, taking an undo step, undoing a prompt.
- **Reads see every write made before them.** A read of something with a write
  under way blocks until that is stored; commands that open or page a
  conversation await its save first. Such waits of 50 ms or more are logged
  (`sqlite: waited 120 ms: save: popUndoEntry`).
- **A new conversation reads nothing** on the main thread. Its ID is checked
  against the live list and the IDs in the trash, which are read with that list
  and kept in memory. No write checks it again: a save under the ID of a deleted
  conversation would bring that one back. An ID stays taken until the delete
  that frees it is stored.
- **A refused save** leaves the conversation in memory, where it cannot be
  evicted, tells its clients, and is tried again with growing pauses up to a
  minute. A prompt or queued message that could not be stored is taken out of
  the transcript again: its sender is told, a queued one stays queued.
- **Another posted write that is refused** is sent again with growing pauses, by
  its newest value where a newer one replaces it, and in any case before the
  next write that blocks. A conversation that is loaded meanwhile takes the
  rename or move that could not be stored, and is saved with it. A message that could not be added to the queue is not:
  its sender is told.
- **A lost worker** is replaced. Each save raises `storage_generation` by one,
  so the stored value tells which of the saves under way were still committed;
  the others count as refused.
- **State files** that say something is over whose result a conversation has
  (Chrono sleeps, notifications) go through `disk-queue.ts`, which writes them
  only after the database writes made before them.
- **Stopping** stores everything sent, tries what was refused three more times,
  and then closes the database. Unlike before, a daemon that is killed can lose
  saves that nobody had awaited yet: at most what changed in the last commit's
  time.

`diagnostics.inlineSaves: true` in the config, read at start, makes the main
thread write through one connection of its own instead, as other programs that
open the store (scripts, tests, migration) do. JSON storage is never affected.

The setting is there to go back with a restart while the writer is new (live
since Dec 23 2026). It can go once all of this holds:

- The writer has been in daily use for at least three days and several restarts
  on Linux and on macOS, where it checkpoints itself, without the setting being
  needed.
- In those days' `exocortex.log`, on both, there is no `sqlite: the writer
  stopped`, no `not saved`, and no `was refused, trying again` without a known
  cause that has been dealt with.
- Nobody has found a lost, doubled or reordered message, and
  `PRAGMA quick_check` on a backup from each machine made after those days says
  `ok`.
- What `sqlite: waited N ms` still names is understood: no wait there is a
  reason to want the old way back.

Then remove `inlineSaves` from `shared/src/config.ts` and `main.ts`, its case in
`daemon-start.test.ts` and `INLINE=1` from perfbench. The store's own way of
writing stays: the worker, scripts, tests and the migration use it.
Remove `wholeChatLoads` with it, if nobody had to set it: it turns off the
[short loads of Claude chats](../async-conversation-loading.md#the-recent-part-of-a-claude-chat).

On Dec 28 2026 Linux had passed: 33 starts in five days, none of those lines in
the log since Dec 24, `quick_check` ok. macOS had not: the Mac in daily use has
run Linux since Dec 25, so the writer that checkpoints itself had at most two days
there, and no test starts it that way. Both settings stay until macOS has had its
three days.

Connection policy:

- `journal_mode=WAL`
- `synchronous=NORMAL`
- `foreign_keys=ON`
- `busy_timeout=5000`
- checkpoints in a worker beside the writer (`wal-checkpointer.ts`), plus an
  explicit truncate checkpoint on clean close/backup. SQLite up to 3.51.2, which
  macOS has, can corrupt the database when one connection checkpoints while
  another writes: there the writer checkpoints itself, when it is idle
- no access times on the database, its log and the log's index (`chattr +A`, on
  Linux, by the writer when it opens): with relatime the first read after each
  commit would wait for the file system's journal
- all schema migrations and multi-row mutations use transactions

SQLite serializes writes. Repository reads return newly deserialized immutable
snapshots from a committed database state; callers then own the returned mutable
`Conversation` object until the next save. Each durable conversation mutation
increments `storage_generation`. Overlay/unwind operations compare the expected
loaded generation before committing.

Only SQLite opens the database's files in the daemon process. Closing any other
descriptor of them drops SQLite's own locks (POSIX locks belong to the process),
and another program could then delete the log in use. Tools that open a path a
model chose call `refuseLiveDatabase` first (`daemon/src/live-database.ts`).

## Copying a large conversation

All writes go through one writer, so a copy of a large conversation that is one
write keeps every other save waiting, up to half a minute for the largest. One
with more than 400 messages or 2 MB to copy is therefore stored in slices
(`copy-in-slices.ts`; smaller ones are still one write).

- **Reading.** A worker reads the source in one read transaction, so the copy is
  the source as it was when copying began, and builds all rows of the copy in
  memory (`conversation-copy.ts`). A compacted conversation's copy, which starts
  at the last compaction, is made in a database in memory first.
- **Storing.** The rows go to the writer in pieces of at most 100 rows and 256 K
  characters (a longer row goes alone), each a transaction of its own, and other
  saves are stored in between. When the log grows faster than it is brought into
  the database, copying pauses, because a full log holds every write up.
- **Hidden until its last step.** Until then the conversation's row has
  `deleted_at` set and `store_metadata` has a `copying:<id>` key, which keeps it
  out of `deletedIds()` as well. The last transaction removes both and adds the
  undo step.
- **Large content is shared** with the source through `message_blob_aliases`,
  not stored again. Each time the writer checks that the source's message is
  still the one that was read and finds who has its blob now. If the message was
  taken back or trimmed, the copy is thrown away and made again; if the source is
  deleted for good, there is no copy. Messages added meanwhile are not in it.
- **An interrupted copy** is removed at once if it failed, and shortly after the
  next start if the daemon stopped; that too goes a little at a time.
- **No parent checks.** `PRAGMA foreign_keys` is off for the transactions that
  store a copy's rows. Finding a parent row by its key makes SQLite read the long
  rows next to it, which was most of the time a copy took. The rows come from a
  database where the checks held.

## Message identity and append behavior

A message is identified by `(conversation_id, sequence)`, where `sequence` is a
zero-based, gap-free position in canonical history. Sequence values are stable
for append and metadata changes. Transcript cuts delete a suffix; trim operations
may resequence only inside their transaction.

Message fields are separate columns (`role`, content, metadata, provider data,
context attribution, and checkpoint), so attribution updates never rewrite a
large content value. Full message content is selected only for provider replay,
export, a requested page, or a requested tool output.

The repository remembers the persisted object references for each loaded
conversation. An ordinary append inserts only the suffix and updates scalar
metadata. Explicit transcript mutations force comparison/replacement from their
first changed message. This makes append I/O proportional to new content rather
than the historical transcript bytes.

## Concurrent transcript writers

The orchestrator's turn merge retains messages appended by other subsystems while a
provider stream is active. SQLite still receives one ordered canonical history at
each flush; ephemeral streaming mirrors are merged for display but are not
independently persisted.

Transcripts from the retired realtime-call feature keep their stored
`metadata.kind` (`realtime_transcript`, `realtime_call_status`) and provenance in
`metadata_json`; they load as ordinary messages, and the status markers stay
excluded from the summary's user-visible message count.

## Display paging

`display_entries` is a transactionally maintained, disposable index inside the
same database—not a second canonical file tree. It contains compact display
entries, user-turn ordinals, and canonical entry ordinals. Tool-result bodies are
omitted and images older than the recent-image window are stripped at read time.

On append, only the display suffix beginning at the last affected real user turn
is rebuilt. Destructive edits rebuild the affected suffix or, where identity is
uncertain, the whole projection. Page queries locate user-turn bounds with an
index and select only overlapping rows. Provider replay always reads `messages`,
never `display_entries`.

## Active context

The active provider replay is stored in `active_contexts` as one versioned JSON
payload plus its indexed cursor/hash/window metadata. It is validated against
canonical message prefixes after deserialization. User checkpoint references
remain message fields. Invalid checkpoints are discarded exactly as in the JSON
adapter and force full canonical replay.

## Large content policy

Schema v6 keeps ordinary text and content-block structure in `messages.content_json`
but moves tool-result bodies and image base64 into `message_blobs`. The compact
message row retains an empty placeholder; full loads reconstruct the original value
from blob rows. `tool_outputs` keeps only lookup identity, so payload bytes are not
duplicated. Summary, sidebar, page, and ordinary message queries select no blob
column. Composite foreign keys cascade blob deletion from canonical messages, and
content hashes make integrity/diagnostic reporting possible. No base64 or raw tool
output is indexed by FTS.

## Generation and faults

Every save, unwind, delete, restore, queue snapshot, and stack mutation runs in a
transaction. Conversation saves update metadata, changed message rows, tool
output rows, display rows, active context, and generation in one commit.
Transactions either return success after commit or throw; what a caller does
with either is under "Connection and transaction model". SQLite's rollback journal/WAL semantics supply crash atomicity;
tests inject failures inside transactions and reopen the database.

## Schema migration policy

`schema_migrations(version, name, applied_at)` records each migration. Startup
runs missing migrations in order inside transactions and refuses a database with
a version newer than the binary supports. A failed migration rolls back and the
daemon exits with the database and legacy JSON untouched.

## Backup, restore, and integrity

The repository exposes:

- `PRAGMA quick_check` and full foreign-key checks
- checkpoint plus SQLite online backup to a new file
- restore validation into a new file (never overwrite an open database)
- normalized JSON export for one conversation or the full instance, including
  soft-deleted conversations and ordered undo/redo history

Backups and exports use temporary destinations followed by atomic rename where
the filesystem permits it.

## Backend/cutover state

The backend is one explicit value:

- `json`: compatibility and baseline testing
- `sqlite`: canonical production reads/writes; auto-import legacy JSON only when
  the database has no completed import

There is no ambiguous per-call mix of canonical backends. Import is resumable and
idempotent. It treats live and soft-deleted JSON conversations as distinct source
states, preserves deleted message rows plus ordered undo/redo stacks, and refuses a
source ID found in both directories rather than choosing nondeterministically. A
trash-only corpus still imports and can be undone after cutover. Legacy JSON is
read-only once SQLite is canonical and remains the rollback snapshot until a
separately approved cleanup. Full normalized export recreates the same live/trash
layout so rollback retains delete undo.

The approved repository design deliberately uses an instance-level direct cutover
rather than dual writes. A JSON-first/SQLite-second shadow mutation cannot be atomic
across the filesystem and SQLite and would introduce its own durable retry log and
split-brain recovery protocol. Instead, the fixture verifier proves parity before
cutover, SQLite transactions become the only acknowledged writes, and backup plus
normalized JSON export provide current rollback snapshots.

## Windows/Bun compatibility

The design uses `bun:sqlite`, SQL supported by SQLite, path helpers from shared,
and no Unix locking assumptions. WAL may leave `-wal`/`-shm` files beside the
database. Backup/restore closes or checkpoints explicitly rather than copying a
live trio with filesystem-specific semantics. The short Unix-socket fallback for
deep linked-worktree paths changes only IPC transport location; `dataDir()` and the
canonical database path remain instance-namespaced and unchanged.
