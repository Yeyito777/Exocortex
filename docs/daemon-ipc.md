# Direct daemon commands

For conversation/history/task inspection, new conversations, folders, and other
administration, read `shared/src/protocol.ts`: `Command` and `Event` are the wire
specification. Implementation/validation is in `daemon/src/handler.ts`.

The external `exo` CLI (`external-tools/exo-cli`) already speaks this protocol
for reading conversations (`exo list`, `exo info`, `exo history`), folders and
the other commands in `exo -h`; use it where it has a command.

Send one JSON object per line over the daemon socket (`daemon/src/server.ts`).
Resolve the current instance's endpoint with `socketPath()` from
`shared/src/paths.ts`; do not guess a main-instance or worktree socket path.
Use a unique `reqId`, consume the corresponding response/error, and close the
connection. Broadcasts can arrive between responses. A timeout is not rollback:
inspect state before retrying a mutation.

Programs that use the daemon as a dependency (their own conversations, prompts
and tools) speak the [app API](app-api.md) over this same socket.

For one conversation, `get_conversation_info` takes a `convId` and returns
`conversation_info` with its current metadata, queue, and committed display entry
count excluding pinned instructions. It leaves unread state and subscriptions
alone. Older daemons reply with an unknown command error. For recent history,
`exo history <id> --last N` uses `load_conversation` with `turns` (1–100) and
`peek: true`.

A `load_conversation` without `turns`, from a client without
`history-pagination`, answers with the whole chat, and `load_tool_outputs`
without ids with all its tool output: up to a hundred megabytes on one line. A
worker reads and serializes them (`daemon/src/stored-reads.ts`), and the daemon
writes the line in pieces as the client takes it. Until it ends, that client's
other events wait; no other client's do. A client that takes nothing for 60 s
is disconnected. When the read fails halfway, the line stays incomplete and an
`error` with the request's `reqId` follows on the next.

Common commands include `list_conversations`, `load_conversation`,
`load_conversation_history`, `new_conversation`, `send_message`, `create_folder`, and
`move_sidebar_items`. Read their exact fields in the spec before sending.
`get_image` fetches a bounded preview of a history image (see
[inline images](inline-images.md)); `video_play`, `video_input`,
`video_control` and `video_stop` play an attached video in the client's
terminal (see [video attachments](video-attachments.md)).
Managed task inspection/stopping uses `list_tasks` / `stop_task`; task IDs are
not raw PIDs. Use `abort` for subagent conversations and Chrono cancellation
for schedules: `chrono` lists, creates, or cancels a conversation's schedules.
Never restart the main daemon over IPC or by running `exocortexd restart` from a
turn (the turn would be replayed and restart again); use the native `exo` tool's
`restart` action, which runs after the turn ends.

For an active response, `queue_message` and `update_queued_message` take three
timings. An explicit `steer` interrupts OpenAI generation. Other providers and
automated senders use `next-turn`, which joins at the next tool call or runs
after the response if there is no further call. A `message-end` entry always
waits for the response to finish. An idle conversation can start immediately.

Daybreak uses ordinary model selection: `provider: "openai"` and
`model: "gpt-6-sol-daybreak"`. The account catalog must advertise Blue on
`gpt-6-sol`; custom-model support cannot bypass this check. There is no separate
toggle or IPC flag. Select `gpt-6-sol` for standard access. Internally the alias
sends the base model plus `access_programs.cyber: "daybreak_blue"`, independently
of effort and speed.

`account` with `provider: "anthropic"` lists Claude accounts, or with
`action: "add" | "remove"` and `target` registers or unregisters one (see
[Several Claude accounts](claude-accounts.md)); the reply is an `auth_status`
message. Claude accounts are chosen per conversation, never switched globally.
These actions change how they are chosen, at once and across restarts
([Changing routing](claude-accounts.md#changing-routing)):
`action: "route"` with `mode: "pace" | "order" | "prefer"` (`prefer` names
its account in `target`); `action: "ends"` with `target` and `endsAt` (ISO
8601 with an offset, or `YYYY-MM-DD` for the end of that day; `null` clears);
`action: "pause" | "resume"` with `target`. The reply is the account list
headed by what changed, or an `error`.

`accounts` answers with an `accounts` event carrying an `AccountsSnapshot`, the
structured data behind the TUI's Accounts screen (`/accounts`, `g a`): each
Claude account's sign-in state, plan, its own windows, running turns and the
conversations on it (running or with a warm cache), the combined usage, the
routing policy (with its `mode`) and where new work would go, plus the OpenAI account pool.
`enabled` says whether any account is available to show. `convId` asks for that
conversation's account (`claude.currentConversation`). With `watch: true` the
daemon also pushes `accounts` events without a `reqId` whenever a sign-in,
usage, limit or running turn changes (at most every 250 ms), and refreshes
stale sign-ins and idle usage every minute, until `watch: false` or the
connection closes; it registers no watcher while `enabled` is false. The
answer itself only reports what is already known, so it is immediate.
While Claude goes through [/proxy](provider-proxy.md), `claude` holds the
remote daemon's accounts with `claude.remote` (alias, host, link state);
conversation rows marked `remote` are the remote's own
and cannot be opened here. `claude.proxied` is true only while the remote's
accounts are unknown.

`transcribe_audio` and `generate_image` run a provider call with the
daemon's own OpenAI login and answer `transcription_result` /
`image_generation_result`. The `transcribe` and `image` tools use them, so no
provider credential is ever handed to a tool process, its argv, environment or
command text.

A bootstrap `pong` with `nativeAudio: true` enables the TUI's native audio
mode on GPT-6.3 Astra unless the user has set `/audio off`. A `send_message`, `queue_message` or
`new_conversation.initialMessage` can carry `voiceClips` containing a UUID,
base64 WAV and optional completed transcript per `[voice:UUID]` in the text.
Only submitted clips are saved under the daemon data directory in `voice/`.
Include this directory with backups. The daemon keeps recordings and transcripts
there independently of chat deletion. The UUID keeps typed text and multiple
clips in order without copying the audio into history or changing replay hashes.

A matching `voiceId` on `transcribe_audio` shares the draft's in-flight
transcription with the sent message. Otherwise submission starts transcription.
The sender gets `voice_transcript` with `id` and `text`. Other clients and
cached pages can request it with `get_voice_transcript` and the same `id`.
This display update never starts a turn.

`voiceMessages: true` in the `pong` means clips are accepted for every model,
as PCM or IMA ADPCM WAV (a quarter of the bytes, `shared/src/voice-audio.ts`);
the daemon stores PCM either way. A model without native audio waits for the
transcript. It reads a message that is only a recording as
`[Voice message] <words>`, or with the file's path when it has no words.
History entries list a message's recordings in `metadata.voice` (id, length,
levels for a waveform). `get_voice_clip` with an `id` answers `voice_clip` with
the audio for playback.

For an idle conversation ending in repeated errors, `trim_conversation` with
`mode: "duplicate-errors"` and a positive `count` removes up to that many
earlier copies of the final system error. It stops at a different system
message or an owner prompt. Automated reports, tool rounds and the model's
replay context are preserved.

`reload_store_changes` (`changed`, `removed`: conversation IDs) tells the daemon
that another process committed those conversations to its SQLite store, for
example a backup job replicating from another machine. It reads them and the
folders again, updates clients, and answers `store_changes_reloaded`; a
conversation with work in flight stays as it is and is listed as `skipped`.

`announce_reset` records a weekly-limit reset a provider's staff announced
ahead of time (see [Announced resets](#announced-resets)); from the shell, use
`exo usage announce`.

`provider_proxy` lists, enables or disables [/proxy](provider-proxy.md);
daemons also speak the `provider_proxy_*` link messages to each other over
`exocortexd proxy`.

## Announced resets

`announce_reset` with a `provider` and `landsBy` (ms since the epoch: when
the reset is due to have landed), plus optional `url` (where it was announced)
and `note`, records an announced weekly reset for that provider, replacing any
earlier one; `landsBy: null` clears it; without a `provider` it only lists.
The answer is `announced_resets` with every provider's current announcement.
`landsBy` may be up to 30 days ahead, and no further back than the grace
period below.

The announcement rides on that provider's `usage_update` as
`usage.announcedReset` (`{ landsBy, setAt, url?, note? }`), so clients show it
on the weekly bar: the TUI's Weekly row (and `/tokens`) counts down to
`landsBy` instead of the window's own reset, marked `✶`. It clears itself,
with a new `usage_update`, when the reset lands (the weekly window's end jumps
over 6 hours later while it still had over 30 minutes left, or its usage drops
more than 15 points of the limit) or 6 hours after `landsBy` without one. It persists in the instance's `data/announced-resets.json`.
Through [/proxy](provider-proxy.md), a daemon passes on the remote's
announcement when it has none of its own.

```bash
exo usage announce openai --by 2026-12-20T16:00-08:00 --url https://x.com/…/status/…
exo usage announce openai --clear
exo usage announced            # list
```

## Connecting and the bootstrap

A client declares what it understands with `client_capabilities`, then sends
`ping`. The daemon answers with `pong` and the first screen's state, all of it
kept ready in memory: `tools_available` (providers, auth, tool styles,
conversation defaults), `user_macros`, the last `usage_update` per provider,
`update_status` (capable clients, once known), then the large
`conversations_list`, `queue_updated` and `connectivity_status`. Small events go
first so they never wait behind the list over a slow link.

With `queue-image-reuse`, conversation loads and pushes omit their redundant
queue. The first `queue_updated` carries full attachments. Subsequent snapshots
can list queue entry IDs in `reuseImageIds` when their image bytes match the
preceding snapshot on that socket. The client restores the base64 fields by
index before using the event. A new connection or `list_conversations` starts
with a full snapshot. Removed entries release their cached attachments.

The conversation list is incremental for clients that declare
`sidebar-incremental` and send a `sidebarView` with their capabilities (what
their sidebar draws first: folder view, expanded folders, scroll offset,
terminal rows, the open and cursor conversations). Right after the `pong`
comes a first page: every folder; the conversations on the first
`scrollOffset + rows + max(rows, 40)` rows of that view (the walk mirrors the
TUI's layout, `shared/src/sidebar-first-page.ts`); every conversation showing
activity (streaming, unread, tasks, subagents, background work, queued
messages) and the view's named conversations; plus `folderConversationCounts`.
So the rows on screen, folder counts and badges are exactly what the full list
gives. The bootstrap ends with the rest (`sidebarRest`, folders omitted), from
the same snapshot with nothing that changes the sidebar in between; the
client rebuilds the whole list before anything else uses it. A client that
also sends a sidebar digest gets the digest's delta as the second part (alone,
when it sends no view: a reconnecting TUI already shows its sidebar). The TUI
saves an SSH host's rows for that (`<alias>.sidebar` beside its view cache), so
starting it fetches only what changed; saved rows are never shown before the
daemon's answer confirms them. Search and
scrolling far down use the whole list, which lands ~0.1 s after the first frame
over a 20 Mbit link. A list of more than 500 rows is made and written 500 at
a time, so other clients do not wait for all of it; what is sent to its client
meanwhile follows it.

Requests a client needs on the first screen ride the same write instead of
waiting for the pong: the TUI sends its saved conversation's
`load_conversation` (and `accounts`, which the Accounts screen opens with)
together with the `ping`. Over `/ssh` the reachability probe is that first
write: `client_capabilities` (with a sidebar digest when the TUI already holds
this host's list, else its `sidebarView`), the conversation to reopen, then
the `ping`. Answers that arrive before the probe's `pong` are kept and
delivered once the connection is adopted. With `--ssh` the TUI asks the local
daemon for no bootstrap of its own unless the switch fails. The TUI draws a
remote route once its conversation (or list) and tool styles are in, without
waiting for the whole list. The `exocortexd proxy` at the far end loads only
the stdio bridge (`daemon/src/proxy-main.ts`), and the TUI reuses one SSH
connection per alias ([SSH connection reuse](ssh-connection-reuse.md)). The
proxy exits when stdin, stdout or the daemon socket goes, within about 4 s even
if its client has stopped reading; a closed stderr doesn't stop it.

## Opening a conversation

`load_conversation` answers with `conversation_loaded`: the newest window,
sized to the client's `viewport` (or `turns`). A client that wants the next
older page as well names it in `initialBackfill: { reqId, turns }` (with
`cachedEntryHashes` for a delta, like any history request). The daemon then
follows the loaded event, from the same snapshot, with exactly the
`conversation_history_loaded` that `load_conversation_history` from the
returned cursor would give, as the answer to that `reqId`, and says so with
`initialBackfillReqId` on the loaded event. Without that field (nothing older,
an older daemon, or no requested backfill), the client can ask separately.
Opens of two conversations may be answered in either order; commands for one
conversation take effect in the order sent.
A `ping` sent behind an open gets its `pong` at once, the open's pages next and
the bootstrap after them.

An owner chat opening at the bottom requests two screens in the first page
and skips the speculative older page. Saved scroll positions still request
it. With inline images enabled, the TUI sends `viewport.imageCell` in pixels
so the daemon can count thumbnail rows toward those screens. It counts
the first thumbnail in each visible strip. A short page or a canonical
refresh that lost its older rows triggers paging after layout without
waiting for keyboard or mouse input.

When a saved prompt is still outside the opening window, the TUI names it in
`throughUserIndex` on `load_conversation_history`. The page then reaches back
to that prompt in one answer, whatever its turns and rows, up to 2 MiB; the
client asks again if it stops short of it. Partial-entry cursors still apply.
Older daemons ignore the field and return the usual smaller pages.

The TUI declares `history-chat-ranges` alongside `history-folded-elision`.
In owner Chat, each hidden run of assistant blocks becomes one empty
thinking block with `elided: { entry, block, end, tool? }`. The half-open
range names the original stored blocks. The optional tool flag preserves
the boundary between work and reply text. Visible text and image attachments
stay in the page. Opening, scrolling, watched copies and canonical refreshes
budget these compact entries. Older Chat requests include the viewport so
the daemon counts visible rows across automated prompts.

Ctrl+O requests the missing ranges with `load_display_blocks` and
`folded: true`: what is in view, then what is above it. The resulting Messages view keeps
individual tool inputs and thinking folded. Ctrl+I, detail and search can
request the original blocks directly from either view. A truncated response
leaves references to what is missing. At the bottom, Ctrl+I asks for the last
blocks of such a run and shows them; the rest is an older page.

A client that folds turns outside this mode and declares the
`history-folded-elision` capability gets its folded pages (`viewport.folded`
on the open, its `initialBackfill` and subsequent `history_updated` refreshes, `folded: true` on
`load_conversation_history`) without the work it hides: in each assistant
entry, every tool call and thinking block up to the entry's last tool call
arrives empty (`input: {}`, `summary: ""`, `text: ""`) with
`elided: { entry, block }`, its absolute place in the history. Text and tool
results stay, and so does the last tool call where a running turn may show it
as its newest step: the newest call for a running Chat open, every entry's
for other running folded views,
otherwise only the page's newest assistant entry's (a turn resumed after a
restart continues it). The daemon checks for calls that split a visible reply
across assistant entries of the same turn, including when a sent message
separates them. During a running Chat turn, progress text followed by calls
does not count as a finished split reply. This also applies to earlier work
continued across mid-run reports or a restart. A report timestamped after
the run began continues that run through consecutive reports. The current
step stays available.
Hidden rounds consume bytes but no rendered rows.
Byte budgets count the elided entry, so one page covers
the history the client shows instead of a long turn's tool inputs (a
1,000-call message: one page instead of six). A folded open's row estimate
also leaves out what the TUI folds to nothing: notifications, and in a
top-level conversation the messages its own subagents send it, so a
conversation that delegates (its turns split by many subagent reports) still
opens in one page instead of paging up to the screen's fill. Before showing that
work (Ctrl+I, Ctrl+Shift+I, a search that may land in it) the client fetches it with
`load_display_blocks { ranges: [{ entry, start, end }] }`, answered by
`display_blocks_loaded { ranges: [{ entry, start, blocks }] }` (`truncated`
when the response limit cut it: 2 MB, or a lower `maxBytes`; ask again for
the rest). Ctrl+O shows other messages and only fetches missing calls visible
inside a split reply.
Ctrl+I, Ctrl+Shift+I and search load the hidden work on demand.
Outside chat, after the first paint the TUI prefetches the newest
screen's folded work this way (newest block first, `maxBytes` 32 KB), so
Ctrl+I and Ctrl+Shift+I at the bottom need no round trip. Other clients
(the phone app, older TUIs) are unaffected.

Every page carries `historyRev`, the conversation's history revision when it
was built (see [conversation history cache](ssh-history-cache.md)). A
client with the `history-revisions` capability gets `history_revisions`
(`revs` by conversation id) whenever revisions change, coalesced to at most
one push every 250 ms; `get_history_revisions { convIds }` answers the same
event for the named conversations (unknown and deleted ones left out).
`load_conversation` with `peek: true` returns the same pages without opening
the conversation: no subscription, unread change, prewarm, or streaming and
BTW catch-up. Send it only to daemons that answered `get_history_revisions`;
older ones ignore the flag and open the conversation.

A cold folded Chat open without `history-chat-ranges` can opt into `chatPreview: true`. For work-heavy
windows the daemon sends a smaller `chat_preview` with the same request and
conversation IDs immediately before `conversation_loaded`. Render it only
while that request is current. It carries no history cursor and never
becomes a cache, stream or delta base. The normal answer always follows.
Peeks and scroll restoration continue to use the regular page alone.

With the `history-push` capability, a load with `watch` makes the daemon keep
that copy current: its answer carries `copySeq`, and while the client is not
subscribed to the conversation, `history_push` events update the copy
(changed page entries, a changed AI entry's new blocks in `entryBlocks`, the
live part against the copy's in `blocksBase`, tool output left out), at most
every 500 ms, each naming the `base` copy it applies to. A later load can name
that copy with `baseCopy` instead of `cachedEntryHashes`/`liveBase`; its pages
then come against the daemon's record of it, marked `baseCopy`. Running
rounds' tool output comes from `load_tool_outputs`. See
[conversation history cache](ssh-history-cache.md).

With the `machine-resources` capability, the client gets `machine_resources`
every 2 s while it is connected: the daemon's own machine's CPU %, RAM, GPU %
and VRAM, each null where that machine does not report it
(`daemon/src/machine-resources.ts`). The first is sent while the daemon
handles `client_capabilities`, ahead of any bootstrap event: the last sample,
or one with CPU null and a full one ~200 ms later. A TUI that gets
`tools_available` with none before it knows the daemon predates them. The
daemon samples only while such a client is connected and for 30 s after.
Over `/ssh` they are the remote's; the TUI's resources block shows them.

`resources_breakdown` with `watch: true` opens the resources block's
breakdown: what is using the daemon's machine, grouped by owner
(`daemon/src/resources-breakdown.ts`). The daemon answers with a
`resources_breakdown` event at once (with the `reqId`; memory only, CPU null),
one with CPU ~0.5 s later, then one every 2 s until `watch: false` or the
client disconnects. It reads per-process figures only while some client
watches, in the command worker (`daemon/src/linux-processes.ts`). Groups are Exocortex conversations (the Claude Code relay's unit or
process tree and the shell commands their tools run, named by title), the
daemon itself, systemd units (a dwm-cli nested X environment's units as one),
macOS app bundles, or process names; CPU is a share of the whole machine, so
the groups add up to the block's figure; memory is summed RSS. Older daemons
answer `error`.

With the `scratchpad` capability (and `scratchpadHashes`, the contents it
holds), the client gets the scratchpad contents it lacks: `scratchpads` in the
bootstrap ahead of the conversation list, and `scratchpad_updated` ahead of the
summary whose `scratchpad` hash changed, or on a subscribe. With the
`drawings-shown` capability too, drawings come with `ack: true`, and the client
answers each with `drawings_shown` (`convIds`, one entry per drawing) once it is
on screen; without answers it gets one a second. See
[Scratchpad](scratchpad.md).

`watch_drawings` names the attached `.ansi` drawings a client has on screen,
replacing the ones it named before (a `key` of its own, `id` and `path` from
`ImageRef.drawing`, and the hash it has). Each comes as `attached_drawing`, again whenever its file
changes, and the client answers with its key in `drawings_shown.keys`. Apps
can't use it. See [Inline images](inline-images.md#drawings).

## Sending a prompt exactly once

A `send_message` can be lost with its connection: a daemon restart or a dropped
`/ssh` link between the write and the daemon's answer. With `acceptAck: true`
the daemon answers `ack` (same `reqId`) once the prompt is in the transcript,
and takes a repeat of the same `convId` and `startedAt` as that prompt: it is
acked again (or gets the first copy's refusal), never run twice
(`daemon/src/direct-send.ts`). The TUI client keeps each such send until its
`ack`, its `user_message` echo or an `error`, and sends it again after every
reconnect (`tui/src/client.ts`). An `error` with `reason: "daemon_shutting_down"`
is not a verdict: the next daemon takes the prompt. A switch to another daemon
drops these sends, and their text returns to the prompt.

## Connectivity

One connectivity monitor per daemon decides whether the network is reachable
(see [network outages](network-outages.md)). `connectivity_status` carries
`online`, `offlineSince` and `nextProbeAt`; it is broadcast on every change and
sent after `ping`. A turn waiting for the network sends its subscribers
`connection_wait_status` (`active`, `startedAt`), and `streaming_started`
snapshots carry `connectionWaitStartedAt` for late joiners. Stop it with
`abort` like any turn.

## Instructions

Three scopes add to the system prompt: a conversation's own instructions, its
folder's (and every parent folder's) AGENTS.md text, and the global
instructions every conversation gets. Global is two files layered in order: the
tracked upstream base `config/system.base.md` (read-only over IPC; agents edit
it only when the user explicitly asks) and this install's own gitignored
`config/system.md`. `load_instructions` (`convId`, `folderId`, both optional)
answers `instructions_loaded` with each scope's own text, `null` for a scope
that does not apply; `global` is `config/system.md` alone and `globalBase` the
base (absent from older daemons). `set_system_instructions`, `set_folder_instructions` and
`set_global_instructions` write one scope; empty text clears it. The last takes
an optional `expectedText` and is refused if `config/system.md` changed since it
was read; it never touches the base, and broadcasts `global_instructions_updated`.
`set_system_instructions` on a streaming conversation is accepted too: the text
is persisted as pending, every read (`load_instructions`, the pinned history
entry, the next turn's system prompt) sees it at once, and it is written into
history when the conversation goes idle; the last save wins. The TUI's `/instructions`
picker and editor use these commands. Conversation and folder instructions are
still sent to clients as pinned `system_instructions` history entries; the TUI
does not draw them.

`load_tool_instructions` (`convId`, or a draft's `provider` and `model`)
answers `tool_instructions_loaded` with what that route tells the model about
each tool: `internal` entries carry the schema `description` and the `hint`
(`hintSource`), which goes in the system prompt's `# Internal tools` section,
or under Claude Code into the exocortex MCP server's instructions, one
`### <tool>` section per host tool; `external` entries
carry each manifest's `systemHint` as injected. Every entry names its `source`
file, and `route` says in a sentence how the text reaches the model. It is
built from the same pieces as the request surface, so it never drifts from a
real turn. Each entry also lists `blocks`: the separately stored pieces of its
text, each with an `id`, a `label`, the `text` as the model gets it and the
`source` file it lives in. A built-in tool always has two, labelled
Description and Hint on every route: `daemon/src/tools/text/<tool>.description.md`
and `.hint.md` in the daemon's checkout; an external tool has one, its
manifest's `systemHint`, labelled Hint. Values computed at runtime appear in
those files as `{{repoRoot}}`-style placeholders (manifests keep
`<exocortex-source-dir>`); a tool's own placeholders may expand differently
per provider (chrono's `{{longWaits}}`, remote_bash's `{{proxyAlias}}`).

`save_tool_instructions` (the same route fields, `edits: [{ id, text,
expected }]`, optional `force`) writes edited blocks back. `expected` is the
block's text as loaded; any block that changed since is refused unless
`force`. Every edit is checked first (known id, no control characters, a
non-empty description, a manifest that stays valid JSON with only `systemHint`
changed), so a refused save writes nothing and answers `error`. Placeholders
whose expansion the edit left untouched are written back as placeholders. The
daemon then commits each repository (the Exocortex checkout for built-in
tools, `external-tools/<tool>` for manifests) with `git commit -- <exact
paths>`, pulls with `--rebase --autostash` when the upstream moved, and pushes
(never forced); it answers `tool_instructions_saved` with each saved block's
new `text` and, per repository, the `commit`, whether it was `pushed`, and an
`error` when committing, pulling or pushing failed (the files and any local
commit are kept). Text files are re-read when they change and manifests are
reloaded at once, so the next turn of every conversation uses the new text;
a running Claude Code process restarts on its next turn when its tools' text
changed, as it does for a changed system prompt. `/instructions tools` shows
and edits it; `/instructions conversation|folder|global` (or `c`/`f`/`g`)
open a scope's editor directly.

## User macros

The connected daemon owns `config/macros.json` on its host. After `ping` it
sends `user_macros` with the whole list. `save_user_macro` (`macro`, optional
`create` to refuse replacing one) and `delete_user_macro` (`name`) validate,
write the file atomically, broadcast the new `user_macros` to every client and
send the requester a copy carrying `reqId` and `change`. Clients check names
against their built-in commands and macros before saving; see
[Macros](macros.md).

## New-conversation defaults

The connected daemon owns `defaults.conversation` in its host's config.
Normal `ping` bootstrap includes a small `conversationDefaults` snapshot in
`tools_available`; the TUI caches it for display and `/new`. `/ssh` discards
the old endpoint's cache and adopts the new host's bootstrap.

`set_conversation_defaults` validates and persists a complete selection;
`reset_conversation_defaults` removes the override. Both broadcast
`conversation_defaults` and send a request-correlated confirmation. The TUI's
`/default-model` uses these commands, never local config reads/writes.
Changes do not alter existing conversations or other clients' edited drafts.

The native `exo` tool starts a subagent, messages or reports the status of an
existing conversation, aborts one, or restarts the daemon. A message to a
streaming conversation is an automated entry on the durable queue (as
`queue_message` makes); one to an idle conversation starts its turn at once and
notifies the caller when it ends, like a subagent turn. A new subagent is
filed under `subagents/` unless `args.folder` names another sidebar path (`"/"`
for the top level; missing folders are created) and is titled `args.title` when
given; see [delegation-models.md](delegation-models.md).

Every prompt that is not the owner's keyboard is stored with
`metadata.automation` (kind and `sourceId`), which clients render as automated
with a reason line; untagged user messages are the owner's. The external `exo`
CLI marks its `send_message`/`queue_message` with `delegation: true` and
`sender` (its shell's `EXOCORTEX_PARENT_CONV_ID`): the daemon stores them as
`exo_send` from that conversation (from the notified parent, or no source, when
there is none). A foreground CLI send's reply goes to the CLI only, never also
reported to a parent. Tool
selection and conversation-scoped custom modules are retired; old persisted
policies are retained as opaque historical data for lossless import/export.
Old selection requests receive an explicit error; they have no mutation API,
availability projection, or UI snapshot in the current implementation.
