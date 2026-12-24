# App API: the daemon as a dependency

A program in any language can start a conversation on the user's own
Exocortex daemon with its own system prompt, model, tools (a chosen subset of
the built-ins plus tools the app runs itself), working directory and lifetime,
send prompts, stream or await the replies, and answer its own tool calls. It
uses the one daemon already running on the machine, with the user's logins and
Claude accounts. Ordinary (TUI) conversations are unaffected.

The wire protocol below is the contract; `shared/src/protocol.ts` (`Command`,
`Event`) and `shared/src/app-api.ts` hold its exact types and limits. The
daemon side lives in `daemon/src/app-api.ts` (lifetimes, owners, turn
results), `app-registry.ts` (records), `app-tools.ts` (tool vocabulary and app
tool calls) and `app-workspaces.ts` (directories and session files).

## Connecting

**Is the daemon there?** Run `exocortexd doctor --json`. When `exocortexd` is
not on PATH, or the report's `ok` is false, show the user what is missing (the
report's `problems` carry the fixing command; for no install at all, the
one-line installer from the README). Never install anything yourself.

**Socket.** Connect to `$EXOCORTEX_SOCKET` when it is set (every shell
Exocortex starts has it), else to the path `exocortexd socket` prints. It is a
Unix domain socket; Windows is not supported by the app API yet.

**Framing.** UTF-8, one JSON object per line (`\n`), both ways. Every command
has a string `type`; give the ones you want answered a `reqId` of your own
(unique per connection). Answers carry that `reqId`; other events arrive in
between and have none. Ignore event types and fields you do not know: the
daemon adds new ones. A line that is not JSON is answered
`{"type":"error","message":"Invalid JSON"}`; a failed request is answered
`{"type":"error","reqId":…,"message":…}` (with `convId` when it names one).

**Bootstrap.** Declare the connection an app client before anything else:

```json
{"type":"client_capabilities","reqId":"1","capabilities":["turn-catchup"],"app":{"name":"myapp","version":"0.3.0"}}
```

```json
{"type":"app_welcome","reqId":"1","appApiVersion":1,"app":"myapp","instance":"main","pid":4242,
 "session":"Qm4…","reconnectGraceMs":120000,"resumed":false,"conversations":[],"turnCatchup":true}
```

`session` is the connection's session token: keep it, and send it back as
`app.session` whenever you reconnect (see "Sessions, reconnecting and
restarts"). `app.reconnectGraceMs` (0 to 24 h) asks for a reconnect grace of
your own; the default is the daemon's (`appApi.reconnectGraceMs` in
`config/config.json`, 2 minutes). A daemon from before sessions sends none of
these four fields. The `turn-catchup` capability asks for turn catch-ups
(see "Catching up with a turn"); `turnCatchup: true` says the daemon sends
them (an older one leaves it out and ignores the capability).

Refuse to go on if `appApiVersion` is one your client does not support (this
document is version 1), telling the user to update. A daemon from before the
app API does not answer at all: treat no `app_welcome` within a few seconds as
"Exocortex is too old for this app; update it".

An app name matches `^[a-z0-9][a-z0-9-]{0,39}$`. An app connection gets only
the answers to its own requests and the events of conversations it owns or
subscribes to, plus `daemon_shutdown`; never the TUI's sidebar lists, usage
bars or other conversations' events. `ping` answers only `pong`.

## Lifetimes

`lifetime` on create:

| lifetime | stored | in the sidebar | survives a daemon restart | ends |
|---|---|---|---|---|
| `saved` (default for `new_conversation`) | conversation store | yes, folder `apps/<app>/` | yes (a running turn is replayed) | when deleted |
| `temporary` | conversation store | no | yes (a running turn is replayed) | `idleTtlMs` after its last activity (default 1 h, at most 30 days), deleted for good |
| `ephemeral` (default for `app_run`) | memory only | no | a graceful restart: yes (handed over, a running turn is replayed); a crash: no | its owner's session ends (`end_app_session`, or no reconnect within the grace), it is deleted, or the daemon stops or crashes |

- Activity is any command naming the conversation and the end of each turn.
  A running turn, or one waiting on an app tool call, never expires. Expiry is
  checked every minute and at startup.
- Ephemeral conversations are never written: not to the conversation store,
  the queue file, pending instructions, the image store (images sent, queued
  or previewed), the live-turns journal or the Claude account file (and they
  cannot be unwound, a durable rewrite). The one exception is a graceful
  restart, which hands them (history, queued messages, instructions saved
  mid-turn, Claude account) to the next daemon in a file only the user can read
  (`<tmp>/exocortex-apps-<uid>-<instance>/handoff.json`, mode 0600) that the
  next daemon reads and deletes as it starts; `appApi.ephemeralSurvivesRestart:
  false` turns that off (they then end with the daemon, as before). Their default working directory is a temporary directory
  (`<tmp>/exocortex-apps-<uid>-<instance>/<convId>`) removed when they end;
  their Claude Code process keeps no session files (`persistSession: false`)
  and stays running between turns instead. What a crashed daemon left behind
  (directories, Claude Code projects for them) is swept at the next start.
  The daemon log names the conversation id and app, never its content.
- Temporary and ephemeral conversations are hidden: never in the conversation
  list, sidebar updates, search, folder counts, unread state, the queue panel,
  the Accounts screen or any TUI event. They can still be opened by id
  (`load_conversation`, `exo info`/`history`), and `list_app_conversations`
  lists them.
- Saved app conversations are filed under `apps/<app>/` (created when needed;
  `apps` starts muted). No app conversation is ever marked unread, notifies,
  or costs a title model call: its title is `title` from the create request,
  else the first line of its first prompt, truncated to 80 characters.
- Deleting an app conversation deletes it for good: no trash, no undo. Only a
  working directory the daemon created is removed (and Claude Code's session
  files for its turns); an app-supplied `cwd` is never moved, trashed or
  deleted.
- What makes a conversation an app's (app, lifetime, system prompt, tools,
  cwd, last turn result) is kept for saved and temporary ones in
  `app-conversations.json` beside the conversation store, so ordinary
  conversations are stored exactly as before. A system prompt or tool list
  that several conversations share is in it once. A conversation is created
  only once its record is stored.

## System prompt

`system: { text?: string, base?: "none" | "agent" | "full" }`, default base
`none` (at most 1 MB of text).

| base | Anthropic (Claude Code) | Other providers |
|---|---|---|
| `none` | Custom system prompt: `text`. No `claude_code` preset, `settingSources: []` (no CLAUDE.md, user settings, hooks), auto-memory off, no skills, no MCP servers but the app's and Exocortex's. The daemon's own safety hooks stay. | Exactly `text`. |
| `agent` | Claude Code's `claude_code` preset with `text` appended; otherwise as `none`. | Exocortex's environment header (identity, working directory, date, platform, conversation id), the selected built-in tools' hints, then `text`. |
| `full` | Exactly an ordinary conversation's prompt, with `text` as the conversation's instructions. | Same. |

With `full`, Claude Code's auto-memory works as in any conversation, so it
may keep memories of an ephemeral one; use `none` or `agent` when nothing may
stay on disk.

`none` and `agent` never carry the global instructions (`config/system*.md`),
external tool hints, CLAUDE.md or memories; this was checked on the real
requests to both providers. Claude Code itself always puts one line before
any system prompt ("You are a Claude agent, built on Anthropic's Claude Agent
SDK.") and adds a reminder naming the signed-in account's email to the first
message; neither can be turned off from outside Claude Code.

Notices: an app conversation is told about the user's machines (the
`client_bash` and `remote_bash` notices: which of them is connected, which one
the user last wrote from) only when it has those tools, i.e. with
`tools.builtin: "all"`. It never gets the `[info]` notice of other agents in
its folder. A goal notice comes only with a goal, which apps cannot set.

## Working directory

`cwd`: an existing absolute directory. Tools run there instead of a
conversation workspace. The daemon never creates, moves or deletes it; a turn
whose `cwd` has gone answers an error. Without it, a saved or temporary
conversation gets the usual per-conversation workspace, and an ephemeral one a
temporary directory. `conversation_created.app` reports `cwd` or the
daemon's `workspace`.

## Sandbox

By default tools run as the user, unconfined: a `bash` or `write` call can
change any file the user can. `sandbox` confines them to the working
directory:

```json
"sandbox": {"writable":["/home/me/.cache/myapp"],"readOnly":["reference","existing"],"readable":["/home/me/sdk"],"hidden":["/srv/keys"],"network":false}
```

| field | default | meaning |
|---|---|---|
| `writable` | `[]` | More directories the tools may write besides the working directory, which always is. Everything else is read-only. |
| `readOnly` | `[]` | Paths inside writable ones that stay read-only (e.g. a reference tree in the working directory). |
| `readable` | `[]` | More paths the tools may read inside the user's private directories (below). |
| `hidden` | `[]` | Paths the tools may not read at all, wherever they are. |
| `network` | `false` | For shell commands: `false` no network, `true` any host, or a list of domains (`"api.example.com"`, `"*.example.com"`; Claude models only). |

Paths are absolute or relative to the working directory; symlinks are
resolved (each list holds at most 64 entries). `"sandbox": true` is the
defaults: write only in the working directory, no network.

**Private directories.** The tools cannot read the user's private
directories either: the home directory (and other users' homes), the system
temp directories (`/tmp`, `/var/tmp`, `$TMPDIR`), the runtime directory
(`$XDG_RUNTIME_DIR`) and other drives' mount points (`/mnt`, `/media`,
`/run/media`, `/srv`). In them they read only:

- the working directory and the `writable`, `readOnly` and `readable` paths;
- toolchains: `~/.gradle/caches`, `~/.gradle/wrapper/dists`,
  `~/.gradle/jdks`, `~/.m2/repository`, `~/.jdks`, `~/.sdkman/candidates`,
  `~/.local/lib` (Python packages) and `~/Library/Java/JavaVirtualMachines`,
  where they exist;
- Claude Code's project directory for the working directory (long tool
  output it saves for the model to read);
- the conversation's own temporary directory.

The most specific path decides (a `hidden` path inside the working directory
stays unreadable; a `readable` path inside a `hidden` one is ignored). System
directories (`/usr`, `/etc`, `/opt`…) stay readable, so compilers and
interpreters installed there run as usual.

**Temporary directory.** Each sandboxed conversation has a private
temporary directory of its own (mode 0700, in the system temp directory,
named after the conversation), never the one every Claude Code process of
the user shares: Claude Code's `CLAUDE_CODE_TMPDIR` (on other providers
its `claude-<uid>` subdirectory), so shell commands' `$TMPDIR` and
background tasks' output files are in it, and nothing another conversation
writes or reads. It is removed when the conversation is
deleted (and at startup, for conversations that are gone). `/tmp` itself is
an empty scratch space for each command.

- **Enforcement (Claude models).** `bash` runs in Claude Code's OS sandbox
  (bubblewrap on Linux, Seatbelt on macOS) built from these paths, with
  `allowUnsandboxedCommands: false`, so the model cannot ask its way out;
  where the sandbox cannot start (no `bwrap`), the turn fails rather than run
  unconfined. Its own temporary directory (`$TMPDIR`) stays writable; the
  daemon's socket and other Unix sockets are not reachable; network goes only
  through Claude Code's proxy to the allowed domains. `read`, `write`,
  `edit`, `glob` and `grep` are checked against the same paths before they
  run and refused with a message the model sees (a `grep` or `glob` whose
  search covers a path it cannot read is refused too; search a narrower
  directory).
- **Enforcement (OpenAI and the other API providers), Linux.** Here the
  daemon runs the tools itself. Every shell command (`exec_command` and
  `write_stdin` on OpenAI, `bash` elsewhere) runs under bubblewrap built from
  the same paths: the system read-only; each private directory and `hidden`
  directory an empty read-only directory (a `hidden` file reads as empty),
  `/tmp` and `/var/tmp` an empty scratch directory for that command; the
  working directory, `writable`, `readOnly`, `readable` and toolchain paths
  bound back with the access their rules give, the most specific path
  deciding. `$TMPDIR` is the conversation's own temporary directory. A
  seccomp filter refuses every Unix socket (the daemon's socket, D-Bus, a
  socket in the working directory) and io_uring; `network: false` gives the
  command a network namespace of its own with nothing in it, `true` the
  host's network. It runs in a PID namespace of its own (no other process,
  nor its `/proc` environment, is visible) without Exocortex's
  `EXOCORTEX_*` variables. Without `bwrap` the command is refused, never run
  unconfined. `read`, `view_image`, `apply_patch` (or `write`/`edit`),
  `glob` and `grep` are checked before they run, with the same rules and
  messages as on Claude models; in a sandbox `glob` and `grep` cannot
  `follow_symlinks` or use `sudo`.
- **What it does not cover.** `web_fetch` and `web_search` are not network
  sandboxed (leave them out for no network). Your own app tools run in your
  program and are yours to confine.
- **Refused at create:** `tools.builtin: "all"`, `exo` (its subagents would
  run unconfined) and `chrono` (its command wakes would); Gemini (the
  Antigravity CLI runs its own tools); on the other non-Claude providers, a
  list of `network` domains and any machine but Linux with `bwrap` (macOS
  Seatbelt is not used for them yet). A sandboxed conversation cannot be
  switched to a provider that would refuse it.
- The sandbox is kept with the conversation and reported in
  `AppConversationInfo.sandbox`. On Claude models it is applied when a
  Claude Code process starts, so it holds for the conversation's whole life
  (elsewhere, on every tool call); a process started
  by an older daemon (before private directories and the private temporary
  directory) is replaced at the conversation's next turn.

## Tools

`tools: { builtin?: string[] | "all", app?: AppToolDef[] }`, default none of
either. A conversation with no tools still runs as a conversation (multi-turn
history); the model just cannot call anything.

**Built-in tools** use one provider-neutral vocabulary, mapped per provider:

| name | Anthropic (Claude Code) | OpenAI | Other providers |
|---|---|---|---|
| `bash` | `Bash` | `exec_command`, `write_stdin` | `bash` |
| `read` | `Read` | `read`, `view_image` | `read` |
| `write` | `Write` | `apply_patch` | `write` |
| `edit` | `Edit` | `apply_patch` | `edit` |
| `glob` | `Glob` | `glob` | `glob` |
| `grep` | `Grep` | `grep` | `grep` |
| `web_search` | `WebSearch` | not offered | not offered |
| `web_fetch` | `WebFetch` | `browse` | `browse` |
| `exo`, `chrono`, `goal`, `attach` | host tools over MCP (`mcp__exocortex__*`) | the Exocortex tool | the Exocortex tool |

An unknown name, or one the chosen provider cannot offer, is a create error
naming it; so is any tool on a chat-only model. `"all"` is what an ordinary
conversation on that provider gets. Claude Code tools that are not selected
are really unavailable to the model (`TodoWrite`, `Task`/`Agent`, `Skill` and
the rest included). `chrono` is not offered to ephemeral conversations (its
schedules would outlive them).

**App tools** are defined by the app and run by it:

```json
{"name":"get_buffer","description":"The text of the user's current buffer.","inputSchema":{"type":"object","properties":{"start":{"type":"integer"}}},"timeoutMs":30000}
```

- `name` matches `^[a-zA-Z0-9_-]{1,64}$`, unique, and is not a built-in
  tool's name on any provider (`bash`, `read`, `exec_command`, `Bash`, `Read`,
  `TodoWrite`, …).
- `inputSchema` is a JSON Schema object schema (`"type":"object"` is added
  when missing).
- `timeoutMs` (default 10 minutes, at most 24 h): how long the model waits.
- At most 128 app tools. They are stored with saved and temporary
  conversations, so the tool surface stays the same across turns and restarts;
  `attach_app_conversation` can replace them.

Under Claude Code they are an in-process MCP server named `app` (the model
sees `mcp__app__<name>`); elsewhere they are ordinary tool definitions. Either
way history records them under their bare name, and the TUI shows them like
any tool call, labelled with the app's name.

**A call.** The daemon sends the conversation's owner:

```json
{"type":"app_tool_call","convId":"1793160000000-ab12cd","callId":"toolu_01X…","name":"get_buffer","input":{"start":0}}
```

and the owner answers (this command gets no answer):

```json
{"type":"app_tool_result","convId":"1793160000000-ab12cd","callId":"toolu_01X…","output":"line one\nline two","isError":false}
```

- `output` is text (image blocks may come later; a non-string is sent as
  JSON). `isError: true` gives the model an error result.
- When the turn is aborted, the call times out, or the conversation ends, the
  daemon sends `{"type":"app_tool_cancel","convId":…,"callId":…,"reason":"aborted"|"timeout"|"ended"}`
  and the model gets the usual interrupted or error result. A result that
  arrives later, or a second result for the same call, is ignored.
- Calls of one round may arrive together; answer each one once.
- With no owner connected, a call waits up to 60 s for one to attach (a
  client reconnecting, a daemon restart), then the model gets the error
  result `<app> is not connected`. A new owner is sent every unanswered call.

## Sessions, reconnecting and restarts

The connection that creates an app conversation (or attaches to it) is its
**owner**: it receives the conversation's `app_tool_call`s and its events (it
is subscribed). Ownership belongs to the connection's **session**
(`app_welcome.session`), not to its socket, so a client that loses its
connection takes its conversations back by reconnecting with the same token:

- **Reconnecting.** Send `client_capabilities` with `app.session` set to your
  token. The welcome says `resumed: true` and lists the session's
  `conversations`; they are yours again (subscribed, unanswered app tool calls
  re-sent), and right after the welcome come the `turn_result`s and
  `conversation_deleted`s the session missed while it was away (at most 64).
  `attach_app_conversation` on them is harmless (and refreshes app tools).
- **Grace.** While a session is away, its ephemeral conversations wait
  `reconnectGraceMs` (default 2 minutes) for it, then end
  (`owner_disconnected`); saved and temporary ones just lose their owner. An
  app tool call waits for the owner at least a minute, or what is left of the
  grace. To end a session's ephemeral conversations at once (a client that is
  done), send `end_app_session` before closing; the reference clients do on
  close. A token the daemon does not know (a new one, or after a crash or an
  expired grace) starts a new session with that token.
- **Graceful restarts** (`exo` restart, `exocortexd restart`, a deploy) are a
  disconnection: the next daemon takes over every session (its grace starts
  when it is up) and every ephemeral conversation, adopts their Claude Code
  processes, and replays interrupted turns as it does for ordinary
  conversations (`turnId` unchanged); their queued messages are delivered
  and instructions saved mid-turn applied as everyone's are. Commands an app client sends while the
  daemon is still starting wait until the replays have started, so an attach
  right after a restart sees the replayed turn running. An app tool call that
  was pending is interrupted like any tool call (`app_tool_cancel`, reason
  `aborted`): the replayed turn sees that and usually calls it again, so a
  tool may run twice.
- **Sending again is safe.** A `send_message` with `awaitResult` whose
  `startedAt` the conversation already has never starts a second turn: it is
  answered with that turn's `turn_result` (now if it ended and is the latest,
  else when it ends), or an error "That prompt was sent before and its turn's
  result is no longer known". An `app_run` with the `convId` of a conversation
  of yours that already exists carries on with it (answered
  `app_conversation_attached` on the same `reqId`, then as a send). So after a
  reconnect a client sends again everything it had in flight, unchanged.
- **A crash** (SIGKILL, power loss) hands nothing over: ephemeral
  conversations and sessions are gone (a reconnect gets `resumed: false`; an
  attach answers "not found"), and what they left on disk is swept at the next
  start. Saved and temporary conversations replay their interrupted turns from
  the live-turns journal as ordinary ones do. The reference clients report a
  lost conversation as error code `lost`, and start a lost one-shot `app_run`
  over on a new conversation.

**Catching up with a turn.** A connection that declared `turn-catchup` gets
a `turn_catchup` for a turn running in a conversation it owns: the turn as it
has streamed so far, so a client showing a reply live never jumps from
nothing to the second half.

```json
{"type":"turn_catchup","convId":"1793160000000-ab12cd","turnId":"1793160000123","streamSeq":57,
 "blocks":[{"type":"text","text":"Per the lookup tool, "}],"streamOffset":0,"startedAt":1793160000130}
```

- **When:** in the same moment the connection becomes the owner (create,
  `attach_app_conversation`, also again on the same connection) or takes its
  session back (after the welcome and the events it missed); when a turn's
  stream starts (a new turn, or one a daemon restart replays); and after a
  `streaming_sync` replaced part of what was streamed.
- **What:** `blocks` are the turn so far: its `text`, `thinking`, `tool_call`
  and `tool_result` blocks, every round of it, also what a stream before a
  daemon restart showed (the first `streamOffset` blocks; the current
  stream's `message_complete` holds the rest). `turnId` is the turn's
  `turn_result.turnId`.
- **Exactly once:** stream events (`block_start`, `text_chunk`,
  `thinking_chunk`, `tool_call`, `tool_result`, `message_complete`) carry a
  `streamSeq` that grows within a stream; a stream starts with
  `streaming_started` (`snapshotKind: "start"`), whose catch-up follows at
  once. A catch-up holds every event of its stream up to and including its
  `streamSeq`, and the stream events after it on the connection are exactly
  the newer ones. So: replace what you have of the turn with `blocks`, then
  apply each following stream event (`block_start` adds an empty block;
  `text_chunk` appends to the last text block or adds one; `tool_call` and
  `tool_result` add blocks; ignore `streaming_sync`, whose catch-up
  follows). An event with a `streamSeq` at or below the catch-up's is
  already in it (it never comes after one; a client may check).
- **The end:** `turn_result` carries `blocks`, the whole turn, for such a
  connection, also the copy kept while it was away and the answer to a send
  repeated after the turn ended. A turn that ended while the client was away
  thus still completes its stream.
- **Showing it:** compare the turn with what you showed. When it extends it
  (always, after a reconnect or attach), show only what is new. When it
  agrees with it but has not reached all of it yet, wait until it does: a
  Claude Code turn replayed after a restart sends what its process had not
  saved again from the start. When it disagrees (a provider retry discarded
  streamed text, or the turn ended short of what was shown), the reference
  clients yield a `reset` stream event and then the turn again from its start.

The reference clients do all of this: their streams and stream callbacks
show a turn caught up on (after a reconnect, a restart, or for a turn
`conversation.follow()` follows after an attach) as text then deltas, with
nothing repeated or missing.

**Turn results.** At the end of every turn of an app conversation (prompts the
app sent, and turns the daemon starts itself, such as a background task's
report), the current owner receives a `turn_result` without `reqId` (kept for
its session while it is away); a connection that awaited that turn
(`awaitResult`, `app_run`) receives it with its `reqId` instead. `turnId` identifies the turn: the `startedAt` of the
prompt that started it, as a decimal string, unchanged when a daemon restart
replays the turn. To resolve a send across a reconnect, send a unique
`startedAt`, and after re-attaching match `convId` + `turnId` against the
live `turn_result`s and the attach answer's `lastTurnResult` (the most recent
turn result, kept with saved and temporary conversations), which covers a turn
that ended while no owner was connected.

## Accounts and API credits

App conversations' Claude turns are routed exactly as ordinary conversations'
([Claude accounts](claude-accounts.md)): the same account choice, the same
moves when an account hits a limit (also mid-turn), and the same fallback to
Claude API credits while every subscription account is at a usage limit; the
same notices reach the owner as events:

- `system_message` with `route`: `{"kind":"account","account":"max2","movedFrom":"main"}`,
  `{"kind":"api_credits","account":"main","creditKey":"main"}` (now on
  credits, or moved to another credit key; `creditKey` is the key's label)
  or `{"kind":"subscription","account":"main"}` (back), besides the
  text a person reads. The two credit kinds also carry `hidden: true`: chat
  views don't show them and history doesn't keep them, since the usage block
  shows the switch.
- `connection_wait_status` with `reason: "usage_limit"` and `resetAt` while a
  turn waits for a limit to reset (`network` / `proxy_link` for the other
  waits).
- `turn_result.billing: "api-credits"` when the turn ran on credits;
  `AppConversationInfo` has `account` (the Claude account it last ran on) and
  `billing`.

An app can ask for a different policy with `route` on `new_conversation`,
`app_run` or `attach_app_conversation`:

| field | values | default |
|---|---|---|
| `credits` | `allow`: subscriptions first, credits while all are limited; `never`: subscriptions only | `allow` |
| `whenLimited` | `wait`: until something it may use can run it; `error`: stop now | `wait` |

With `whenLimited: "error"` a turn that cannot run ends at once with
`stopReason: "error"` and `limited: {"resetAt": <ms or null>}` (after trying
once more when another account may still take it), so a batch job can stop
and resume later: `{"credits":"never","whenLimited":"error"}`. `credits:
"never"` holds under /proxy too (the request says so to the remote, which must
be as new), and such a conversation waits for a /proxy link that is down
rather than move to this machine's keys (`whenProxyDown`). Other providers
ignore `route`.

## Several clients on one conversation

Several connections of an app can share a saved or temporary conversation, as
TUIs share one through the daemon: each joins it, any of them can send, and
each runs the app tools of the turns it sent itself. The Neovim fork does this
for all its windows in a folder.

- **Join:** `attach_app_conversation` with `"join": true`, also after a
  reconnect (the conversation stays owned by the session that owns it). A joined
  connection gets the conversation's events as they happen (a `turn_catchup`
  for a turn running when it joins, with `turn-catchup`), and every
  `turn_result`, without `reqId` for a turn it did not send. A plain attach would
  take running turns' tool calls away from whoever sent them.
- **Send:** `send_message` with `"own": true`. The sender becomes the owner when
  the turn starts, so that turn's `app_tool_call`s go to it; it stays the owner
  until another client's send takes over. The running turn's calls never move:
  while one runs a send is refused (`error`, "Already streaming") and nothing
  changes. So clients wait for the `turn_result` and send then; of two at the
  same moment one is refused and sends after the next one.
- **Finding it:** `list_app_conversations` gives the live ones (`cwd`,
  `streaming`, `lastActivityAt`). A connection also hears of new ones as they are
  created by another connection of its app, for every lifetime but `ephemeral`:

```json
{"type":"app_conversation_created","conversation":{"convId":"1793160000000-ab12cd","app":"nvim","lifetime":"temporary","cwd":"/home/me/project","…":"…"}}
```

- **Its end:** `conversation_deleted` reaches everyone who joined.

## Commands

### `new_conversation`

The ordinary command, plus app fields. `app` defaults to the connection's
declared name (a different one is refused); the other app fields need it, and
are refused on ordinary conversations.

```json
{"type":"new_conversation","reqId":"2","lifetime":"temporary","idleTtlMs":600000,
 "provider":"anthropic","model":"claude-haiku-5-5","effort":"low","title":"Buffer helper",
 "system":{"base":"none","text":"You help edit the user's buffer."},
 "cwd":"/home/me/project",
 "tools":{"builtin":["read","grep"],"app":[{"name":"get_buffer","description":"…","inputSchema":{"type":"object"}}]}}
```

Answered with `conversation_created` (`convId`, `provider`, `model`, `effort`,
`fastMode`, and `app`: the conversation as recorded, an `AppConversationInfo`).
`provider`, `model` and `effort` default as for an ordinary conversation (the
user's default model). `convId` may be given (`^\d+-[a-z0-9]{6}$`, unused).
`route` (see "Accounts and API credits") and `sandbox` (see "Sandbox") are
kept with the conversation.
`folderId`, `subagent`, `delegation`, `goalObjective`, `titleContext` and
`initialMessage` are refused for app conversations. Give your own `convId` if
you may send the create again after a reconnect: a second one answers an error
"already exists", and the conversation is yours to attach. A validation failure
answers `error` naming the field, and creates nothing.

### `send_message` with `awaitResult`

```json
{"type":"send_message","reqId":"3","convId":"1793160000000-ab12cd","text":"Summarize the buffer.","startedAt":1793160000123,"awaitResult":true}
```

`startedAt` is the prompt's time in ms; when absent the daemon uses its own
clock (and you cannot match the turn after a reconnect). With `"own": true` the
connection becomes the owner in the moment the turn starts, so it runs the
turn's app tools ([several clients](#several-clients-on-one-conversation)). A
send refused because a turn is running changes nothing. Events for the
conversation stream meanwhile; when the turn ends the request is answered:

```json
{"type":"turn_result","reqId":"3","convId":"1793160000000-ab12cd","turnId":"1793160000123","text":"The buffer …","stopReason":"end_turn","usage":{"outputTokens":212,"durationMs":3410}}
```

`stopReason` is `end_turn`, `aborted` (an `abort`, or the conversation ended)
or `error` (with `error`, and `limited` when it stopped at a usage limit it
may not wait out). `billing: "api-credits"` marks a turn that ran on Claude
API credits. `text` is the final assistant message's text (after
its last tool round). Without `awaitResult` the send behaves as for any
client: events only, and the owner still gets the `turn_result`. A send that
is refused before its turn starts (for example `Already streaming`) is
answered `error` instead. `awaitResult` works on ordinary conversations too.

App conversations are the one place a turn's final text is its answer, read
here and in `message_complete`. In every other conversation (top level and
subagents, since Dec 11 2026) the final text is the agent's private work
log: it talks to the owner with `send_user_message` and to other agents with
`exo message` (docs/owner-chat.md, docs/delegation-models.md). So
`awaitResult` on an ordinary conversation returns its work log. An app
agent is never offered `send_user_message` or `react_to_message`; one given
`exo` reaches other conversations by message, while its own final text stays
the app's answer.
On an app conversation the same send again (same `startedAt`) is answered from
its turn and never runs twice (see "Sessions, reconnecting and restarts").

### `app_run`

Create, send and await in one request. Takes the create fields (`app`,
`convId`, `lifetime` default `ephemeral`, `idleTtlMs`, `title`, `system`,
`tools`, `provider`, `model`, `effort`, `cwd`, `route`, `sandbox`) plus `prompt`,
`images`, `startedAt` and `keep`. Give your own `convId` and `startedAt` so
the same request can be sent again after a reconnect: it then carries on with
that conversation and turn.

```json
{"type":"app_run","reqId":"4","prompt":"Name three primes.","system":{"text":"Answer tersely."},"model":"claude-haiku-5-5"}
```

It is answered first with `conversation_created` (same `reqId`), then the
conversation's events, then `turn_result` (same `reqId`). App tools work
during the call. An ephemeral conversation is deleted right after the turn
(`conversation_deleted` with `reason: "run_finished"`) unless `keep: true`,
which leaves it to end with the session. The deletion also follows a turn
replayed after a restart. A request that fails validation is answered `error`
(same `reqId`) before any `conversation_created`, and creates nothing.

### `attach_app_conversation`

```json
{"type":"attach_app_conversation","reqId":"5","convId":"1793160000000-ab12cd","tools":{"app":[…]}}
```

Become the owner (the previous owner, if any, stops receiving tool calls);
`tools.app`, when given, replaces the app tool definitions from the next turn
on, and `route` its route preferences. Unanswered calls are sent again to the
new owner. Counts as activity. Answered with `app_conversation_attached`:
`conversation` (AppConversationInfo, whose `streaming` says whether a turn is
running) and `lastTurnResult`. Refused for an ephemeral conversation of
another session, and for another app's conversation.

With `"join": true` the connection follows it instead, without becoming the
owner: nothing moves and `tools` and `route` are ignored
([several clients](#several-clients-on-one-conversation)).

### `end_app_session`

```json
{"type":"end_app_session","reqId":"8"}
```

The client is done: its session's ephemeral conversations end now
(`owner_disconnected`) instead of waiting out the reconnect grace; saved and
temporary ones lose their owner. Answered `{"type":"app_session_ended","reqId":"8","ended":["…"]}`.

### `delete_conversation`

On an app conversation: deletes it for good (aborting a running turn) and
answers `{"type":"conversation_deleted","reqId":"6","convId":"…","reason":"deleted"}`.
Other subscribers get the same event without `reqId`; reasons elsewhere are
`expired`, `owner_disconnected` (its session ended or never came back) and
`run_finished`. Deleting one that is already gone answers an error "… not
found", which a client sending the delete again after a reconnect can take as
done. An awaited turn it cut
short is answered `turn_result` with `stopReason: "aborted"`.

### `list_app_conversations`

```json
{"type":"list_app_conversations","reqId":"7","app":"myapp","includeSaved":true}
```

Answered with `app_conversations_list` (`conversations`: AppConversationInfo[],
most recently active first): the live hidden ones, and saved ones with
`includeSaved`; any app's unless `app` is given.

### Other commands

App conversations are conversations: `abort {convId}`, `load_conversation`,
`load_conversation_history`, `set_model`, `set_effort`, `queue_message`,
`subscribe`/`unsubscribe` and the rest work by id as documented in
[daemon IPC](daemon-ipc.md) and `shared/src/protocol.ts`. BTW threads are
not available in app conversations.

## Events of a conversation

An owner (or subscriber) receives, among others:

- `user_message`: the prompt as stored.
- `streaming_started` / `streaming_stopped`: a turn began / ended.
- `turn_catchup`: a running turn so far (with `turn-catchup`; above).
- `block_start`, `text_chunk`, `thinking_chunk`: the reply as it streams.
- `tool_call`, `tool_result`: every tool call, built-in or the app's.
- `tokens_update`, `context_update`: progress.
- `system_message`: notices; `route` set for account and API-credit moves.
- `connection_wait_status`: the turn is waiting (`reason`: `network`,
  `proxy_link`, `usage_limit` with `resetAt`).
- `message_complete`: the reply's final `blocks`.
- `conversation_updated`: summary changes (title, streaming state).
- `turn_result`: the turn ended (above).
- `conversation_deleted`: it ended.

A client that only wants the final text can ignore all of them and wait for
`turn_result`.

## A full session

From the end-to-end run on a test daemon (`→` client, `←` daemon; one JSON
object per line; long values cut with `…`, some progress events left out).

```
→ {"type":"client_capabilities","capabilities":[],"app":{"name":"e2e","version":"1.0"},"reqId":"r1"}
← {"type":"app_welcome","reqId":"r1","appApiVersion":1,"app":"e2e","instance":"app-api","pid":2888183,"session":"0faYRDPHb9qjJUhzXNnocRyM","reconnectGraceMs":120000,"resumed":false,"conversations":[]}
→ {"type":"new_conversation","lifetime":"ephemeral","provider":"anthropic","model":"claude-haiku-5-5","effort":"low","system":{"base":"none","text":"You are a terse test bot. Answer word questions only by calling the lookup tool, then reply in one sentence."},"tools":{"app":[{"name":"lookup","description":"Look up the meaning of an invented word.","inputSchema":{"type":"object","properties":{"word":{"type":"string"}},"required":["word"]}}]},"reqId":"r3"}
← {"type":"conversation_created","reqId":"r3","convId":"1793159778876-1t8352","provider":"anthropic","model":"claude-haiku-5-5","effort":"low","fastMode":false,"goal":null,"app":{"convId":"1793159778876-1t8352","app":"e2e","lifetime":"ephemeral","title":"","provider":"anthropic","model":"claude-haiku-5-5","effort":"low","createdAt":1793159778877,"lastActivityAt":1793159778877,"ownerConnected":true,"streaming":false,"workspace":"/tmp/exocortex-apps-1000-…/1793159778876-1t8352","systemBase":"none","builtinTools":[],"appTools":["lookup"]}}
→ {"type":"send_message","convId":"1793159778876-1t8352","text":"What does the word zorp mean?","startedAt":1793159778878,"awaitResult":true,"reqId":"r4"}
← {"type":"user_message","convId":"1793159778876-1t8352","text":"What does the word zorp mean?","startedAt":1793159778878}
← {"type":"streaming_started","convId":"1793159778876-1t8352","provider":"anthropic","model":"claude-haiku-5-5","streamSeq":1,"snapshotKind":"start","startedAt":1793159778878,…}
← {"type":"tool_call","convId":"1793159778876-1t8352","streamSeq":2,"toolCallId":"toolu_01KDyrqmpWH2UTuYsRx2RTGg","toolName":"lookup","input":{"word":"zorp"},"summary":"lookup --word zorp","presentation":{"toolStyle":{"name":"lookup","label":"e2e","color":"#c8a0ff"}}}
← {"type":"app_tool_call","convId":"1793159778876-1t8352","callId":"toolu_01KDyrqmpWH2UTuYsRx2RTGg","name":"lookup","input":{"word":"zorp"}}
→ {"type":"app_tool_result","convId":"1793159778876-1t8352","callId":"toolu_01KDyrqmpWH2UTuYsRx2RTGg","output":"zorp: a small blue frog that hums."}
← {"type":"tool_result","convId":"1793159778876-1t8352","streamSeq":3,"toolCallId":"toolu_01KDyrqmpWH2UTuYsRx2RTGg","toolName":"lookup","output":"zorp: a small blue frog that hums.","isError":false}
← {"type":"block_start","convId":"1793159778876-1t8352","streamSeq":6,"blockType":"text"}
← {"type":"text_chunk","convId":"1793159778876-1t8352","streamSeq":7,"text":"Per"}
← {"type":"text_chunk","convId":"1793159778876-1t8352","streamSeq":8,"text":" the lookup tool, \""}
← …
← {"type":"message_complete","convId":"1793159778876-1t8352","streamSeq":14,"blocks":[…],…}
← {"type":"turn_result","convId":"1793159778876-1t8352","turnId":"1793159778878","text":"Per the lookup tool, \"zorp\" means a small blue frog that hums.","stopReason":"end_turn","usage":{"outputTokens":82,"durationMs":4012},"reqId":"r4"}
→ {"type":"end_app_session","reqId":"r5"}
← {"type":"conversation_deleted","convId":"1793159778876-1t8352","reason":"owner_disconnected"}
← {"type":"app_session_ended","reqId":"r5","ended":["1793159778876-1t8352"]}
(the client closes the connection: the ephemeral conversation has ended, and nothing of it is left on disk)
```

## Checking it end to end

`scripts/dev/app-api-e2e/run.sh <worktree>` runs the whole protocol against a
worktree's test daemon with small real model calls on both providers, and
reads the requests on the wire through local logging proxies. It restarts and
finally stops that test daemon.

`scripts/dev/app-api-e2e/resilience.sh <worktree>` drives the Python client
through a graceful restart of the test daemon mid-turn (a one-shot run with a
pending app tool call, a streaming turn, a send made while the daemon is
down, an ephemeral conversation's history), a SIGKILL of it, and, with every
Claude account marked limited (`EXOCORTEX_DEV_CLAUDE_ROUTING`), the API-credit
fallback and the `route` preferences. Its Claude Haiku turns run on API
credits (a few cents).

## Writing a client

A client needs: discovery (above), the bootstrap and version check, a reader
that splits lines and routes answers by `reqId` and events by `convId`, a
handler table for its app tools (answer every `app_tool_call` exactly once,
stop work on `app_tool_cancel`), turn catch-ups if it shows replies live
(declare `turn-catchup`; keep each running turn as "Catching up with a turn"
says, and what each stream showed, and show only the difference), and a
reconnect: back off, send
`client_capabilities` with its `session`, attach each conversation it owns
(one answering "not found" is lost), then send again, unchanged, every send
and `app_run` it had in flight (with its own `convId` and `startedAt` they
never run twice), matching results by `reqId` or by `convId` + `turnId`. Make
requests wait while it reconnects rather than fail, and send `end_app_session`
on close. Against a daemon whose welcome has no `session` (older), do not send
anything again; settle from live `turn_result`s and the attach answer's
`lastTurnResult`. Reference clients (TypeScript, Python, Lua for Neovim) live under [`clients/`](../clients/README.md).
