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
- Chat view, live turn: an owner turn shows today's Working row with its latest
  step; a quiet turn shows only the Working row (`⠋ Working · 7 tool calls`),
  the chat's "typing…".
- Only conversations whose summary has `ownerChat: true` (top-level, not an
  app's, owner chat on) open as a chat. Elsewhere Ctrl+O only folds the work
  and detailed views back.
- Sent messages ping like a finished owner turn (`conversation_updated` with
  `ownerMessage: true`); quiet turns never ping.
- Sent messages render as the agent's text with one dim line under them:
  `↗ 3:41pm` and, when pushed, `· phone`.

## Data and protocol

- `MessageMetadata.ownerReply?: boolean` (final assistant message of a turn).
- `MessageMetadata.kind = "sent_message"` on a system entry; its
  `metadata.sent = { route: "terminal" | "phone" | "chat", images? }`.
- `message_complete` carries `ownerReply`; `system_message` carries the entry's
  metadata so live clients render it like history.
- Command `client_presence { focused: boolean | null, lastInputAt: number }`.
- `ConversationSummary.ownerChat?: true` (live, not persisted).
- `conversation_updated.ownerMessage?: true` when a message was sent.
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
