# Owner chat: the agent chooses when to message the owner

Code: `daemon/src/owner-chat.ts` (stamp, presence, push),
`daemon/src/tools/send-user-message.ts` and `react-to-message.ts` (the tools), `tui/src/turncollapse.ts`
`planChat` (the chat view), `tui/src/chatorder.ts` (its order), `tui/src/presence.ts`. Tests:
`daemon/src/owner-chat.test.ts` (+ `owner-chat-integration.cases.ts`),
`tui/src/owner-chat.test.ts`.

## The problem

Every turn's final text is treated as a message to the owner: it shows in the
default view, marks the conversation unread and plays the TUI's ping. A
conversation like Paramount wakes dozens of times a day (mail filters, Chrono,
subagent reports), so most of what reaches the owner is the agent narrating
its own bookkeeping. On Discord the agent chooses when to send, and it sends
much less, much better.

## The model

Every conversation but an app's is a chat between the owner and the agent:
top-level ones and, since Dec 11 2026, subagents too. An agent's final text is
never a message; agents talk only through message tools.

1. **Turn origin.** A turn his own message started or joined (one he typed, in
   a terminal or the phone app) is an *owner turn*. The agent answers him with
   `send_user_message` (as many messages as it likes, each may quote what it
   answers) or `react_to_message`; the turn's final response is the work log,
   as in a quiet turn. Nothing stands in for a missing answer: a turn of his
   that ends with no message or reaction only logs `owner-chat: unanswered:`
   with the provider and model, so it can be seen which models skip the tools.
   His own Discord DM or WhatsApp `/ai` relayed by a notification is not a chat
   message: it is a notification like any other, answered where it came from
   (the `discord`/`whatsapp` CLI).
2. **Every other turn** (external notification, Chrono wake, subagent report,
   another conversation's `exo` message, background-task completion, goal
   continuation) is *quiet*: its final response is a work-log entry. It stays in
   the transcript, the model's context and every API, but the default view
   folds it away, it marks nothing unread and it never pings.
3. **Two tools reach the owner from any turn:** `send_user_message` and
   `react_to_message`. What it sends is a message in the chat: it marks the
   conversation unread and, when the owner is away from the terminal, goes to
   his phone through a configured push command (for him: a Discord DM from
   `paramount`). Both act in the Exocortex chat only; reactions are never
   pushed.

### Subagents

A subagent's final text is a work log too (stamped, quiet). It reports to its
parent with `exo message {conversation: "parent"}` (docs/delegation-models.md:
the report contract, the "finished without a report" safety net, migration).
It talks to the owner only to answer him in conversation:

- It is offered `send_user_message` and `react_to_message` like any chat (its
  tool list never changes, so the prompt cache holds), but they work only in a
  turn his typed message started or joined (the orchestrator's `ownerInTurn`,
  `owner-chat.ts` `ownerMaySend`); a replay of his turn counts. Anywhere else
  they send nothing and answer `Nothing was sent: the user isn't talking to
  you in this turn. Your final text is a private work log; report to your
  parent with exo message {conversation: "parent", text}.`
- **Push.** His turn in a subagent pushes to his phone like a top-level one
  when he is away (`[<subagent title>]` in front, from his push script). Since
  a subagent can send only in his turns, it pushes only messages that answer
  him: a dozen agents never ping his phone with their own news; that goes to
  their parents, which decide what reaches him. This is the default; the
  owner may change it.
- His messages there get chat ids, replies (`r`) and reactions; the summary
  has `ownerChat: true`, so it opens as a chat. Its messages to its parent
  (and replies to a conversation that asked it) show only as their `exo`
  calls, under Ctrl+I: not in Chat, not in Ctrl+O (owner, Dec 12 2026). A
  turn whose only output was such a message shows nothing in Chat.
- **Agent chat** (owner, Dec 17 2026). A chat only agents ran (a subagent,
  or a top-level conversation whose whole transcript is loaded, with no
  message of his, typed or relayed, and nothing sent or reacted to him) shows
  the conversation between it and the agents it works for, instead of
  nothing: a prompt another agent sent it (its parent's brief and follow-ups,
  a peer's note, a reply) is an automated bubble (header off, its first 6
  lines and at most 480 characters, `…` when cut; Ctrl+O shows it whole)
  labelled `from <sender> · <time>`, and an `exo message` it
  sent is its message with a send's info row, `Astra-6.3 | 10:21am | →
  <where it went>` (the round's end, `ToolCallBlock.sentAt`; display rows
  stored before Dec 17 2026 have none, so no time shows). Traffic with its
  own subagents, wakes, notifications, tool work and work logs stay out; a
  live turn shows the Working row. Once he writes in it, it is his chat and
  all of that is hidden as above (`turncollapse.ts` `planAgentChat`). The
  daemon keeps successful exo message calls whole in chat pages
  (`history-pagination.ts` `chatEntry`) so the TUI can draw them.

App conversations are unchanged: an app reads final responses through the app
API, is never offered the tools and gets no quiet turns (docs/app-api.md).

### Who answered the owner (`ownerReply`)

When a turn finishes cleanly (not aborted, not suspended in a Chrono sleep) in
a qualifying conversation, the daemon stamps its final assistant message
`metadata.ownerReply = false`: every final response is a work-log entry, his
turns' too. Clients fold it out of Chat and it never pings as a message.

The same scan as before (`owner-chat.ts` `turnAnswersOwner`, shared
`ownerAwaitsReply`) still tells whether his message is waiting: scanning back
through the transcript and the turn's entries in place, his message comes
before any stamped assistant message, any sent message and any reaction. The daemon
uses this for the `unanswered` log line at the end of the turn.

History from before chat-through-tools keeps its `ownerReply: true` stamps, so
old replies still show in Chat. Unstamped messages (interrupted turns,
suspended sleeps, older history) are skipped by the scan.

Clients follow the stamp; they never re-derive it for committed turns. The TUI
runs the same scan (shared code) only to style the live turn.

### Messages arriving during a response

A `next-turn` message joins at the next tool call. This includes a subagent's
report, a sibling's message, a completion and a parent's follow-up, even while
the conversation is answering the owner. The model sees the report with the
tool results. Automation metadata keeps it out of the owner's chat bubbles.
If there is no further tool call, outstanding input runs after the response.

Only an explicit `steer` can interrupt OpenAI generation. It leaves pending
`next-turn` entries queued. A `message-end` entry (the owner's own queue
choice) waits until the response finishes. A long Chrono
sleep or wait wakes for input addressed to the current turn, but stays
suspended for `message-end`.

Older turns with incorrect owner reply stamps are repaired once at daemon start
(`owner-reply-restamp.ts`, run from `main.ts` before any turn resumes): where
automated input joined his turn right after a finished answer (text, no tool
call), that answer becomes his reply (`ownerReply: true`) and the turn's end,
which answered the input, goes quiet (`ownerReply: false`). Input that came in
mid-work is left alone. The run's report is `config/data/owner-reply-restamp-v1.json`
(its presence stops later runs; a failed conversation leaves no marker, so the
next start retries) and the old stamps are kept under
`config/data/repair-backups/owner-reply-restamp-*/`.
`scripts/dev/owner-reply-restamp-dryrun.ts` lists what it would change, read-only.

### Like Claude Code's brief mode, for every provider

Claude Code has `SendUserMessage` (brief mode: every reply goes through the
tool, the chat view shows only those) and `PushNotification`. Both are
Claude-only and Claude Code's own UI; Exocortex runs Claude Code headless and
also runs OpenAI and Gemini conversations. So the tools are Exocortex host
tools (same path as `exo`, `chrono`, `attach`), offered to every provider,
with `send_user_message` named after `SendUserMessage` so Claude models bring
what they know. `PushNotification` is disabled in Exocortex's Claude Code
sessions: it can't reach him from a headless process and would be a second,
broken route.

## The tools

```
send_user_message(message: string, attachments?: string[], reply_to?: string)
react_to_message(message_id: string, emoji: string)
```

- **Ids.** His typed message in a conversation with a chat ends, as the model
  reads it, with an id line `[msg:k3f9a]` (5 base-36 characters; stored in the
  content and in `metadata.messageId`). Relayed notifications keep their own
  Discord/WhatsApp `[msg:…]`, which the tools don't take. Views never show it: the display
  projection, the `user_message` echo (which names it in `messageId`, so a
  live client can put a reaction on it) and titles strip it. A steer gets the id
  its queue entry seeds, so what Claude Code took and the stored message agree
  (`owner-chat.ts` `ownerChatPrompt`). A send's result names its own id.
- **reply_to** names one of his chat messages or one the agent sent; the sent entry keeps a snapshot, `sent.replyTo = {id, author, excerpt
  (one plain line, ≤200 chars), at}`, so the quote renders without the
  original. An unknown id sends nothing.
- **react_to_message** reacts to one of his messages: a display-only system
  entry `kind: "reaction"`, `reaction = {emoji, target}`, its text
  `reacted 👍 to "…"` (what clients that don't know the kind show). A second
  reaction to the same message replaces the first in every view. A reaction
  is not a new message: it marks nothing unread, doesn't ping and isn't
  counted in the new-message row.

- Allowed in any turn of a top-level, non-app conversation (owner turns too:
  progress on a long job he walked away from).
- In a subagent, allowed only in his turns (above).
- Effects: a display-only transcript entry (system role, `kind:
  "sent_message"`, its own timestamp and route) that renders as the agent's
  message in every view; the conversation is marked unread unless a client is
  viewing it; the owner is notified (TUI ping when present, push command when
  away). The model sees only its own call and a short result naming the route.
- The daemon saves each sent message and reaction before broadcasting it.
  Opening a chat from the unread badge can therefore show the message even
  while its tool call is running. In Work the entry can precede the tool
  call and result, which the provider commits together later.
- Attachments are stored like `attach` (content-addressed) and shown under the
  message; the push command gets their paths.

### His replies (r)

In the history (Chat or Ctrl+O, normal mode) `r` on a chat message, one he
typed or one the agent sent him, makes his next message a reply to it, as in
Record. The prompt's top separator carries it,
`────↩ Replying: Paramount: Chapters 3 and 4.────` (`you` for his own);
Backspace at the start of the prompt (after any pasted images) or Esc in the
prompt's normal mode drops it. Other rows (quiet work, notices, day dividers)
don't take `r`. His message waiting in the queue does, like any other (owner,
Dec 23 2026: no trace of the queue in Chat): its chat id comes from its queue
entry's id (`chatMessageId`), so the TUI knows it before the turn takes it.
Only one the daemon doesn't have yet (a send on its way, voice still being
written out) answers `That message isn't sent yet.` The reply stays with its
conversation.

His send carries `replyTo` (the target's chat id) on `send_message` and
`queue_message` (and the queue entry), so it works idle, mid-turn (steer) and
from a held offline send. The daemon resolves it against the transcript
(`owner-chat.ts` `ownerChatPrompt`, the turn's own sends included), then
against his messages still in the queue: his
message starts with a line the model reads,

```
[Replying to your message s7k2q: "Chapters 3 and 4."]
and 5?

[msg:m2x9p]
```

(`their message` for one of his own), and stores `metadata.replyTo` (the same
quote snapshot as `sent.replyTo`), which the `user_message` echo carries too.
Views strip the line with the id line (`splitOwnerMessageId`); an id that names
nothing leaves his message as typed. Chat and Ctrl+O draw the quote row
`▎ Chapters 3 and 4.` right above his bubble, ending at its right
edge (`chatreply.ts`, `conversation.ts`).

### Model-facing text (the owner's OK)

The descriptions are `daemon/src/tools/text/send_user_message.description.md`
and `react_to_message.description.md`; parameters are in the tools' schemas.

Results the model sees:

- `Sent (id s7k2q). The user is at the terminal.`
- `Sent (id s7k2q); the user is away, so it also went to their phone.`
- `Sent (id s7k2q) to their chat; the user is away and the push to their phone failed (<reason>).`
- `Sent (id s7k2q) to their chat. The user is away and no phone route is configured; they see it when they return.`
- `Reacted 👍 to their message.`
- `Nothing was sent: no message with id X here. Ids are the [msg:ID] after their messages and the ids your sends returned.`
- `Nothing was sent: emoji must be one emoji.`
- In a subagent's turn he isn't part of: `Nothing was sent: the user isn't
  talking to you in this turn. Your final text is a private work log; report
  to your parent with exo message {conversation: "parent", text}.`
- Bad input: `Nothing was sent.` with one `- <problem>` line per problem
  (empty message, over 20,000 characters, unreadable or too many attachments).

## Presence and push

- The TUI enables focus reporting (`CSI ?1004h`; his st sends `CSI I`/`CSI O`
  on the Mac and X11) and reports `{focused, lastInputAt}` to the daemon on
  change (`client_presence`). Terminals without focus events report only input.
- The owner is **present** when a connected TUI is focused (or its terminal
  never reported focus) and had input in the last 10 minutes
  (`ownerMessages.awayAfterMs`). The TUI sends presence on connect, on a focus
  change and on input at most once a minute, and only to daemons that offer
  `send_user_message`; a client that disconnects is forgotten.
- Away: the daemon runs `ownerMessages.push.command` (argv array, no shell) with
  the message on stdin and `EXOCORTEX_CONVERSATION_ID`, `…_TITLE`,
  `EXOCORTEX_ATTACHMENTS` (newline-separated paths) in the environment, with a
  timeout; the outcome goes into the result and the entry's route.
- No push command configured: the message is still shown and marked unread.

His config points the command at `config/storage/exo/owner-push.sh` (outside
the repo), which sends the message (and attachments) as a Discord DM from
`paramount`, with `[<conversation title>]` in front for conversations other
than Paramount.

## Views and keys

Four depths, each a superset of the one before:

| View | Shows | Key |
|---|---|---|
| **Chat** (default) | his messages, replies to him, sent messages, errors | |
| **Messages** | + quiet turns' final responses and what the agent was told: notifications, wakes, its subagents' messages, notices and reminders only the model gets, at most 4 lines and 320 characters of each | Ctrl+O toggles Chat ↔ Messages |
| **Work** | + thinking, tool calls, automated messages in full | Ctrl+I toggles |
| **Detail** | + tool output | Ctrl+Shift+I toggles |

- In Chat the sidebar shows a blue ◉ while a conversation streams. A collapsed
  folder counts its streaming conversations beside the dot. The red pill at
  the row's right end counts the messages for him since
  he read the conversation. Each send counts once. Reactions, turn endings,
  errors and inbox notices add nothing. He can still mark a chat unread by
  hand. A collapsed folder sums the counts, capped at `99+`. Muted rows show
  none. The daemon persists the count until read. An unread summary omits
  `unreadCount` for one and sets it to zero for inbox-only unread in other
  views. The TUI clears each badge on open and ignores older counts until
  that request returns, even after switching to another chat. Task counts
  (◆ ◷ $), star, mark and bell stay. Messages and Work keep the dots. The new-chat screen (Ctrl+P) shows the counts too, since the
  conversation it starts opens as a chat (`state.ts` `sidebarChatView`).
- Ctrl+O from Work/Detail folds back to Chat in one press. Ctrl+I/Ctrl+Shift+I
  toggle back to whichever of Chat/Messages you came from.
- Keys on his path: the TUI pushes kitty keyboard flags (`CSI >27u`); his st
  (Mac `macos/backend.m kittyWrite`, X11 `x.c kittywrite`) then encodes Ctrl+I
  as `CSI 105;5:1u` and Ctrl+Shift+I as `CSI 105;6:1u`; neither AeroSpace nor
  Karabiner binds them. Legacy terminals: Ctrl+I is Tab; in the history Tab
  stands in for Ctrl+I and Shift+Tab for Ctrl+Shift+I (the prompt keeps Tab
  for suggestions).
- `tui.showAllMessages` saves Chat vs Messages like `tui.showTurnWork`.
- Chat view, messages to him: a reply and a sent message carry the same one
  dim row under them, the model, the time working and the clock:
  `Opus-5.5 | 6m 34s | 8:17am`. A sent message reads `Opus-5.5 | 2m 5s |
  8:29am | phone`, no `↗` (in Chat every agent message is a send) (`| phone` when pushed, `| phone failed` when he was away
  and the push failed), its time from its turn's start (or his message, when
  he joined the turn later) to the send. A reply's time, and its Working row's,
  is how long he waited: from when he sent the oldest message the turn
  answers, or the message the turn began with when that is later. One that
  waited in the queue counts from when he sent it (`queuedAt`). A turn he
  joins, one his message wakes and one a daemon restart replayed all count
  from his message, the replay with its downtime. A turn answering nothing of
  his counts its own time (`conversation.ts` `chatTurnMetadata`,
  `turncollapse.ts` `ownerWaitingSince`). No throughput or token counts
  (`metadata.ts` `renderChatMetadata`).
  Model names as everywhere else: `Opus-5.5`, `GPT-5.4`, `DeepSeek V4 Pro`
  (`shared/src/model-display.ts`). Short of room the row drops the model,
  then the time working; the clock stays.
  The clock names the day as Discord's header does: today the bare clock
  (`9:14am`), then `Yesterday 3:03pm`, the weekday within the week
  (`Tuesday 2:10pm`), `Dec 8 2:10pm`, `Dec 8 2025 2:10pm` (24-hour clock when
  set; error rows' clocks too; `metadata.ts` `formatChatTime`). It rolls over
  at local midnight without a restart (`main.ts` repaints then, and the
  history cache is keyed by the local day).
  A day divider, a blank row on each side, leads the first shown message of
  each local day, the top of the loaded history included: a dim rule across
  the content width with the full date centred in it, the label dim and the
  rule dimmer (`──── December 10, 2026 ────`, always the full date;
  `conversation.ts` `dayDivider`, the Tasks panel clips the right rule
  and shifts the date only if needed to keep it readable). A
  day of only quiet work gets none. A reply counts on the day of its clock.
  The history cursor never parks on a divider: it steps past it the way it
  was going (`render.ts` `offDayDivider`). The other views keep
  `yesterday 9:12pm` on their rows.
- Chat view, message groups (Discord's): consecutive messages from the same
  side, each within 7 minutes of the one before (`CHAT_GROUP_WINDOW_MS`) on
  the same local day, form a group. His bubbles stack directly, each with
  its own background, including steered and queued messages. The agent’s
  messages have one blank row between them and only the last carries the
  group’s info line. A day
  divider, a message with a reply quote (it opens a group, unless it quotes
  the same message as the member before it: then it joins and leaves its
  quote off, so a run of replies to one message shows the quote once, on the
  first; owner, Dec 12), an error or
  notice row, a relayed message of his (even folded),
  and a bubble with its own status or provenance row end a group. Reaction
  chips and quote rows stay with their bubble. The Working row doesn't
  break one: the info line moves to the newest member
  (`conversation.ts` `chatGroups`). Chat view only.
- Chat view, live turn: a turn answering him shows one dim row,
  `⠋ Working · 16s` (since his message), and none of its work or streaming text: the
  reply appears when it is in. A quiet turn shows nothing, not even a blank
  row; the sidebar's busy marker covers it. Once he queues a message on it,
  it shows the Working row at once (clock from his message), before the turn
  takes the message; its work stays hidden. A message the turn sends him
  meanwhile goes above the Working row, among his own by send time (below).
  The TUI splits the live turn there, as the daemon stores it. His turn asleep in a long Chrono call (suspended, or
  Claude Code sleeping inside the call) shows no row, not even Working: the
  sidebar's sleeping marker covers it.
- Chat view, a reply (`reply_to`) has one dim quote row right above it,
  `▎ <excerpt…>`, the bar in the quoted author's colour (his accent, the
  agent's muted). No name is written, since chats are one-to-one (owner,
  Dec 11). It's always one row, no wider than a
  bubble. A reaction is the bare emoji under his bubble at its right edge,
  with no background (owner, Dec 11), never a row of its own (every view); a
  skin-toned emoji draws as its base emoji (terminals split the tone off). A turn the tools answered is quiet: its
  final text folds, but his own message in it always shows.
- Bubbles: his message is a right-anchored block at most ~70% of the pane wide,
  each row's text flush to its right edge (every view). `/chat-bubbles left`
  (`tui.chatBubbles`, TUI only) puts it at the left margin instead, text flush
  left; what hangs on its edge goes with it (his reply's quote, the reaction
  chip, the provenance, sending…, not-delivered and queue labels, his pasted
  images), also beside the Tasks panel (`bubbleLeft` anchors keep their
  column). The agent's messages don't move; the bubble background and the info
  line tell them apart. A sent message's row closes
  it: what follows stands one blank row below (in Chat, unless the next
  message joins its group).
- Chat view, only his own words are his bubbles: an automated prompt (a wake,
  another conversation's message, a restart's replay note) never shows, even
  when its turn ends as his reply. When his message joins a run already going
  (stamped with a start before his message) or a restart's replay resumes one,
  the run's unanswered earlier part is work, not a reply: text it wrote before
  he came in, or a reply his mid-stream message cut off, stays out of Chat
  (`turncollapse.ts` `continuesRun`). A reply he stopped and then followed with
  a new message stays: it was all he got.
- Chat view, sending while a turn runs: no queue prompt and no queue row. His
  message shows at once as an ordinary bubble, full colour, after everything
  sent so far and above the Working row. It stays there when the turn takes it
  (at the next tool call on Claude Code). Chat uses the first option from
  `queueTimingOptions` in `tui/src/queue.ts`, which is `steer` on OpenAI and
  `next-turn` elsewhere. Ctrl+O keeps the queue rows and timing choices.
- Chat view, every message (his and the agent's) sits in the order it was
  sent: live, after the turn, on reopen, on every client (owner, Dec 23 2026:
  "the chat view should have no trace of the fact of queuing"). It replaces
  the Dec 17 rule, delivery order, which put an update above a message he had
  already sent. Nothing in Chat may tell that a message waited: not its place,
  a jump when it is taken, dimming, a label, its group, day or times. A
  message that waited is stored after what the agent sent meanwhile, as the
  model saw it, with `metadata.queuedAt`, the queue entry's `createdAt`.
  `chatorder.ts` lists his waiting messages with the stored ones and puts each
  before the first message, reply or error later than it. It never goes above
  one of his own sent straight to an idle agent (stamped by his machine's
  clock). One the daemon hasn't confirmed yet is the newest. Waiting and
  taken messages take the same path through `buildMessageLines`, so delivery
  leaves the rows as they are. Display only: the transcript, the model's
  context, Ctrl+O and Ctrl+I keep the stored order and the queue.
- Ctrl+Q with his messages still waiting to steer (Claude Code waits for a
  tool boundary): the turn stops, and the next turn, started from the first
  of them, takes the others into its first request (`runAgentLoop`
  `drainQueuedFirst`, set by the orchestrator when the queued successor is his
  own message), so one turn answers them together, in order, never one turn
  each. The same holds for messages that came too late for a turn that ended.
- Chat view, a send the daemon refuses (idle or mid-turn, typed or voice): his
  bubble stays where he sent it, marked `✗ not delivered: <reason>`, and the
  text goes back to the prompt (mid-turn only into an empty one). It is a
  client-only entry in the history at the time he sent it (`sendecho.ts`
  `FailedSend`), so the reply that lands later and his next messages come
  after it, and a history snapshot puts it back in the same place. His next
  send in that conversation removes it (a resend replaces it).
- Any send (every view) goes to the newest message, as in a messaging app.
- A message sent while the link to the daemon is down shows at once with a
  dim `sending…` under it and no Working row. The TUI holds it (not the
  client's replay) and sends it once the link is back, its start time that
  moment, so Working and the reply's time leave the outage out
  (`sendecho.ts` `holdOfflineSend`/`flushOfflineSends`). A send the link
  dropped before the daemon answered is replayed by the client as before.
- A message sent while the model's provider isn't signed in shows at once
  with a dim `waiting for sign-in` under it, and one notice: `<provider> isn't
  signed in.` / `Sign in to send it:` / `/login <provider>` (only the chosen
  provider; with none chosen, those not signed in). Once that provider signs in
  or he switches to a signed-in model, it goes from that bubble, where he sent
  it, and the notice goes (`pendingauth.ts`).
- A new conversation shows the daemon's placeholder title `pending` in the
  top bar and the sidebar until its title lands (owner Dec 11: a blank name
  read as broken). While its draft is open, nothing in the sidebar list is
  marked current; the cursor shows again in the sidebar.
- While scrolled up in Chat, messages sent to him below the viewport
  count in one accent row over the bottom of the history pane,
  `↓ 1 new message` / `↓ 3 new messages`
  (`chatnewbelow.ts`). It goes when he reaches the bottom.
- Chat view, a reply taller than the pane lands at its first row when he was
  at the bottom (he never saw it stream in); one that fits follows the bottom
  (both slide in slowly enough to follow, [scroll regions](scroll-regions.md);
  `conversationscroll/chat.ts`, known by its text so a history snapshot of the
  same reply doesn't move the view).
- Chat view, a history shorter than the pane starts at the top, as in the
  messages view (owner Dec 11: top-aligned reads better). Only while older
  pages are still to come in does a short window sit right above the composer
  (`render.ts` `bottomAlignedViewportRows`), in any view, so opening a chat whose newest
  window is short (its older turns quiet work) draws the newest messages where
  they stay and the older ones fill in above. The older-history spinner appears immediately
  for navigation and when a page has no visible rows. Automatic paging above
  readable messages stays quiet for 500 ms (`CHAT_HISTORY_LOADING_DELAY_MS`).
- Opening one: the TUI sends `viewport.chat` and the daemon sizes an owner
  chat's opening window by what the chat shows (`history-pagination.ts`
  `estimateChatEntryRows`: his messages, sent messages, errors and replies of
  turns not stamped quiet; keep it in step with `planChat`), with up to four
  pages' bytes, so one round trip fills the pane and a cached copy paints
  whole. Short pages paint immediately and fill in above the newest
  messages. Restoring a saved position can still require older pages. The history
  cursor starts on the newest row of the conversation opened. An SSH switch
  without a cached copy clears the previous transcript and shows an animated
  `Loading...` row immediately. While older pages are still to come the oldest
  loaded message gets no day divider (where its day starts is not known yet).
- `[` / `]` stop on sent messages (the replies), and a sent message taller
  than the pane lands at its first row, also while its turn goes on.
- A relayed message of his (Discord, WhatsApp) shows only above an old reply
  to it that was stamped his reply (before send_user_message); otherwise it
  is answered where it came from and stays out.
- A view switch with the history cursor on screen keeps the cursor's row
  where it is on screen, also from the bottom.
- Switching views (Ctrl+O, Ctrl+I, Ctrl+Shift+I) keeps the place: a top row
  or cursor in work the new view folds away lands on the nearest row it
  still shows, after it, else before it (`chatscroll.ts`
  `preserveViewportAcrossViewChange`).
- Only conversations whose summary has `ownerChat: true` (not an app's, owner
  chat on; subagents too) open as a chat. Elsewhere Ctrl+O only folds the work
  and detailed views back. A conversation he starts is a chat from its first
  frame: the sidebar row the TUI adds before the daemon's summary arrives
  carries `ownerChat` when any listed conversation does, so its first turn
  never shows the messages view's Working and metadata rows.
- Chat pings only on `conversation_updated` with `ownerMessage: true`
  from `send_user_message`. An error stays visible in the transcript without
  pinging or increasing the new-message count. The other views also ping
  when a turn chain he joined finishes.
- Outside the chat view sent messages keep one dim row, `↗ 3:41pm`, and
  `· phone` when pushed, `· phone failed` when the push failed.
- Chat view, errors: while a turn answering him waits to retry a failed
  request, its Working row says so (`⠋ Working · retrying · 32s`; the `⟳`
  notice itself stays folded; every provider posts one through `onRetry`). An
  error or warning that ends a turn, his own stop (`✗ Interrupted`) and a local
  notice that stays in the chat (`Model set to …`) read exactly as with Ctrl+O
  (the same `renderSystemMessage` row: left-aligned, in the notice's own
  colour, a red `✗ …` for an error), a blank row on each side. The daemon
  still stores the turn's times and model on the `✗` entry. A stop that cut
  off a turn answering him stays under his message after he sends again, one
  or more messages (`turncollapse.ts` `revealOwnerInterrupts`); one in quiet
  work folds with it.
- His relayed messages (a Discord DM, a WhatsApp `/ai`) are notifications: they
  fold out of Chat like any other. With Ctrl+O the bubble drops WhatsApp's
  `/ai` command word, and the row under it names the chat it came from when
  that isn't a DM (`via WhatsApp | Mom`, `via Discord/paramount | DM`), its
  parts set apart with `|` like the metadata rows.

## Data and protocol

- `MessageMetadata.ownerReply?: boolean` (final assistant message of a turn).
- `MessageMetadata.kind = "sent_message"` on a system entry; its
  `metadata.sent = { route: "terminal" | "phone" | "chat", id, pushFailed?: true, images?, replyTo? }`
  (`pushFailed` on a `chat` route: he was away and the push command failed).
- `MessageMetadata.kind = "reaction"` on a system entry, `metadata.reaction = { emoji, target }`;
  `MessageMetadata.messageId` on his typed messages, `MessageMetadata.replyTo` on his replies.
- `send_message.replyTo?`, `queue_message.replyTo?`, `QueuedMessageInfo.replyTo?`: the chat id
  his message replies to; `user_message.replyTo?` the quote.
- `conversation_updated` carries `ownerTurnFailed: true` with `ownerTurnFinished`
  when the chain's last turn ended in an error.
- `message_complete` carries `ownerReply`; `system_message` carries the entry's
  metadata so live clients render it like history.
- Command `client_presence { focused: boolean | null, lastInputAt: number }`.
- `ConversationSummary.ownerChat?: true` (live, not persisted): every non-app
  conversation while owner chat is on, subagents included.
- `MessageMetadata.queuedAt?: number` on a user message taken from the queue
  (its entry's `createdAt`; `startedAt` is when it was delivered);
  `user_message.queuedAt?` carries it.
- Legacy: `MessageMetadata.kind = "agent_message"` (`metadata.agentMessage =
  { to, relation }`) marked a system entry copying an `exo message` into the
  sender's transcript. Not written since Dec 12 2026; the daemon leaves old
  ones out of display history and clients drop any they still get
  (`isLegacyAgentMessage`).
- `conversation_updated.ownerMessage?: true` when a message was sent (not a reaction);
- `user_message.messageId?` names his chat message's id;
  `conversation_updated.ownerReply?: true` when a turn ended as his reply.
- Config `ownerMessages { enabled?, push?: { command: string[], timeoutMs? }, awayAfterMs? }`;
  `enabled: false` turns it all off (no stamps, no tool, no chat view).
- History paging is unchanged: a page sized for the messages view can come in
  short in the chat view, and the TUI pages older history in as it scrolls.

All additive: old TUIs show sent entries as a muted notice and quiet replies as
today (only unread changes); new TUIs on an old daemon get no `ownerChat` flag
and keep today's view.

## Migration

None. Old history has no stamps and renders as it does today in every view.

## Risks

- **The model stays silent when it should speak.** Mitigation: the description;
  quiet turns stay one keypress away; errors stay visible in Chat. Watch the
  first days: if Paramount misses things, that is prompt work, not code.
- **The model answers in its final text** instead of the tool: he doesn't see
  it in Chat. The description says the final response is a work log he sees
  only if he opens it; the `unanswered` log line shows which models do it.
- **Presence wrong** (focused but walked away): he gets the phone push too,
  never neither.
- **Interrupted owner turns**: the next turn sees his message in its context
  and answers it with the tools like any other.
