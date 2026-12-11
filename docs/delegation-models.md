# Delegation defaults

Exocortex subagents are the default delegation path for real work. The native
tool prompt routes to them building, fixing, or research that takes more than a
few minutes, and anything that should survive daemon restarts, model changes or
network outages, that the user may open or continue in the TUI, that reports
back via parent notification, or that commits to a repo. Trivial or quick work
stays with the caller; a user's prohibition always wins. There is no
user-permission gate in code.

Claude Code's own Agent tool is disabled for these conversations (`disallowedTools`
in `agentTurnOptions`) and their MCP server instructions forbid it: all subagent
work, including search and exploration fan-out, goes through `exo`.

The native `exo` accepts exactly one of `{subagent: prompt, args?: {detach?: boolean,
model?: string, effort?: EffortLevel, folder?: string, title?: string}}`,
`{message: {conversation, text, delivery?}}`, `{status: conversation_id}`,
`{abort: conversation_id}`, `{reparent: {conversations: [ids], parent: id}}`
or `{restart: reason}`. `model` is one of:

- `sol fast`: the latest Sol in fast mode;
- `astra`: the latest Astra, without fast mode;
- a Claude family (`opus`, `sonnet`, …): its latest catalog model;
- an exact Claude catalog id such as `claude-opus-5-5`;
- a Gemini model (`neon`, `hydrogen`, `argon`, or an exact id such as
  `gemini-4-neon`), on the Google AI plan (see [Gemini](gemini.md)).

Other OpenAI sizes and ids, and Claude ids outside the provider catalog, are
rejected. The default depends on the parent's provider, not `/default-model`:
a Claude (`anthropic`) parent gets the latest Opus at `high` effort; every
other parent gets Sol fast. `effort` must be one the selected model supports;
omitted, it is `high` for Claude and the model's default for OpenAI. The
selected provider must be signed in (or proxied) and startable, so either
family works from any parent. Parents cannot choose tools or delegation
depth. Children get the standard provider tools and all external hints.
`detach: true` suppresses completion notifications (see Notifications below). The tool result reports
the child's `provider`, `model` and `effort`, plus `fast_mode: true` for Sol
fast.

A child is filed in the muted top-level `subagents` folder unless `folder`
names another sidebar path: `"/"` for the top level, like a regular
conversation, or a path such as `"projects/anycraft"`, whose folders are matched
case-insensitively and created when missing (and whose folder instructions then
apply to the child, as to any conversation there). Placement changes nothing
else: the child keeps its parent link, depth, notifications (unless `detach`)
and Tasks entry.

A child's conversation is titled with `title` when given (whitespace collapsed,
at most 80 characters), otherwise with its prompt's first six words. Its entry
in the parent's Tasks panel (and the phone's Activity list) instead shows the
prompt itself: whitespace collapsed and clipped to 200 characters, stored as
the subagent policy's `taskLabel` so follow-up turns and restart recovery keep
it (older children fall back to their title). The TUI truncates the entry to
one row; expanded, it wraps up to three rows (~160 characters) and ellipsizes
the rest.

## Nested subagents

Subagents may start their own, down to `agent.maxSubagentDepth` in
`config/config.json` (default 2: top-level → child → grandchild; 1 restores
"children cannot delegate"; at most 8). Each child stores its depth in its
subagent policy (1 under a top-level conversation), so the limit holds
however a turn is started, including a user typing into the subagent; a
record from before nesting counts as depth 1. At the limit `exo subagent` is
refused with the caller's depth.

At most 32 subagents run at once directly under any one conversation (its own
children; each child counts its own separately), and at most 64 across the
whole daemon at any depth. Finished subagents stop counting.

- **Prompt.** Every subagent's system prompt (both providers) gets a
  Delegation section: it is already a subagent, at depth N of M, under parent
  conversation X; either it may delegate (and how many more levels) or it
  cannot. One that may delegate is told to do so only for clearly separable
  multi-hour work, never its whole task, never back to its parent or above,
  and to wait for its children (`chrono wait` on their conversation ids)
  before reporting. The shared `exo` hint says only that nesting is bounded.
- **Caps.** The per-parent cap (32) counts a conversation's own running
  children; the daemon cap (64) counts every running subagent at any depth.
- **Ownership.** A subagent may abort and reparent only its direct children.
  It may message its parent, its direct children, its siblings (same parent)
  and any conversation in its project folder (the folder rule of
  `folder-agents.ts`: the same folder, not the top level and not the default
  `subagents` folder); never anyone else further up. `chrono wait` from any
  subagent is limited to its own tasks. No subagent can restart the daemon.
- **Messaging the parent and peers.** `exo message` to the caller's parent
  (whose id its prompt states), a sibling or a folder peer queues an
  automated `exo_send` prompt tagged with the sender, the same as a child's
  `exo queue` report: a busy receiver takes it at its next tool boundary (or
  after its turn, with `after_turn`), an idle one starts a turn from the
  queue. It requests no reply: no record reports the receiver's turn back to
  the sender, so the two cannot ping-pong. A peer's message starts with
  `[message from exo:<id> (<title>), your sibling subagent | an agent in this
  project folder; answer with exo message if it needs a reply]`, so the
  receiver knows whom to answer; clients label it like other agent messages
  (`⚙ Exo delegation · from <title>`). A receiver that is itself a subagent
  reports that turn to its own parent under the rules below (it is not the
  parent asking). The child's prompt says when its final reply reaches the
  parent, so messages are for news the parent needs before then: questions,
  handoffs, progress.
- **Notifications.** A grandchild reports to its own parent, never past it.
  A non-detached subagent's turn is reported to its parent when it
  finishes (nothing of its own left that will wake it), when it fails or is
  stopped, and when the turn answers the parent: the parent's own message
  started it or joined it at a tool boundary (also a top-level caller's
  message to an idle non-child, whose reply goes to that caller). A turn the
  parent did not ask for that ends while the child still waits on its own
  non-detached subagents, a one-shot wake due within 30 min
  (`SUBAGENT_WAKE_SOON_MS`), queued input or a report to it not yet
  delivered is **held**: its notice is kept, not sent, and the child stays
  listed as running in its parent's Tasks (so the parent's `chrono wait` on it
  keeps waiting and it counts against the caps). Background tasks alone never
  hold a notice, since one may be a server that never ends, nor do wakes
  hours away (a monitor's next check): that turn reports as
  `Subagent replied (still working)` and lists them, as does an asked turn
  with work pending. A detached subagent never wakes its parent, so it does
  not count as pending.
  The invariant: a child that stops working never ends silently, and its
  latest result reaches the parent exactly once. The child's next turn for
  the same parent replaces the held notice (the newer reply supersedes it,
  so it is never sent too). If instead what it waited on ends without waking
  it soon (a wake cancelled, its subagent aborted by someone else, queued
  input withdrawn, only wakes hours away left), the held notice is sent as
  `Subagent replied`, saying it was sent late, and its Tasks entry ends. The
  handler checks a child shortly after any of its tasks ends and sweeps all
  held notices every 30 s; it never releases one while the child has a turn
  in flight or anything above still pending. Held notices are durable
  (`subagent-notifications.json`, state `held`): after a restart the child is
  listed as running again and the sweep applies; only `running` records are
  replayed. A parent's `exo abort` drops a held notice with the rest;
  `exocortexd stop` drops all records, as before.
  Input joining a turn that already has a record adds none, and a turn whose
  sender awaits the reply itself (a foreground `exo send`) is not reported.
  Restart notices carry on a turn already accounted for. Turns the owner
  starts by typing into the child are theirs: no notice, but the child shows
  as running in its parent's Tasks while they run (and a held child stays
  listed). A notice's `Result` (or a stopped turn's `Partial output`) is the
  turn's final message, its text after the last tool call, falling back to
  its last non-empty text block; the progress lines before it stay in the
  child's conversation. A follow-up notice names what woke the child. A child
  started with `detach: true` never reports. `exo status` on an idle child
  lists what it still waits on (`waiting_on`).
- **Reparent.** `exo reparent {conversations: [ids], parent: id}` moves
  subagents, with everything under them, under another parent in one call.
  A top-level conversation may move any subagent; a subagent only its own
  direct children. Every target is checked before any moves (all or
  nothing); refused are unknown ids, non-subagents, the caller itself or its
  ancestors, a target already under that parent, a cycle (the new parent
  inside a moved subtree), a subtree whose deepest member would pass
  `agent.maxSubagentDepth`, and a move that would put the new parent past the
  per-parent running cap (the daemon cap cannot change). Each target gets the
  new `parentConversationId`, depth (its subtree shifts with it) and
  delegation budget, the new parent's instructions as its
  `parentSystemInstructions`, and `reparented: true`; `detached` is cleared,
  since it was adopted to report. Its Tasks entry moves without ending (a
  `chrono wait` on it keeps waiting), and its unsent notices follow: a turn
  in flight and a held notice report to the new parent, and a ready notice
  waiting in the old parent's queue moves to the new one (one already being
  delivered stays). A child mid-turn gets an `exo_send` note from the caller
  at its next tool boundary; every moved child's next turn sees the new
  parent in its Delegation section and a model-only `subagent_parent` turn
  notice. The new parent, unless it is the caller, gets a note listing what
  it adopted and where each stands; an old parent that is not the caller is
  told its subagents moved.
- **Abort.** `exo abort` cascades: the target's running subagents at every
  depth are aborted first and listed as `aborted_subagents`. Automated input
  already queued for an aborted conversation (its parent's messages, its own
  subagents' results, wakes) is dropped, so it does not start again; the
  user's own queued messages stay. The caller gets the result and no notice.
  Any other stop of a reported turn (Stop in the TUI, a cancelled sleep, an
  edit) sends the parent `Subagent stopped` with any partial output instead
  of dropping the child from its Tasks panel silently. A child that finishes
  normally, or a stop from the TUI, leaves its running children alone; they
  report to it as above.
- **Display.** In a top-level conversation the TUI and phone fold everything
  its own subagents send it (their notices and `exo message`/`exo queue`
  reports) out of the default view, as they fold other notifications; the
  parent's reply stays. `Ctrl+I`/`Ctrl+Shift+I` show them as automated bubbles
  labelled `⚙ <reason> · from <child title>`. A subagent's conversation keeps
  its parent's prompts in view. Clients tell a child by the
  `parentConversationId` of its conversation summary.

- **Agents in the same folder.** A conversation in a project folder (not the
  top level, not the default `subagents` folder) is told which other
  conversations there are working: streaming, or active within
  `FOLDER_AGENT_WORKING_WINDOW_MS` (30 min). Its first turn-starting message
  (a prompt or an automated wake, never a tool result) that has any gets
  `[info] There are other agents working in this project: {<id>: <title>, ...}`,
  marking `(your parent)`/`(your subagent)`, and an app's working directory
  when it differs; later ones get who joined and who went idle (noting that idle agents
  still receive exo messages), only when the set changed. It is a turn notice (`daemon/src/turn-notices.ts`,
  `daemon/src/folder-agents.ts`): a stored model-visible notice of kind
  `folder_agents` just before the message, whose `metadata.folderAgents` is
  the set it left the model with, repeated in full after a compaction. Every
  provider gets it as text before the message. Clients fold it like an
  informational notice; the TUI's `Ctrl+I`/`Ctrl+Shift+I` show it as an automated
  bubble labelled `⚙ Agents in this folder`. The exo hint asks agents to
  coordinate with them before shared-state actions; subagents may message
  them too (see Ownership).

Administration goes through the external `exo` CLI where it has a command,
otherwise directly through [daemon IPC](daemon-ipc.md).

`daemon/src/delegation-models.ts` still owns the external/debug CLI's delegation
IPC model selection. The compatibility rules below apply to that interface,
not the native tool:

- Omitted model and effort use the user's `/default-model`, not the parent.
- `astra`, `sol`, `terra`, and `luna` select the latest available numeric
  generation **of that size** from the provider catalog. There is no fixed
  generation mapping; model discovery retains future size generations.
- Implicit outdated size defaults upgrade for delegation only. The saved
  configuration is unchanged; its effort is normalized for the selected model.
- Explicit older OpenAI models require `legacy: true` (CLI `--legacy`).
  Aliases still mean latest even with the flag.
- A latest Terra may be from an older generation than latest Astra. Sizes are
  not silently substituted. An old unsized default requires legacy or an
  explicit current model, because it has no unambiguous same-size successor.
- Existing-target sends/queues validate before dispatch. Choose a current model
  on an idle target or explicitly opt into legacy; busy sends keep the current
  model, as before.
- Normal interactive conversation creation is unchanged. Legacy is a model
  compatibility opt-in, not a security boundary or a permission system.

Tests: `daemon/src/delegation-models.test.ts`, native runtime/tool tests,
`daemon/src/handler.test.ts`, and the separate `exo-cli` repository's
`src/delegation.test.ts` / `src/payload-cli.test.ts`.
