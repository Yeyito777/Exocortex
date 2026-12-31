# Gemini (Antigravity CLI)

The `gemini` provider runs Google's Gemini models on a Google AI Pro or Ultra
plan, through the **Antigravity CLI** (`agy`), Google's official agent CLI,
over its [Agent Client Protocol](https://agentclientprotocol.com) server
(`agy acp`). Exocortex is a front end for it, as it is for Claude Code
([anthropic](anthropic.md)).

## Why this route

Researched Nov 22 2026, on a Google AI Pro (student) plan:

- **Gemini CLI's "Sign in with Google" is gone for these plans.** Google
  stopped serving Gemini CLI and Gemini Code Assist for individual, Google AI
  Pro and Google AI Ultra accounts on June 18 2026
  ([deprecation notice](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals))
  and points them at the Antigravity family. The old `~/.gemini/oauth_creds.json`
  from Gemini CLI is unused.
- **Using a CLI's Google login from other software is banned.** The Gemini CLI
  terms call reaching its services from third-party software with its OAuth
  "a policy-violating use case" that can get the account suspended, and Google
  suspended accounts (AI Pro subscribers among them) for doing so with
  Antigravity's login in February 2026. So Exocortex never touches the CLI's
  token or calls Google's private Cloud Code API itself.
- **A Gemini API key or Vertex AI bills per token**, outside the plan.
- **The Antigravity CLI is the plan's own programmatic surface.** Its headless
  mode and its ACP server are documented for scripts and editors
  ([headless](https://antigravity.google/docs/cli/headless),
  [ACP](https://antigravity.google/docs/cli/acp)), and it signs in with the
  Google account and draws on the plan's quota. Exocortex runs that official
  binary and talks the documented protocol, as it runs Claude Code through the
  Agent SDK.

ACP rather than headless `-p`: it keeps one process per conversation, takes
images, appends to the system prompt (`_meta.antigravity.systemPrompt.append`),
takes per-session MCP servers, and can load a saved session.

**Cost.** Nothing beyond the plan. Requests go through the CLI's Google
sign-in; `GEMINI_API_KEY`, `GOOGLE_API_KEY` and the Vertex/Cloud switches are
stripped from its environment. The CLI's AI-credit overage (`useG1Credits`)
is off by default and Exocortex never turns it on: at a limit, turns wait.

## Models

Live from `agy models` (one id per model and thinking level; Exocortex shows
one model per family and the levels as its efforts):

| Model ID | Alias | Efforts |
| --- | --- | --- |
| `gemini-4-neon` (default) | `neon` | low, medium, high (default), xhigh |
| `gemini-4-carbon` | `carbon` | low, medium, high |
| `gemini-4-hydrogen` | `hydrogen` | low, medium, high, xhigh |
| `gemini-4-argon` | `argon` | low, medium, high |
| `gemini-3.8-flash` | `flash` | low, medium, high (titles and summaries, at low) |

Gemini 4 Carbon was Ultra-only until the CLI's 1.5.16 update (Nov 24 2026),
which offers it on Pro too. The plan's Claude and GPT-OSS models in
the CLI are left out: Claude runs on the Claude subscription. Context is
1,048,576 tokens.

## Limits

The CLI's `/usage` screen is the only place the plan's quota shows. Gemini
models (Neon, Carbon, Argon, Hydrogen, Flash) share a **five-hour** and a
**weekly** limit (the five-hour one refills until the weekly one is spent);
before CLI 1.5.16 Argon had a smaller weekly limit of its own on Pro, which
Exocortex still follows if the screen lists it again. Exocortex reads that screen by opening the CLI
in a pseudo-terminal at most every three minutes, after turns, and shows the
shared Gemini windows as the usage bars. The Accounts screen (`/accounts`)
shows the same read: the signed-in Google account and plan with the shared
limits, and a row for Argon's own when there is one.

A turn the plan refuses waits for the reset, like a Claude turn at a limit
([usage-limit-waits.md](usage-limit-waits.md)). The CLI (1.5.19) sends no ACP
error for it: it writes the refusal as the prompt's last text chunk,
`"\n⚠ Individual quota reached. Please upgrade your subscription to increase
your limits. Resets in 4h16m56s.\n"`, and ends the prompt `end_turn` with no
usage (recorded in `daemon/src/providers/gemini/test-fixtures/quota-refusal.acp.jsonl`).
A chunk worded like that is held back from the stream; if more output follows
it was the agent's own text, and if the prompt ends there it is the refusal
(`stream.ts`). Then:

- what the turn did before it stays: finished rounds are already committed,
  and text written before the refusal is committed as a round with a resume
  mark, as the CLI's session holds it;
- the turn stays running and waits (yellow, "Waiting for usage limit · resets
  …"), and once the quota resets continues the same session with the
  interrupted-turn prompt. Steering and Stop work during the wait;
- the refusal holds every Gemini turn until its reset, so new turns wait
  before sending anything. Its reset comes from the refusal's "Resets in"; the
  `/usage` screen is read again at once (the CLI's only machine-readable quota)
  and wins where it says the window stays spent longer; a refusal that names
  no reset is checked again after a minute. It is kept in
  `gemini-quota-refusal.json` (data directory), so a daemon restart waits
  without a request;
- the usage bars and the Accounts rows show the window spent until the reset
  at once (the refused group's window whose reset is nearest the refusal's),
  over whatever the last screen read said.

A helper request (title, summary) the plan refuses fails as the limit instead
of returning the refusal as its text. A refusal that does come as an ACP error
(RESOURCE_EXHAUSTED, quota) is the same limit.

## How a turn runs

- **The agent is the CLI's.** Its system prompt, built-in tools (`run_command`,
  `read_file`, `replace_file_content`, `grep_search`, `search_web`, ...),
  GEMINI.md/AGENTS.md and skills, in the conversation's workspace. Exocortex
  appends what it appends to Claude Code (`buildClaudeCodeSystemAppend`):
  external tool hints, the app-wide and conversation instructions. `/system`
  shows it.
- **Exocortex's host tools** (`exo`, `chrono`, `goal`, `client_bash`,
  `remote_bash`, `attach`) reach it as an MCP server, `mcp-bridge.ts`, which
  the CLI starts per session and which forwards each call to the daemon over a
  unix socket (`bridge.ts`), where the turn's tool executor runs it. History
  records them under their own names. The CLI gives an MCP tool call three
  minutes and then cancels it (progress notifications do not extend that;
  the bridge passes the cancel on, so the daemon stops the call too), so a
  host tool call in a Gemini turn ends within 2m50s: a longer chrono sleep or
  wait returns then, says how much is left, and the agent calls it again; a
  `client_bash` command times out then with its output so far.
- **A PreToolUse hook gates the CLI's own tools.** The CLI's hooks are global,
  so the daemon keeps one entry, `exocortex`, in `~/.gemini/config/hooks.json`
  (the owner's own hooks are kept). It does nothing outside Exocortex (empty
  output is no decision); in an Exocortex process it asks the daemon, which
  applies the safety denylist (mapped onto bash/read/write/edit/grep/glob/browse)
  and refuses the built-ins Exocortex replaces: `invoke_subagent`,
  `define_subagent`, `manage_subagents`, `browser_subagent` and `send_message`
  (use `exo`), `schedule` (use `chrono`), `ask_question` and the permission
  prompts (nobody can answer mid-turn). Tools otherwise run unattended
  (`--dangerously-skip-permissions`).
- **Tool rounds commit as they finish**, as Claude Code's do: a round goes to
  the store when its last open call completes, so an interrupted turn keeps
  what ran.
- **The CLI's tools look like Exocortex's.** `run_command` renders as bash,
  `read_file` as Read, `edit_file` as Edit, `write_file` as Write,
  `manage_task` as Task, `search_web` as Search, and so on
  (`daemon/src/tools/antigravity.ts`); a tool with no entry takes the color
  of its ACP `kind`. An edit's result is its changed lines and a new file its
  size, not the path again.
- **Long commands.** `run_command` waits `WaitMsBeforeAsync` and then moves a
  command to the background; the call stays open, the agent can write
  meanwhile, and its result arrives when the command ends. While any call is
  open the turn sends a heartbeat, so an hour-long build is never a stale
  stream, and a backgrounded command is listed in the conversation's Tasks
  with the CLI's task id and log file. A call a cancel stops reads as
  interrupted.
- **Tokens.** ACP reports usage only when a prompt ends, so each round's
  tokens and the live tokens/s come from the CLI's own session log
  (`brain/<session>/.system_generated/logs/transcript.jsonl` in
  `~/.gemini/antigravity-cli/`), which records every model call's output
  tokens and every command it moves to the background (`transcript.ts`). A
  round's span times its model call only when the log shows that one call in
  it; calls made while a backgrounded command holds a round open are timed by
  the log's own step times (to the second, so only calls of 3 s or more).
- **Network trouble.** A turn waits for the network and runs again, as other
  providers' turns do ([network-outages.md](network-outages.md)), when `agy
  models` gives up on Google's model list, a session comes up without it
  (what the CLI does offline), or a model call goes silent: with no tool
  open and nothing from the CLI for 90 s, the daemon checks the network; if
  it was down, the call is stopped 60 s after the network returns (the CLI
  does not retry a request stuck on a dead connection) and the turn
  continues in the same session. A timed-out sign-in check is never cached
  as signed out, and a turn that is getting replies counts as a fresh check,
  so a retry does not run `agy models` again.
- **Sessions.** One `agy acp` process per conversation stays 30 minutes after
  its turn (at most 6 idle), so follow-ups continue in it. The CLI saves each
  session and can load it again but not fork it, so each committed round and
  turn records the session and a fresh mark, and `gemini-session-heads.json`
  (data directory) remembers each session's newest mark. A turn whose latest
  mark is still its session's newest continues that session (in the running
  process, or loaded into a new one after a daemon restart) and sends only
  what came after; an edit or rewind, a new workspace, or history from another
  provider starts a new session with the earlier history as a transcript
  ([model-switching.md](model-switching.md)).
  `/trim` leaves the session's copy alone; `/compact` starts a fresh session
  from Exocortex's checkpoint.
- **Steering** a running turn interrupts it (the CLI takes no input mid-turn)
  and sends the steer with the rest as the next prompt.
- **Images** go to the CLI as ACP image blocks, also in one-shot requests:
  an app conversation without tools runs as one (a throwaway session in an
  empty directory, as titles and summaries do).

## Sign-in

```
exocortexd login gemini     # in a terminal: runs `agy acp --login`
exocortexd logout gemini    # disconnects Exocortex; the CLI stays signed in
exocortexd doctor           # shows the CLI, its version and whether it is signed in
```

Install the CLI with `curl -fsSL https://antigravity.google/cli/install.sh |
bash` (it installs `~/.local/bin/agy` and updates itself; set
`providers.gemini.binary` in `config/config.json` for another path). The sign-in
prints a Google link and reads back the code the page shows, so it needs a
terminal; `/login gemini` in the TUI says so. A daemon that finds the CLI
already signed in adopts it, as it adopts a Claude Code login. The CLI keeps
its token in `~/.gemini/antigravity-cli/` (Linux) or the keychain (macOS);
Exocortex checks only that the file exists, and otherwise runs `agy models`,
which fails without a sign-in.

## Gemini over SSH

Both modes use a noninteractive SSH alias with a signed-in Antigravity CLI
(`agy` on PATH or in `~/.local/bin`). Google credentials stay with the remote
CLI. Neither mode needs a remote Exocortex installation. The remote sees
prompts, conversation instructions, history, images and tool results. It may
retain sessions. The local daemon keeps the chat.

### Local tools on a trusted route

`/proxy gemini workstation` gives workstation permission to request tools
on this machine. It needs Bun, an `agy acp` version supporting custom agents
(`--agent`), and an SSH server allowing reverse Unix socket forwarding.
The probe checks the model list, ACP session and MCP connection before saving.
There is no fallback to remote tools if the bridge fails.

The remote workspace under `~/.local/share/exocortex/gemini-trusted/`
contains a custom agent without default tools and a hook limiting calls to
Exocortex MCP. Each process receives a fresh bridge token over ACP, and an
SSH reverse socket connects its MCP server to the local tool executor. The
turn's allowed tools, workspace and safety checks apply on the local host.
Do not select this mode for a machine you would not allow to run local commands.

### Remote tools on an untrusted route

`/proxy untrusted gemini lab` runs the CLI's own tools on lab in a directory
under `~/.local/share/exocortex/gemini/` for each workspace. No files are
synced. No local tools, client machine or sockets are offered. The CLI uses
the SSH user's permissions. For ACP permission requests the daemon grants one
recognized operation at a time after a text denylist check. Local path checks
do not apply to remote files. Owner chat receives the agent's final text.
Local app tools and sandboxes are unavailable.

### Switching and compatibility

Use `/proxy` to check placement, `/proxy gemini off` to return to the local
CLI, and `agy acp --login` on the selected machine for sign-in. Proxy changes
apply to all Gemini conversations and helpers. An outage never switches to
local credentials. A host or trust change starts a separate session with the
history needed to continue. Remote usage totals come from ACP.

The saved field is `providers.gemini.proxy` with `ssh` and `untrusted`.
Older saved Gemini routes and requests from older clients remain remote-only.
Select the trusted route explicitly with an updated TUI to allow local tools.

## Not supported

- **API-key or Vertex billing**, on purpose (see Cost).
