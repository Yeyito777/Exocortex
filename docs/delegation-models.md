# Delegation defaults

Exocortex subagents are the default delegation path for real work. The native
tool prompt routes to them building, fixing, or research that takes more than a
few minutes, and anything that should survive daemon restarts, model changes or
network outages, that the user may open or continue in the TUI, that reports
back to its parent by message, or that commits to a repo. Trivial or quick work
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
an OpenAI parent gets the latest Astra at `high` effort; every other parent
gets the latest Opus at `high`. `effort` must be one the selected model
supports; omitted, it is `high` for Claude and Astra and the model's default
for Sol fast. The
selected provider must be signed in (or proxied) and startable, so either
family works from any parent. Parents cannot choose tools or delegation
depth. Children get the standard provider tools and all external hints.
`detach: true` suppresses completion notifications (see Notifications below). The tool result reports
the child's `provider`, `model` and `effort`, plus `fast_mode: true` for Sol
fast.

A child is filed in the muted top-level `subagents` folder unless `folder`
names another sidebar path: `"/"` for the top level, like a regular
conversation, or a path such as `"anycraft/done"`, whose folders are matched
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
- **Reports are messages (contract 2, Dec 11 2026).** An agent's final text
  is a private work log in every conversation but an app's; agents talk only
  through message tools. Every subagent's prompt says it once
  (`subagent-policy.ts` `SUBAGENT_REPORTING_RULE`): "Your final text is a
  private work log. To report, message your parent: exo message
  {conversation: "parent", text}. To answer the user when they talk to you,
  use send_user_message." `"parent"` names the caller's own parent; from a
  top-level conversation it is refused ("You have no parent conversation …
  To reach the user, use send_user_message.").
- **Messaging the parent and peers.** `exo message` to the caller's parent, a
  sibling or a folder peer queues an automated `exo_send` prompt tagged with
  the sender: a busy receiver takes it at its next tool boundary, an idle one
  starts a turn from the queue. Agents have no way to hold a message to the
  turn's end (`delivery: "after_turn"` until Dec 23 2026; owner: such messages
  waited too long and went stale). It
  requests no reply, so the two cannot ping-pong. The receiver reads a
  header line first (`shared/src/messages.ts` `agentMessageHeader`):
  - to its parent: `[message from exo:<id> (<title>), your subagent; woken by:
    its task | your message | a wake it scheduled | the user talking to it | …]`
  - to a conversation that asked it (below): `[reply from exo:<id> (<title>) to
    your message]`
  - to a peer: `[message from exo:<id> (<title>), your sibling subagent | an
    agent in this project folder; answer with exo message if it needs a reply]`
  The sender's own transcript keeps only the exo call: Ctrl+I shows what it
  sent there, and no other view does (owner, Dec 12 2026; until then a
  display-only `agent_message` entry copied it out, which clients now drop).
  Interim updates are fine; a wake that finds nothing new sends nothing.
- **Asking a conversation you don't parent.** `exo message` to an idle
  conversation that is not the caller's child starts a turn whose prompt
  opens with `[message from exo:<caller> (<title>); it waits for your answer:
  reply with exo message {conversation: "<caller>"}. Your final text is a
  private work log it does not see.]`. Its `exo message` back to the caller
  is a reply (queued, asks nothing in return).
- **Messaging a busy conversation.** Even between two top-level conversations,
  the queued prompt names the sender and gives the exact `exo message` reply
  target.
  Delivery does not create an idle request or change existing report duties.
- **The safety net (notices).** Each child turn has a durable record
  (`subagent-notifications.ts`, `subagent-notifications.json`) with
  `contract: 2`. A turn **owes a report** when it is the task, a turn the
  parent asked for (its message started or joined the turn; a later question
  asks again even after a report), or carries a debt from a held record. Any
  `exo message` from the child to that parent marks the turn **reported**.
  At the turn's end:
  - failure, stop, API error: `Subagent failed` / `Subagent stopped` with the
    error or partial output, as before, even if the turn reported;
  - reported, or owed nothing (a wake, a background task, a sibling's note):
    no notice;
  - owed and unreported: `[notification] Subagent finished without a report:
    exo:<id>` (`Conversation finished without a reply` for an asked non-child)
    with `Task`, `Woken by`, anything still pending and its **work log** (the
    turn's final text, capped like a result: `maxChars`, default 6000).
  An owed report from a turn the parent did not ask for that ends while the
  child still waits on its own non-detached subagents, a one-shot wake due
  within 30 min (`SUBAGENT_WAKE_SOON_MS`), queued input or a report to it not
  yet delivered is **held**: kept, the child stays listed as running in its
  parent's Tasks (so `chrono wait` on it keeps waiting). Its next turn for
  that parent carries the debt; a message to the parent pays it (the held
  record is dropped). If what it waited on ends without waking it soon, the
  held notice is sent (`… while it still waited on …, and nothing has woken
  it since`). Background tasks alone and wakes hours away never hold. The
  handler checks a child shortly after any of its tasks ends and sweeps held
  notices every 30 s; held records survive a restart. A parent's `exo abort`
  drops them; `exocortexd stop` drops all records.
  The invariant: the parent never silently misses an outcome. Turns the
  owner starts by typing into the child are his: no notice, the child shows
  as running in its parent's Tasks meanwhile. A child started with `detach:
  true` never reports. `exo status` on an idle child lists `waiting_on`.
- **Migration.** Records without `contract: 2` (turns begun under an older
  daemon, and held or ready notices it left in `subagent-notifications.json`)
  settle and deliver as before: the final text is the report (`Subagent
  completed/replied … Result:`). A legacy held notice superseded by a new
  turn becomes that turn's debt.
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
  delivered stays). If moving a queued notice would discard an edit to its
  text, images or timing, the daemon refuses the whole move. This also
  applies if a crash left only the queued copy and the original text cannot
  be verified. Deliver or withdraw that notice first. A child mid-turn gets
  an `exo_send` note from the caller at its next tool boundary. Each moved
  child's next turn sees its new parent in the Delegation section and a
  model-only `subagent_parent` turn notice. The new parent, unless it is the
  caller, gets a note listing what it adopted and where each stands. An old
  parent other than the caller is told its subagents moved.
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
- **Display.** A parent's Chat view (owner chat) never shows what its
  subagents send it: Chat is the owner's conversation. In Messages, Work and
  Detail, a child's message (one with the header) reads as a message from it:
  a dim `← <child title> | woken by: <…>` (or `| reply`) row, then the body;
  notices keep the notification look (`⚙ <reason> · from <child title>`). A
  subagent opens as a chat too: his messages and its sends to him are bubbles;
  its messages to its parent show only as their exo calls, under Ctrl+I. A
  subagent he never wrote in shows its brief and reports in Chat instead
  (owner-chat.md, Agent chat).
  Clients tell a child by the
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
  provider gets it as text before the message. The chat view leaves
  it out; `Ctrl+O`, `Ctrl+I` and `Ctrl+Shift+I` show it as an automated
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
