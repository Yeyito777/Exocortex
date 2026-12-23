# Short load for long Claude Code chats (design, not built)

Claude Code keeps its own session, so a normal turn sends only what follows the
last recorded session point (`planClaudePrompt`). The daemon still loads the
whole transcript of such a chat: Claude Code compacts its session itself, so our
own checkpoint, where loading starts, never advances. See
[asynchronous loading](async-conversation-loading.md) for how compacted chats load.

**Build it only if** a cold load of the biggest live chat still freezes the
daemon for more than 50 ms, or the Claude Code chats with more than 2,000 messages
after their checkpoint together hold more than about 300 MB, measured once saves
are off the main thread and adoption is cheaper.

## What stays loaded

The newest messages from a stored **load point** on, plus what compacted chats
keep for the part before it: message and user counts, and system instructions.

- A load point is a row in its own table: position, history count, hash, those
  counts, a checksum. It is written at the end of a turn, about every 2,000
  messages, always at the end of the chat at that moment.
- A load starts at the newest point with at least 500 messages and a usable
  session point after it. Otherwise it goes one point back, or loads everything.
- An existing chat needs one more full load to get its first point.
- Claude Code chats only. App chats without a saved session never load short.

## What reads the rest

- **Lost session or changed folder:** the load worker reads the older messages for
  that one prompt. The loaded chat is not replaced, so it works mid-turn too.
- **Switch to another provider:** the next turn reads everything before it builds
  its input.
- **Unwind:** a target in the loaded part works as now. For an older one the whole
  chat is loaded before anything is stopped or cut. Points past the cut are
  deleted in the same transaction.
- **Changing an old message or the instructions:** full load; the points after that
  position are deleted.
- **Search and scrolling:** unchanged, they read SQLite.
- **Copying a chat** copies everything. Today a `sparse` window also means "the
  older part was replaced by a summary", and copying, unwind and replay rely on
  that. The two must be separate kinds in the type, so each such place chooses.

## Hash proofs

The chain continues from the load point's hash, as from a compaction. Points are
placed only at the end of the chat and older ones are kept, so a full load gets
the same hashes by passing through them in order. A point placed further back
would clash with hashes already stored after it.

## How a wrong guess is noticed

The model must never silently receive less than the full load would send.

1. The provider gets the recent messages plus a way to read the earlier ones, not a
   plain list. Without a session point in the recent part it has to read them.
2. The worker checks in the same read that positions have no gap, counts add up and
   the last session point is inside the loaded part.
3. Before each send from a short load, SQL counts the messages after the session
   point, separately from the loader. On a difference: log an error, load
   everything, build the prompt again, and keep that chat on full loads.

## Tests

Over all fixture chats, the prompt from a short load equals the one from a full load
byte for byte: normal turn, lost session, changed folder, provider switch, unwind on
both sides of the point, a restart mid-turn.
