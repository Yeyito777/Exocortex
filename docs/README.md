# Exocortex documentation

For installation, authentication, updates, and supported platforms, see the
[root README](../README.md).

## Architecture and operations

The Bun workspace has three packages: `shared/` defines the domain and IPC
types, `daemon/` owns assistant execution and persistence, and `tui/` is the
terminal client. The separate `exo` CLI is an external tool, not a workspace
package. Clients exchange newline-delimited JSON with the daemon; `/ssh`
selects another daemon without moving client-side UI operations to that host.

- [Direct daemon commands](daemon-ipc.md) and the
  [wire specification](../shared/src/protocol.ts)
- [Architecture roadmap](architecture-roadmap.md)
- [SQLite conversation storage](sqlite-conversation-store/README.md)
- [Conversation display pages](conversation-display-pages.md)
- [Conversation workspaces](conversation-workspaces.md)
- [Conversation history cache](ssh-history-cache.md)
- [SSH connection reuse](ssh-connection-reuse.md): one shared OpenSSH
  connection per `/ssh` alias, and its security tradeoff
- [/proxy: another machine's provider login](provider-proxy.md)
- [Several Claude accounts](claude-accounts.md)
- [Gemini (Antigravity CLI)](gemini.md): Gemini on a Google AI Pro/Ultra plan
- [OpenAI on the Codex harness](codex-harness.md): `providers.openai.harness: "codex"` runs OpenAI turns on Codex's app-server (API key)
- [Switching models across providers](model-switching.md): what `/model` carries between Claude, GPT, Gemini and the API providers
- [Owner chat](owner-chat.md): top-level conversations as a chat; the agent
  reaches you with `send_user_message`, on your phone when you're away
- [Goals](goals.md)
- [Scratchpad](scratchpad.md): `scratchpad.ansi` (shown as drawn) or
  `scratchpad.md` (a plain list) in a conversation's workspace, shown below the
  Tasks panel
- [Delegation models](delegation-models.md)
- [Local links](local-links.md)
- [Inline images](inline-images.md), and attached `.ansi` drawings
- [Video attachments](video-attachments.md): attach videos, play them inline in st
- [Macros](macros.md)
- [Update status](update-status.md)
- [Test daemons and the main daemon](dev-daemons.md): start/stop worktree
  daemons by PID (`scripts/dev/testd`), never by `pkill` pattern
- [Network outages](network-outages.md)
- [TUI stall profiling](tui-stall-profiling.md): measure main-thread freezes
  with a real TUI, over a simulated or real `/ssh` link, against a read-only
  tap of a live daemon
- [Scroll regions](scroll-regions.md): how the TUI scrolls the conversation
  pane. On by default; set `"tui": { "scrollRegions": false }` in
  `config/config.json` and restart the TUI to turn it off.
- Status line resources block: CPU and memory of the machine running the
  daemon. Its GPU and VRAM column is off by default; set
  `"tui": { "resourcesGpu": true }` in `config/config.json` and restart the TUI
  to show it. Open the block to see owners and expand projects, rounds and
  processes. The panel averages CPU while open (six-second half-life) and
  keeps near-ties in their prior order. RAM is live. The bars compare each
  row with the largest owner for the selected column, with a 5% CPU minimum
  for the scale. Project totals include only owners in the daemon's top 60.
- Sidebar indicators: a row's activity dot (`◉`), subagent (`◆`), Chrono
  (`◷`) and command (`$`) counts, star (`★`) and mark emoji sit at the row's
  right end, one column in from the border, or one space left of the mute
  bell, in mirrored order so the dot is outermost (`build  ★ $ ◷ 2◆ ◉`). A
  collapsed folder counts its children by the dot each row shows: blue for
  streaming, yellow for waiting, green for unread (`📁 work/ 6  2◆ ◉ 3◉
  2◉`: yellow, blue, green, green outermost); the green count replaces the
  red unread badge. A name too long for the row is cut where it would meet
  them, so they stay whole. Set each kind of row with `"tui": {
  "sidebarIndicators": { "folders": "after", "conversations": "before" } }`
  in `config/config.json` and restart the TUI, or step both with `<` / `>` in
  the sidebar: `right` (default), `after`
  (right after the name, folder dots green, blue, yellow first: `📁 work/ 6
  2◉ 3◉ ◉ 2◆`, `build ◉ 2◆ ★`) or `before` (ahead of the name; a folder
  keeps its icon first, then the same dots and tasks in after's order:
  `📁 2◉ 3◉ ◉ 2◆ work/ 6`). In the Chat view the activity dots give way to
  a red count of messages for you since you last read each conversation, at
  the row's right end as Discord's (`99+` past 99); a collapsed folder sums
  its unmuted children's. Messages (Ctrl+O) and Work/Detail (Ctrl+I) keep the
  dots. A muted conversation, muted
  itself or through a folder, shows no activity dot (blue, yellow or green)
  and no `◆`/`◷`/`$`, only its bell, star and mark; a muted folder shows none
  of its conversations' activity, and a collapsed folder leaves its muted
  conversations' activity out (its count still includes them). The Tasks
  card still shows a muted subagent's activity. A counted glyph shows alone
  for one and with its count first for more (`2◆`, `3◷`, `99+$` past 99), in
  the sidebar and in the Tasks, Subscriptions and Scratchpad card headers
  (`3D`, `2✗`, `2✓`).

## Conversation references

Paste a conversation ID into the prompt to see its title in accent-coloured
brackets, like `[Mac setup]`. Chat messages use the same display. Moving inside
the ID in the prompt reveals the original text for editing. Sending a message
or yanking a reference with `yiw` uses the ID, even when two chats share a
title. IDs without a known title stay visible.

## Keyboard reference

The implementation in [keybinds.ts](../tui/src/keybinds.ts) and
[focus.ts](../tui/src/focus.ts) is authoritative.

| Key / command | Action |
|---|---|
| `Enter` | Send message. During a running turn outside chat, choose **steer now** (interrupt generation immediately, OpenAI only), **next turn** (join at the next tool boundary), or **message end** (wait for the turn to finish). The first available option is selected. A sent message shows at once, also over `/ssh`, and stays put until the daemon confirms it. If a turn the daemon started meanwhile (a notification, a wake) got there first, it is queued for that turn's end; any other rejection puts it back in the prompt with the reason. Right after editing a message, it is sent as soon as the rewind lands |
| `Ctrl+Q` | Abort current stream |
| `Ctrl+A` | Move the running shell command to the background, or end the running wait (a chrono sleep or wait, a shell poll); the turn carries on |
| `Ctrl+C` | Quit |
| `Ctrl+M` | Toggle sidebar |
| `Ctrl+J` / `K` | Cycle focus between sidebar and chat |
| `Ctrl+N` | Toggle history cursor |
| `Ctrl+P` / `Ctrl+Shift+O` | New conversation (in the open folder; with `/folders tree`, in the expanded folder the sidebar cursor is on or inside, otherwise the top level). The accent-colored `│` marks the destination folder in the tree |
| `Shift+Up` / `Shift+Down` | Step up or down within the selected provider. Claude follows Sonnet medium → Opus high → Opus xhigh → Fable high → Fable xhigh. Codex uses only the newest Astra and Gemini uses only the newest Neon. Both step through supported effort levels from the current effort, even when switching from another model. While the conversation streams, a model switch (this or `/model`) waits for the turn to end and takes effect before the next one starts: the daemon holds it, so every attached TUI shows it (the label dimmed on the waiting model) and it survives restarts. The ladder steps on from the waiting model, and stepping back to the running one drops it; effort-only steps apply at once |
| `Ctrl+O` | Chat view or messages view (saved in `tui.showAllMessages`). A top-level conversation opens as a chat ([owner chat](owner-chat.md)): your messages, the replies to them, what the agent sent you with `send_user_message` and errors. Each message to you has one dim row under it, `Opus-5.5 | 6m 34s | 8:17am` (a sent one `↗ … | phone` when it also went to your phone). Turns something else started (a wake, a notification, another conversation) are quiet work and leave no row, even while they run; a reply on its way shows `⠋ Working · 16s`. A message sent while a turn runs shows at once as sent, with no queue prompt (it steers immediately on OpenAI and joins at the next tool boundary on other providers), and Chat pings only when an agent sends you a message with `send_user_message`. `Ctrl+O` shows every turn's final response as well, and everything the agent was told: notifications, wakes, messages from its subagents, and what only the model gets (your machines, `/proxy`, the goal, the agents in its folder, Claude Code's reminders; see [hidden messages](hidden-messages.md)), each an automated bubble cut to at most 4 lines, with why it is there below it: `⚙ Chrono`, `⚙ Your machines`, `⚙ Notification · from Discord/paramount · DM`. From the work or detailed view it folds everything back to the chat in one press. Subagents' and apps' conversations have no chat: there it only folds |
| `Ctrl+I` | Show or fold every turn's work (saved across conversations and restarts in `tui.showTurnWork`). Folded, the history reads like a plain chat (the messages view; a top-level conversation opens in the chat view, see `Ctrl+O`): your messages (including your relayed Discord/WhatsApp messages, attachments as `📎 name` / `🎤 voice message`), prompts another conversation sent (a parent's delegation or follow-up; in the automated bubble colour, labelled `⚙ Exo delegation · from <title>`; only your own words get your bubble's colour) and the replies with their metadata line, plus images the `attach` tool added (also before a message delivered into the turn after them). Tool calls, interim text, background turns with no reply and informational notices (`✗ Daemon restarted`, `✗ Interrupted` once your next message or a replay follows it, `⟳ … retrying`, `--- Compaction finished ---`, account-switch notices) leave no row; errors and warnings stay in view. A reply split by its turn's last tool calls (the answer, then a call such as a scratchpad write, then a line or nothing) keeps its first part and those calls in view when that part is 200+ characters and longer than what follows, or 500+ characters whatever follows. Nothing in the history opens on its own: `Ctrl+O`, `Ctrl+I` and `Ctrl+Shift+I` are the only ways to see folded work. The running turn shows `⠋ Working · 7 tool calls` above its newest step; a message delivered into it neither resets the count nor drops the last command, which stays until the next step starts. Queued notifications and subagent messages wait out of sight (a parent conversation's queued prompts stay in view). `Ctrl+I` and `Ctrl+Shift+I` show automated messages whole. `/` search finds folded work as well: when the next match is folded, it switches to the `Ctrl+I` view (which stays on) and lands on it |
| `Ctrl+Shift+I` | Detailed view: every turn's work with full tool output. Terminals without the kitty keyboard protocol send `Tab` for `Ctrl+I` and nothing distinct for `Ctrl+Shift+I`, so in the history `Tab` does what `Ctrl+I` does and `Shift+Tab` what `Ctrl+Shift+I` does |
| `Shift+J` / `Shift+K` | In sidebar, move the cursor down / up an eighth of the visible list (as in the history), stopping at the ends |
| `t` / `Shift+T` | In normal mode, open the next conversation with the green finished-and-unread dot below / above the sidebar cursor (the open conversation when the cursor is on no listed row), wrapping around (rows in collapsed folders are skipped) |
| `m` / `Shift+M` | In sidebar normal mode, `m` stars the selected conversation (or unstars it). `Shift+M` marks it unread (the green dot), or read when it already is; muted conversations stay read. Mute is in its `;` menu |
| `Escape` | Normal mode (vim) |
| `i` / `a` | Insert mode (vim) |
| `v` / `V` | Visual / visual-line mode |
| `Tab` | In prompt insert mode, complete a popup/path or insert a four-space soft tab |
| `Backspace` / `Delete` | Remove an adjacent four-space soft tab in one press |
| `>>` / `<<` | Shift prompt lines right / left by four spaces |
| `{` / `}` | In chat normal mode, focus history and jump among user-message starts |
| `[` / `]` | In chat normal mode, focus history and jump among final AI-response text blocks |
| `[` / `]` | In sidebar normal mode, move the cursor to the previous / next folder row, wrapping around (nested folders included; a collapsed folder's contents are skipped) |
| `Shift+H` / `Shift+L` | In sidebar normal mode, move the cursor to the previous / next conversation that is streaming (blue) or waiting (yellow: a long Chrono sleep or wait, the global idle gate, a provider wait), wrapping around; conversations in collapsed folders count too, and landing on one opens its folders; folders, green finished-unread rows and muted conversations are skipped |
| `<` / `>` | In sidebar normal mode, move the activity and task indicators one step left / right through `before`, `after` and `right` (folder and conversation rows together), stopping at the ends; saved to `tui.sidebarIndicators` |
| `o` | In sidebar normal mode, move the selected item (or the visual selection) out of the open folder, just above that folder in its parent |
| `;` | In history visual mode, quote selection into the draft |
| `;` / right click | On a sidebar conversation or folder, open its actions menu (a folder's starts on Edit instructions) |
| `g a` | In normal mode (prompt, history or sidebar), open the Accounts screen |
| `g i` | In normal mode (prompt, history or sidebar), open the instructions picker, like bare `/instructions` |
| `g p` | In normal mode (prompt, history or sidebar), open or close the resources breakdown, like a click on the status line's resources block |

In prompt normal mode, `3>>` shifts three lines once. In visual modes, shifts
apply to every selected logical line and return to normal mode. Shifts support
undo/redo; outdenting removes at most four leading spaces without removing text.

## Instructions

Instructions are not shown in the chat. `/instructions` (or `g i` in normal
mode) opens a picker of the
three scopes: **Conversation** (this chat only), **Folder** (every chat in the
conversation's folder; `;` or a right click on a sidebar folder, then Edit
instructions, opens it directly) and
**Global** (every conversation). Each row shows the first
line and size, or `empty`. `j`/`k` (or `1`–`3`) choose, `Enter` edits, `Esc`
closes.

The editor is a centred card with the prompt's Vim keys (insert, normal, visual,
motions, operators, undo/redo). `:w` or `Ctrl+S` saves, `:wq`/`:x` saves and
closes, `:q` closes (refused with unsaved changes), `:q!` discards; `Esc` in
normal mode closes, asking once more when there are unsaved changes. Closing the
editor leaves `/instructions` altogether rather than returning to the picker. Saving an
empty document clears that scope. Global saves are refused if `config/system.md`
changed since it was opened; `:w!` overwrites it.

Global instructions are two files, sent in this order: `config/system.base.md`,
the tracked upstream base every install gets, and `config/system.md`, this
install's own additions, which git ignores. The Global editor edits only
`config/system.md` and shows the base above it, read-only, under its own rule.
Agents edit the base only when the user explicitly asks; edits made through
`/instructions` (or by agents to `config/system.md`) stay on this machine. Edits
to either file apply to the next request without a restart. On start the daemon
removes sections of `config/system.md` that are identical to a base section (left
over from when it held the base too), after copying it to
`config/system.md.pre-split-<time>.bak`; sections you changed are kept.

Everything acts locally first, so it feels the same over `/ssh`: the TUI keeps
each scope's text (fetched in the background once a conversation has been open
a second, and kept current by the daemon's update events), the picker shows it
at once and re-checks it in the background, and saves update the preview and
close straight away while the daemon write follows. A save is sent only when
the TUI knows the daemon still has the text the edit started from; otherwise it
waits for a check and fails rather than write over newer text. A failed save
rolls the preview back and says why: in the open editor, on the picker row, or,
once `/instructions` is closed (as after `:wq`), in a notice in the chat.
Opening that scope again brings the unsaved text back. If the link drops before a save is confirmed, the TUI reads the scope back
after reconnecting: the save is kept if it landed, sent again if the old text is
still there, and failed (text kept) if it changed elsewhere meanwhile.

`/instructions tools` (or `t`) shows what the model is told about each tool on
this conversation's route, the same way on every route: each built-in tool's
Description (its schema description) and Hint (system prompt; under Claude
Code, the exocortex MCP server's instructions), and each external tool's Hint
(its manifest `systemHint`). `]]`/`[[` move by tool, `}`/`{` by group, and
`Enter` or `gf` says which file the text under the cursor lives in. The text
under each label is editable in the same editor; tool headers, labels and the
route line are fixed, and an edit that would change them is refused. An empty
hint means no hint. `:w` sends only the changed blocks to the daemon, which
writes them (a built-in tool's `daemon/src/tools/text/<tool>.<kind>.md`, or
the external tool's `manifest.json`), commits exactly those files in their own
repository, pulls and pushes; the status line then says `committed <hash> +
pushed`, or why not (a failed push keeps the local commit). `:wq` closes once
saved and reports in the chat; `:w!` overwrites a block that changed since the
view was opened. The next turn of every conversation uses the new text without
a restart. Over `/ssh` the remote daemon writes and commits in its own
checkout.

## Slash commands

`/help` lists the same commands; the registry in
[commands.ts](../tui/src/commands.ts) is authoritative, and a test keeps this
table in step with it.

| Command | Action |
|---|---|
| `/help` | List the commands |
| `/quit` / `/exit` | Exit |
| `/new` | Start a new conversation |
| `/account [<openai-email>]` / `/account claude [add <name> [config-dir] \| remove <name>]` | List or switch OpenAI accounts; list, add or remove Claude accounts ([Claude accounts](claude-accounts.md)) |
| `/accounts` | Accounts screen: every Claude, OpenAI and Gemini account with its state and usage (also `g a` or click the usage block) |
| `/replay` | Run the assistant again on the history as it stands, without a new message; `/queue [target] /replay` defers it |
| `/btw <query>` / `/btw close` | Ask a read-only aside in a side panel, or close it |
| `/compact` | Compact the context now; `/queue [target] /compact` defers it. For Claude Code this starts a fresh session from the checkpoint |
| `/rename [title]` | Rename the conversation, or generate a title |
| `/model [<provider>] <model> [<effort>] [<speed>]` | Show the catalog with `/model` or switch with e.g. `/model astra xhigh fast` or `/model opus max`. Speed can be `fast`, `ultrafast`, or `off` |
| `/default-model [current \| reset \| <provider> <model> <effort> <fast>]` | Show or set the defaults for new conversations |
| `/trim [messages\|thinking\|toolresults <n>]` | Trim old context; a resumed Claude Code session keeps it, so use `/compact` there |
| `/effort [level]` | Show or set reasoning effort. Also works inline. [Persistent](codex-models.md) is available on supported OpenAI models using the Codex harness. |
| `/fast [on\|off]` / `/ultrafast [on\|off]` | Toggle OpenAI's fast or ultrafast tier; also prompt modifiers |
| `/queue [conversation\|folder\|duration]` | In a message or before `/replay`/`/compact`: send once the scope is idle or the delay passes |
| `/goal [pause\|resume\|complete\|clear\|max-time <duration>] [objective]` | Set or manage a persistent goal ([Goals](goals.md)) |
| `/chrono list\|cancel\|in\|at\|every …` | Schedule a message or shell command ([Chrono](chrono.md)) |
| `/convo` | Copy the conversation's title, id, model and dates to the clipboard |
| `/tokens [days]` / `/tokens models\|providers\|sources [days]` / `/tokens cost` | Context meter and usage windows for the open conversation, then token heatmap, totals, breakdowns, or what the usage would cost at API list prices (today, week, lifetime; by provider and model). Cost is measured per request at its exact rate; older totals recorded without one are estimated from stored token counts (a range where the totals do not say the rate); models with no published API price are listed as unpriced. Rates and their sources: `shared/src/token-pricing.ts` |
| `/usage reset` | Spend an earned OpenAI usage-limit reset |
| `/time [n]` | Timestamp of the latest (or nth-latest) chat message |
| `/audio [on\|off]` | Send speech directly to GPT-6.3 Astra. Enabled by default. The TUI saves your preference locally. Sent recordings and transcripts stay in the daemon’s `voice/` data directory after chat deletion. Press Enter during recording, during transcription or after. History shows the transcript with a `🎤 Audio` label. Editing dictated words sends the edited text instead. Other models use ordinary dictation. |
| `/diagnostics [on\|off]` | Show output-token counts in response metadata |
| `/clock [12h\|24h]` | Show or set the clock that replaces a finished response's duration in its metadata (`2:03pm` by default, `14:03` for 24h; saved as `tui.clock`) |
| `/chat-bubbles [left\|right]` | Show or set which side your messages sit on: at the right with their text right-aligned (default) or at the left with it left-aligned; quote rows, reaction chips and labels follow the bubble (saved as `tui.chatBubbles`) |
| `/theme [name]` | Show or set the theme |
| `/folders [tree\|navigate]` | Expand sidebar folders in place (`l` expands, `h` collapses, `Enter` toggles; the default) or open them as their own list. The folders left open come back on the next start (see `/ssh`) |
| `/hide [on\|off]` | Censor emails in the UI |
| `/ping [sound\|notif\|both [file] \| off]` | In Chat, signal only when an agent sends you a message. Other views also signal when a turn you joined finishes with nothing queued behind it. |
| `/ssh [<alias>\|cancel]` | Route through another machine's daemon over SSH. Each daemon (local, or each alias) keeps its own view in `config/storage/tui-state.json`: reaching it, or the next start, reopens its last conversation, sidebar cursor, open folders and scroll positions. Conversations and folders deleted meanwhile are dropped quietly |
| `/proxy [<openai\|anthropic\|gemini> <alias\|off>]` | Use a remote provider login. Gemini also runs its agent and tools on that host ([/proxy](provider-proxy.md)) |
| `/instructions [text\|clear]` | Open the instructions picker and editor for this conversation, its folder or every conversation ([Instructions](#instructions)); with text, set or clear this conversation's |
| `/system` | Show the system prompt (for Claude Code, what Exocortex appends) |
| `/macro add /name [description] = text` / `/macro [list \| edit /name \| rm /name \| undo]` | Add, edit, delete or list your own macros ([Macros](macros.md)) |
| `/login [provider [...]]` | Show login status or sign in to a provider |
| `/logout <provider>` | Log out of a provider |
