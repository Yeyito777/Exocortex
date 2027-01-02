# Scratchpad

Each conversation has a part of the screen for its agent: the Scratchpad, in the
TUI's right-hand column below the Tasks and Subscriptions cards (or at the
column's top without them). It shows one of two files in the conversation's
workspace (its working directory,
`config/data/workspaces/<conversation-id>/`, see
[Conversation workspaces](conversation-workspaces.md)), which agents and their
scripts write like any other:

- **`scratchpad.ansi`** is shown as drawn: the agent decides everything inside
  the card.
- **`scratchpad.md`** is a plain list, shown when there is no `scratchpad.ansi`.

With both missing or blank nothing shows. The `/scratchpad` macro asks the agent
to set one up; `/scratchpad update` and `/scratchpad clear` ask it to bring it up
to date or empty it.

## scratchpad.ansi

What a terminal would show for the file, cell for cell. Around it Exocortex
draws only the card: a border with the title, and a blank column on each side.

- Any characters, and any color and text style (SGR escapes: 16, 256 and 24-bit
  colors, text and background). Cells and colors left alone have the app's text
  color and background.
- Every space and blank row counts. Lines never wrap.
- Cursor moves and erases work. Titles, links, images and terminal modes are
  ignored.
- Its widest row and its last row set the card's size. The chat beside it keeps
  at least 30 columns; what is wider than the rest is cut, and one taller than
  the message area scrolls with the wheel. 46 columns make the card as wide as
  the Tasks card.
- Rewriting the file redraws it at once, as often as it changes, while the
  conversation is open. A script that writes a temporary file and renames it
  over this one never shows half a drawing.
- At most 256 KB.

A click shrinks one of more than 10 rows to the height of a collapsed card (its
first 9 and a `▸ N more` row), and another shows all of it again. Shift+click on
the header folds it to that row, and again unfolds it. Each conversation
remembers both across restarts.

## scratchpad.md

It is a to-do list for the user, not a status board. Plain words, one line per
item, at most about eight open items. Leave out IDs, file paths, exact
timestamps, thresholds and your own schedules: Tasks already shows Chrono
wakes and running work. Tick items as they finish and drop done items after a
day.

```markdown
# Now
- [ ] Testing on live: E bids closer to the price, aiming for +$13/day
# Waiting on you
- [ ] OK bigger E orders (40 shares), ~+$10–15/day
```

### Format

A small markdown subset, one item per line:

| Line | Shown as |
|---|---|
| `# Heading` (`##`, `###`) | bold heading |
| `- [ ] item` | `○ item`, an open to-do |
| `- [x] item` | `✓ item`, dimmed; done items stay visible |
| `- item` | `• item` |
| anything else | a muted note |

`**text**` anywhere is shown in the warning colour, without the asterisks: use
it for urgent bits such as due times. `~~text~~` is struck through (e.g. a
finished exam left in a list); the two nest either way. Indented list items are nested. Blank
lines are dropped. The card's header counts the open `- [ ]` items, and shows
no count when the file has no checkboxes.

```markdown
# Today
- [ ] MAT: TQ3 prep **Wed 11:00**
- [x] ECO Writing 6
## Notes
Claude main renews Nov 8.
```

### In the TUI

Collapsed, the card shows one row per line, truncated, up to the same height
cap as Tasks, and a last row `▸ N more` counting the lines left out. A click
expands it to every line, wrapped, grown leftward like the Tasks card, and
scrolling with the wheel when it is taller than the pane; another click
collapses it. Expanding one card of the column collapses the others.
Shift+click on any card's header folds it to that row and again unfolds it;
each conversation remembers its folded cards across restarts. On a terminal
too narrow for the Tasks card, none shows.

## How it gets there

Like Tasks, it rides on the conversation summaries, so the card paints with
the Tasks card, before any open, locally and over `/ssh` (the remote daemon's
file), on a fresh TUI start and when switching conversations:

- **The daemon** (`daemon/src/scratchpad.ts`) indexes every conversation's
  files: all of them at start, then a stat every second of the conversations
  a client follows (also `fs.watch`ed), running ones and ones that ran in the
  last 30 s, and of every workspace every 30 s. Only a changed stat reads the
  file, cut to the last whole line within 16 KB (`scratchpad.ansi`: 256 KB). A
  drawing counts as gone once it stays blank for 250 ms, as a script may be
  rewriting it.
- **Summaries** carry a 12-hex-digit hash of the contents (`scratchpad`; a
  drawing's starts with `ansi:`), absent for a missing or blank file. A change re-sends the summary like any
  other summary change.
- **Contents** travel apart, keyed by hash, only to clients that lack them:
  `scratchpads` in the bootstrap, ahead of the conversation list (the shown
  conversations first, then the most recent, up to 256 KB), and
  `scratchpad_updated` on a change (ahead of its summary) or on a subscribe.
  The TUI lists the hashes it holds in `client_capabilities`
  (`scratchpadHashes`).
- **The TUI** (`tui/src/scratchpadstore.ts`) keeps contents by hash in
  `config/runtime/scratchpad-cache.json` (512 entries, 2 MiB, least recently
  used out), so a fresh start paints from it with its first summaries (over
  `/ssh`, the cached sidebar list). The card shows the contents the summary's
  hash names, or nothing until they are here: never another version.
- **A drawing that replaces another** goes at once to clients that have the
  conversation open, which show it as it arrives and let go of the last one.
  There is no set rate: a client answers each with `drawings_shown` once it is
  on screen, and two unanswered ones hold back the next, so drawings come as
  fast as the client and its link take them and the newest is never behind a
  queue. While no client can take one, the file isn't read either.
  Other clients and the summary follow at most once a second. A drawing is sent
  again on every subscribe, as big ones push each other out of what a TUI holds.
- **Drawings** are read onto a grid and drawn back from it
  (`tui/src/scratchpaddrawing.ts`), so none can reach outside its own cells.

Measured on whale's daemon (Nov 7): 3884 conversations, a 1.97 MB sidebar
list; the 5 scratchpads add 140 bytes to it (28 per conversation that has
one) and 3.4 KB of contents to a bootstrap that lacks them, and nothing once
the TUI holds them.
