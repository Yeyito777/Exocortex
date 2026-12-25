# What agents are told that you don't see

Everything an agent receives besides the words you typed, in the order it gets it.
The chat view shows none of it. **Ctrl+O** shows parts 2, 4 and 6 as automated bubbles, at most 4 lines of each; **Ctrl+I** shows them whole, with the tool calls. `/system` prints Exocortex's share of part 1.
Texts are quoted as sent; `<…>` is filled in. The file named under each part is the source of truth.

## 1. At the start of every chat

Sent before the first message. Too long for the chat; `/system` prints what Exocortex adds.

**All agents** (`daemon/src/system.ts`)
- One paragraph per external tool (each tool's `manifest.json`).
- Your global instructions: `config/system.base.md`, then `config/system.md`. Edits apply from the next request.
- The chat's own instructions (`/instructions`), if it has any.
- Built-in tool guidance: when to use subagents, waits, `send_user_message`, reactions (`daemon/src/tools/`).

**Astra and Gemini also get**
- `You are Exo, the user's assistant.` plus the working directory, date, platform and conversation ID.

**Claude also gets, from Claude Code itself (not Exocortex)**
- Claude Code's own system prompt, the model name and the date.
- The working directory, operating system and git status.
- `CLAUDE.md` / `AGENTS.md`, and the memory index `MEMORY.md`. The whole index is sent again each time it changes.
- The account's email address, marked as private.
- The list of skills, the names of tools it can load later, and the commit signature line.

**Subagents also get** (`daemon/src/subagent-policy.ts`)
- `You are already a subagent, at depth <n> of <max> (parent conversation <id>).`, whether it may start subagents of its own, and that it reports to its parent rather than to you.
- Scoped ones: `You are a scoped subagent working for a parent agent.` and to do only the assigned task.

## 2. Notices before a message

Added in front of the next message when something changed, once per change, and repeated after a compaction (`daemon/src/turn-notices.ts`).

| When | What it says |
|---|---|
| One of your machines is connected | `The user's machine <id> (<user@host, system, home>) is connected. client_bash runs commands there; … Every other tool still runs on <host>.` |
| You write from a terminal | adds `The user last wrote here from <machine>.` For the daemon's own machine: `<host>, the machine you run on`. Subagents hear where you last wrote to the chat that started them. |
| No machine is connected any more | `None of the user's machines is connected any more; client_bash is unavailable until …` |
| The model runs through `/proxy` | `This conversation's <provider> model runs through /proxy on <machine>, using that machine's login. …`, and when that ends |
| A goal is set, changed or cleared | `Conversation goal (<status>): "<goal>" …` and how to finish it, or `The conversation goal was cleared.` |
| A subagent is moved | `You were moved under another parent: your parent conversation is now <id>. …` |
| Other agents work in the same folder | `[info] There are other agents working in this project: {<id>: <title>, …}`, then who joined or went idle. |

Writing from the phone app adds nothing.

## 3. Lines added to your own message

Only in chats that talk to you with `send_user_message` (`daemon/src/owner-chat.ts`).

- Last line: `[msg:<id>]`, so the agent can reply or react to it.
- First line when you reply to a message: `[Replying to your message <id>: "<excerpt>"]`.

## 4. Messages Exocortex sends in your place

They start or join a turn like a message from you.

| Starts with | Sent when |
|---|---|
| `[message from exo:<id> (<title>), your subagent; …]` | another agent writes to it |
| `[notification] Subagent …` | a subagent failed, was stopped, or finished without reporting |
| `[notification] Background task completed: …` | a command it left running ended |
| `[notification] <tool> …` | Discord, WhatsApp, mail and other subscriptions, with that subscription's instructions |
| `[chrono wake: …]`, `[chrono hard wake: …]` | a scheduled wake is due, or a scheduled command needs attention |
| `[notification] The daemon restart you requested finished: …` | a restart the agent asked for |
| `[goal continuation]` | a turn ended while a goal is active |

## 5. After an interruption, a model switch or a compaction

- `Your previous turn was interrupted before it finished, and anything it still had running (tool calls, background tasks) was stopped. Continue where you left off.`
- `Earlier messages in this conversation that you have not seen in this session:` and the transcript, when the chat moves to another model.
- A summary in place of the older messages, when the chat gets too long.

## 6. Claude Code's own mid-task reminders

Claude chats only. They come from Claude Code, not Exocortex, which reads them from Claude Code's session file as each response starts (`daemon/src/providers/anthropic/session-reminders.ts`).

Two are turned off since Dec 24, 2026, by undocumented settings in the environment Exocortex gives Claude Code (`REMINDERS_OFF_ENV` in `daemon/src/providers/anthropic/cli.ts`, tested on 2.1.358):

- `The user hasn't heard from you in a while — say in a few words what you're doing, then continue.` It asked for text the user doesn't see: agents talk with `send_user_message`.
- `One of your commands was slow. From now on, make slow commands finish sooner. …` On a busy machine every command is slow, and it asks for more work at once.

Any other, or one of these if a Claude Code update brings it back, shows in the Messages view.

## Reading the real ones

The notices in part 2 are stored with the chat: rows in `messages` of `config/data/exocortex.sqlite3` whose `metadata_json` has a `kind` of `client_host`, `remote_host`, `conversation_goal`, `subagent_parent` or `folder_agents`.
Part 6 is stored as `provider_notice` with `reminder: true`. Notices from before Dec 24, 2026 are stored but not on screen.
For Claude chats, parts 1 and 6 are also the `attachment` entries of the session file under `~/.claude/projects/`.
