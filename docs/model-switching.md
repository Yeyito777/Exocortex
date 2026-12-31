# Switching models across providers

`/model` (TUI), `set_model` (IPC) and the exo tool's model change can move a
conversation between any two providers mid-conversation: Claude (Claude
Code), GPT (OpenAI/Codex), Gemini (Antigravity CLI), DeepSeek, OpenRouter,
OpenCode. The transcript stays intact. The next turn uses the destination's
session when available and a bounded handoff for long cross-provider histories.
Exocortex rebuilds the system prompt and instructions every turn.

## Selecting effort and speed in the TUI

Use `/model astra xhigh`, `/model astra xhigh fast`, `/model opus max`, or
`/model gemini neon high`. Full IDs and `provider/model` also work. After the
model name, completion offers that model's effort levels and available
speeds. Effort and speed are optional and can appear in either order.

- `fast` and `ultrafast` select a tier. Repeating the command keeps it on.
  Use `off` for standard speed. Omitted settings carry over when supported.
- A standalone switch during a turn waits until it finishes. Selecting the
  running model again cancels the switch and applies its settings immediately.
- In an idle conversation, `/model astra xhigh fast explain this` sends
  only `explain this`. Put the message on the next line if it starts with
  an option word. Unsupported or repeated options block the whole selection.

## How it works

Exocortex keeps one canonical history (Anthropic-shaped `ApiMessage`s:
text, image, thinking, tool_use, tool_result) whatever model wrote it. A
switch changes only the conversation's provider and model
(`conversations.ts setModel`); nothing is converted then. Each turn, the
provider adapter maps the canonical history onto its own wire format:

- **Stateless API providers** (OpenAI Responses, and the chat-completions
  family: DeepSeek, OpenRouter, OpenCode) get the whole history natively on
  every request: other models' tool calls become function calls with their
  outputs, images stay images (tool-result images too), up to each
  provider's image cap. Strict APIs require every call to be answered just
  after it; `pairToolCalls` (`daemon/src/providers/handoff.ts`) gives an
  unanswered call (an interrupted round from an agent CLI) a placeholder
  result and drops a result whose call is missing. OpenAI reasoning and
  native compaction items are replayed only to the same OpenAI account/model
  scope (`context-compaction.ts`).
- **Agent CLIs with their own sessions** (Codex, Claude Code, Antigravity CLI)
  resume their own latest point in the conversation (Claude Code forks its
  session there; the Antigravity CLI loads it if it is still that session's
  newest point) and get the turns they missed. Codex injects the earlier items with
  `thread/inject_items`. Claude and Gemini get a transcript ahead of the new message:
  `User:`/`Assistant:` sections with `[tool call NAME ID]` and
  `[tool result ID]` blocks, and the newest 8 images as real image blocks
  where they appeared (`handoffTranscript`). With no point of their own
  (first time on that provider, a new workspace, a rewind) a new session gets the handoff described below. A process that is still
  running (Claude Code keeps one for background tasks and quick follow-ups,
  the Antigravity CLI for 30 minutes) is reused and gets the same transcript
  of the turns it missed (`ClaudeCodeSession.planInput`).
- **An OpenAI-native checkpoint** (after a Codex conversation was compacted)
  is opaque to every other provider and account. On the first turn after
  switching away from that account, the checkpoint's own model rewrites it
  as a plaintext checkpoint (`portableCheckpoint`), which every provider can
  replay; the transcript boundary stays, so the canonical tail after it is
  replayed as before. The chat shows one line: "GPT-6 Sol's compacted history
  was summarised for Claude Opus 5.5." Plaintext checkpoints (Claude's,
  plaintext fallbacks) were already portable.

## What does not carry over

- **Reasoning.** Claude thinking signatures, OpenAI encrypted reasoning and
  Gemini thought text are valid only for the model that wrote them; another
  family never sees them. A model's own reasoning still returns to it
  (Claude via its session, OpenAI via its reasoning items).
- **More than 8 older images into an agent CLI's transcript.** Older ones
  become `[image omitted]`. API providers cap images their own way (OpenAI
  keeps the newest; a provider without image input gets a text note).
- **Exocortex attachments shown with `attach`** are the user's display, not
  model input, as before.
- **Gemini's file reads.** The Antigravity CLI reports no output for
  `read_file` (only for commands), so other models see that call with an
  empty result.

## Bounded handoffs between agent sessions

Before automatic pre-turn compaction, `daemon/src/session-handoff.ts` selects
history **locally** from the messages the destination session has missed.
The design follows [T3 Code's handoff budget](https://github.com/pingdotgg/t3code/blob/61b7d48f6fa7720ddc9b5b3ce9716e90201f3719/packages/provider-core/src/server/handoffBudget.ts).
The default ceiling is 64,000 UTF-8 bytes (roughly 16k tokens). It shrinks
for the target window, system prompt, tools, current input and work reserve.
Trailing prompts and uploads go to the agent separately, intact.

Small transfers keep native tool pairs and images. For a larger transfer or
long tool output the agent gets a labeled selection of earlier exchanges.
It favors the latest human request, latest answer, opening request, recent
events and a checkpoint. A fresh session can use Claude's compact summary
only on the recorded resume point's parent chain. Returning sessions only get
the missed turns. Command output contributes at most the last 2,000 characters.
Other tool activity is referenced by name and ID. The full transcript remains
available through `exo history ID --full`.

The selection exists for that request only. It leaves the saved checkpoint,
resume points and rewind history alone. A failed resume can request a fresh
selection from the whole conversation. Same-provider recovery, explicit
`/compact`, stateless API replay and opaque checkpoint conversion still use
their existing paths.

## Tests

- `daemon/src/session-handoff.test.ts` and `claude-code-compaction.cases.ts`:
  selection limits, prompt preservation, branch ancestry and provider switches.
- `daemon/src/providers/handoff.test.ts`: provenance, transcripts with
  images, the image cap, Claude Code and Antigravity prompts, tool-call
  pairing for OpenAI and chat completions, and the checkpoint rewrite.
- `daemon/src/providers/anthropic/session.test.ts` ("a running process
  after `/model` away and back").
- `tui/src/commands.test.ts`: `/model <model>` finds the provider.
- `scripts/dev/model-switch-e2e.ts` (paid, on a worktree daemon): Claude →
  GPT → Gemini → Claude with a tool call per model and four images, each
  model answering from the others' tool results and an image no earlier
  answer named; `--restart` (Gemini, daemon restart, Claude), `--checkpoint`
  (GPT, `/compact`, Claude), `--api` (Claude → DeepSeek → OpenRouter →
  Claude), `--gemini-first` (Gemini → GPT → DeepSeek).
