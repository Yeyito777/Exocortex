# Owner chat: the agent chooses when to message the owner

Code: `daemon/src/owner-chat.ts` (stamp, presence, push),
`daemon/src/tools/send-user-message.ts` (the tool), `tui/src/turncollapse.ts`
`planChat` (the chat view), `tui/src/presence.ts`. Tests:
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

A top-level conversation is a chat between the owner and the agent.

1. **Turn origin.** A turn the owner's own message started or joined (typed, or
   his Discord/WhatsApp message relayed by a notification) is an *owner turn*.
   Its final response is the reply, exactly as today. A message from him can
   never go unanswered: the first turn to finish cleanly after it answers it.
2. **Every other turn** (external notification, Chrono wake, subagent report,
   another conversation's `exo` message, background-task completion, goal
   continuation) is *quiet*: its final response is a work-log entry. It stays in
   the transcript, the model's context and every API, but the default view
   folds it away, it marks nothing unread and it never pings.
3. **One tool reaches the owner from any turn:** `send_user_message`. What it
   sends is a message in the chat: it marks the conversation unread and, when
   the owner is away from the terminal, goes to his phone through a configured
   push command (for him: a Discord DM from `paramount`).

Subagents and app conversations are unchanged: a subagent's final response is
its report to its parent (exo notify-parent), and an app reads final responses
through the app API. Neither is offered the tool nor gets quiet turns.

### Who answered the owner (`ownerReply`)

When a turn finishes cleanly (not aborted, not suspended in a Chrono sleep) in
a qualifying conversation, the daemon stamps its final assistant message:

- `metadata.ownerReply = true` when an owner message is still waiting: scanning
  back through the transcript, an owner message comes before any assistant
  message with an `ownerReply` stamp;
- `metadata.ownerReply = false` otherwise (a quiet turn).

Unstamped messages (history from before this change, interrupted turns,
suspended sleeps) are skipped by the scan, so:

- a turn a restart or an error interrupted leaves his message waiting, and the
  replay's final response becomes the reply;
- an owner turn suspended in a long Chrono sleep is answered when it resumes;
- an owner message delivered mid-turn into a wake's turn makes that turn's end
  the reply;
- the first automated turn after deploy finds his last message unstamped and is
  shown once (never hides anything that was shown before).

Clients follow the stamp; they never re-derive it for committed turns. The TUI
runs the same scan (shared code) only to style the live turn.

### Automated input never joins his turn

A turn that answers the owner ends in his reply, so nothing automated (a
notification, a Chrono wake, another conversation's `exo` message, a subagent
report) is steered into it: queued next-turn input that is not his own waits
in the queue until his turn ends, then runs as its own quiet turn
(`orchestrator.ts` `joinsTurn`). Before this, a subagent's message joining at a
tool boundary carried his turn on, and its answer to the subagent became his
reply. His own messages (typed or relayed) still join any turn, which makes a
quiet turn his. One exception: a turn waiting in a long Chrono sleep or wait
still wakes on automated input, since that is what it waits for (a subagent he
asked for reporting back), and the turn's end stays his reply.

Turns stamped before that fix are repaired once at daemon start
(`owner-reply-restamp.ts`, run from `main.ts` before any turn resumes): where
automated input joined his turn right after a finished answer (text, no tool
call), that answer becomes his reply (`ownerReply: true`) and the turn's end,
which answered the input, goes quiet (`ownerReply: false`). Input that came in
mid-work is left alone. The run's report is `config/data/owner-reply-restamp-v1.json`
(its presence stops later runs; a failed conversation leaves no marker, so the
next start retries) and the old stamps are kept under
`config/data/repair-backups/owner-reply-restamp-*/`.
`scripts/dev/owner-reply-restamp-dryrun.ts` lists what it would change, read-only.

### Why not Claude Code's brief mode

Claude Code has `SendUserMessage` (brief mode: every reply goes through the
tool, the chat view shows only those) and `PushNotification`. Both are
Claude-only and Claude Code's own UI; Exocortex runs Claude Code headless and
also runs OpenAI and Gemini conversations. So the tool is an Exocortex host
tool (same path as `exo`, `chrono`, `attach`), named after `SendUserMessage`
so Claude models bring what they know, and the reply rule stays "final text
answers the owner" so models that never saw brief mode need nothing new.
`PushNotification` is disabled in Exocortex's Claude Code sessions: it can't
reach him from a headless process and would be a second, broken route.

## The tool

```
send_user_message(message: string, attachments?: string[])
```

- Allowed in any turn of a top-level, non-app conversation (owner turns too:
  progress on a long job he walked away from).
- Not offered to subagents (their surface leaves it out; a call that slips
  through after a reparent is refused with a pointer to their parent).
- Effects: a display-only transcript entry (system role, `kind:
  "sent_message"`, its own timestamp and route) that renders as the agent's
  message in every view; the conversation is marked unread unless a client is
  viewing it; the owner is notified (TUI ping when present, push command when
  away). The model sees only its own call and a short result naming the route.
- Attachments are stored like `attach` (content-addressed) and shown under the
  message; the push command gets their paths.

### Model-facing text (needs the owner's OK)

Tool description (the only prompt text added):

> Send the user a message. It shows in their chat as a message from you, marks
> this conversation unread and, when they are away from the terminal, reaches
> their phone. Your final response already answers their own messages; when
> something else started the turn (a notification, a wake, another
> conversation), the final response goes only to the work log, which they read
> only when they choose to. Use this for what such a turn found that they
> should know or act on, not for routine progress.

Parameters: `message` "Markdown, as a short chat message: the point first."
`attachments` "Image or video file paths to show with it."

Results the model sees:

- `Sent. The user is at the terminal.`
- `Sent; the user is away, so it also went to their phone.`
- `Sent to their chat; the user is away and the push to their phone failed (<reason>).`
- `Sent to their chat. The user is away and no phone route is configured; they see it when they return.`
- In a subagent: `Nothing was sent: this conversation doesn't talk to the user
  directly. As a subagent, your final response is your report to your parent
  conversation; use exo message to reach it sooner.`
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

Proposed config for him (in his config.json, not the repo):

```json
"ownerMessages": { "push": { "command": ["discord", "-a", "paramount", "send", "1031060518775038003"] } }
```

## Views and keys

Four depths, each a superset of the one before:

| View | Shows | Key |
|---|---|---|
| **Chat** (new default) | his messages, replies to him, sent messages, errors | |
| **Messages** (today's default) | + quiet turns' final responses, notifications folded as today | Ctrl+O toggles Chat ↔ Messages |
| **Work** (today's Ctrl+O) | + thinking, tool calls, notifications in full | Ctrl+I toggles |
| **Detail** (today's Ctrl+I) | + tool output | Ctrl+Shift+I toggles |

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
  `Opus-5.5 | 6m 34s | 8:17am`. A sent message reads `↗ Opus-5.5 | 2m 5s |
  8:29am | phone` (`| phone` when pushed, `| phone failed` when he was away
  and the push failed), its time from its turn's start (or his message, when
  he joined the turn later) to the send. A reply's time, and its Working row's,
  is how long he waited: from his oldest message the turn answers, or the
  turn's start when that is later (his message waited in the queue). A turn he
  joins, one his message wakes and one a daemon restart replayed all count
  from his message, the replay with its downtime. A turn answering nothing of
  his counts its own time (`conversation.ts` `chatTurnMetadata`,
  `turncollapse.ts` `ownerWaitingSince`). No throughput or token counts
  (`metadata.ts` `renderChatMetadata`).
  Model names as everywhere else: `Opus-5.5`, `GPT-5.4`, `DeepSeek V4 Pro`
  (`shared/src/model-display.ts`). Short of room the row drops the model,
  then the time working; the clock stays.
  The clock has no day: a centred dim day row (`Today`, `Yesterday`, the
  weekday within the week, `Dec 8`, `Dec 8 2025`), a blank row on each side,
  leads the first shown message of each local day, the top of the loaded
  history included; a day of only quiet work gets none. A reply counts on the
  day of its clock. The other views keep `yesterday 9:12pm` on their rows.
- Chat view, live turn: a turn answering him shows one dim row,
  `⠋ Working · 16s` (since his message), and none of its work or streaming text: the
  reply appears when it is in. A quiet turn shows nothing, not even a blank
  row; the sidebar's busy marker covers it. A message the turn sends him
  meanwhile goes in above the Working row, in time order with his own, where
  it stays when the turn ends (the TUI splits the live turn there, as the
  daemon stores it). His turn asleep in a long Chrono call (suspended, or
  Claude Code sleeping inside the call) shows one row instead:
  `◉ Waiting for the TA's reply · 1m of 6m`, the call's `what` and its time,
  the glyph in the sidebar's sleeping yellow.
- Bubbles: his message is a right-anchored block at most ~70% of the pane wide,
  its text left-aligned inside (every view). A sent message's `↗` row closes
  it: what follows stands one blank row below.
- Chat view, only his own words are his bubbles: an automated prompt (a wake,
  another conversation's message, a restart's replay note) never shows, even
  when its turn ends as his reply. When his message joins a run already going
  (stamped with a start before his message) or a restart's replay resumes one,
  the run's unanswered earlier part is work, not a reply: text it wrote before
  he came in, or a reply his mid-stream message cut off, stays out of Chat
  (`turncollapse.ts` `continuesRun`). A reply he stopped and then followed with
  a new message stays: it was all he got.
- Chat view, sending while a turn runs: no queue prompt and no queue row. His
  message shows at once as an ordinary bubble, full colour, right after his
  last one and above the Working row, where it stays when the turn takes it
  (Claude Code only at its next tool boundary). It is queued with
  `CHAT_SEND_TIMING` (`tui/src/queue.ts`), "next-turn" (the queue's "next
  turn"): it steers into the running turn at its next boundary, so a quiet
  turn it joins becomes his reply. Flip that one constant to "message-end" to
  have it wait and start the next turn instead. A turn asleep in a long Chrono
  call is woken either way, as before. Ctrl+O's view keeps the queue rows,
  their timing and the choice.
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
- A new conversation has no name until its title lands: the daemon's
  placeholder title `pending` shows as nothing in the top bar and the sidebar
  (`messages.ts` `isPendingTitle`). While its draft is open, nothing in the
  sidebar list is marked current; the cursor shows again in the sidebar.
- Chat view, scrolled up: each message to him that lands below (a reply, a
  sent message, an error ending his turn: the same events that ping) is
  counted in one accent row over the bottom of the history pane,
  `↓ 1 new message` / `↓ 3 new messages`
  (`chatnewbelow.ts`). It goes when he reaches the bottom.
- Chat view, a reply taller than the pane lands at its first row when he was
  at the bottom (he never saw it stream in); one that fits follows the bottom
  (`conversationscroll/chat.ts`, known by its text so a history snapshot of the
  same reply doesn't move the view).
- Chat view, a history shorter than the pane sits right above the composer,
  the empty rows above it (`render.ts` `bottomAlignedViewportRows`); any view
  does while older pages are still to come in, so opening a chat whose newest
  window is short (its older turns quiet work) draws the newest messages where
  they stay and the older ones fill in above. The older-history spinner shows
  only once a page has taken 500 ms (`CHAT_HISTORY_LOADING_DELAY_MS`), never
  under a day row of its own.
- Switching views (Ctrl+O, Ctrl+I, Ctrl+Shift+I) keeps the place: a top row
  or cursor in work the new view folds away lands on the nearest row it
  still shows, after it, else before it (`chatscroll.ts`
  `preserveViewportAcrossViewChange`).
- Only conversations whose summary has `ownerChat: true` (top-level, not an
  app's, owner chat on) open as a chat. Elsewhere Ctrl+O only folds the work
  and detailed views back. A conversation he starts is a chat from its first
  frame: the sidebar row the TUI adds before the daemon's summary arrives
  carries `ownerChat` when any listed conversation does, so its first turn
  never shows the messages view's Working and metadata rows.
- Pings, chat view: only a message to him, that is a turn ending as his reply
  (`conversation_updated` with `ownerReply: true`, sent even while queued turns
  carry the chain on) or a sent message (`ownerMessage: true`). Before, the
  ping came at the end of a turn chain he had typed into, so quiet turns queued
  behind his reply delayed it to after their work. The other views keep that
  chain-end ping. Sent messages ping in every view. A turn answering him that
  ends without a reply (an error, `ownerTurnFinished` with no `ownerReply` in
  that chain) pings once as the reply would have.
- Outside the chat view sent messages keep one dim row, `↗ 3:41pm`, and
  `· phone` when pushed, `· phone failed` when the push failed.
- Chat view, errors: while a turn answering him waits to retry a failed
  request, its Working row says so (`⠋ Working · 32s · retrying (3/7)`; the
  `⟳` notice itself stays folded). An error that ends a turn reads as that
  turn's outcome: a red `✗`, the words dim, a blank row above, and the turn's
  row under it (`DeepSeek V4 Pro | 1m 5s | 6:52am`; the daemon stores the
  turn's times and model on the `✗` entry). A stop he made himself
  (`✗ Interrupted`) is all dim with no row under it, and a stop that cut off a
  turn answering him stays under his message after he sends again
  (`turncollapse.ts` `revealOwnerInterrupts`); one in quiet work folds with it.
- Chat view, his relayed messages: the bubble drops WhatsApp's `/ai` command
  word, and the row under it names the chat it came from when that isn't a DM
  (`via WhatsApp | Mom`, `via Discord/paramount | DM`), its parts set apart
  with `|` like the metadata rows.

## Data and protocol

- `MessageMetadata.ownerReply?: boolean` (final assistant message of a turn).
- `MessageMetadata.kind = "sent_message"` on a system entry; its
  `metadata.sent = { route: "terminal" | "phone" | "chat", pushFailed?: true, images? }`
  (`pushFailed` on a `chat` route: he was away and the push command failed).
- `message_complete` carries `ownerReply`; `system_message` carries the entry's
  metadata so live clients render it like history.
- Command `client_presence { focused: boolean | null, lastInputAt: number }`.
- `ConversationSummary.ownerChat?: true` (live, not persisted).
- `conversation_updated.ownerMessage?: true` when a message was sent;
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
- **The model double-sends** (tool + final text on an owner turn). The
  description says the final response already answers him.
- **Presence wrong** (focused but walked away): he gets the phone push too,
  never neither.
- **Interrupted owner turns** stay "waiting" until a clean finish; the next turn
  (even a wake) then shows as the reply. Shown, not lost.
