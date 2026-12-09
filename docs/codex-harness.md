# OpenAI on the Codex harness

OpenAI conversations can run on OpenAI's own agent harness, the Codex CLI's
`app-server` (JSON-RPC over stdio), rather than Exocortex's own Responses loop.
Codex runs the model, its shell and `apply_patch`; Exocortex streams the
result, runs its own tools for Codex, and keeps the transcript, costs and
conversation state. Why this route, and the A/B behind it, are in
[the feasibility report](codex-harness-feasibility.md).

## Turning it on

```json
{ "providers": { "openai": { "harness": "codex" } } }
```

in `config/config.json`, then restart the daemon (the choice is read once per
daemon). `EXOCORTEX_OPENAI_HARNESS=codex` (or `native`) in the daemon's
environment overrides the config. `"native"`, the default, is Exocortex's own
loop, which stays as the fallback.

Codex runs on the OpenAI **API key** only (`/login openai key <api-key>`, or
`OPENAI_API_KEY`). A turn on a ChatGPT login fails with a message saying so.

## The Codex CLI

The version is pinned as `@openai/codex` in `daemon/package.json` and installed
by `bun install`; Exocortex starts the native binary from its platform package,
so no Node is needed. `providers.openai.codexBinary` or `EXOCORTEX_CODEX_BIN`
points at another binary. The owner's own `codex` and `~/.codex` are never used:
Exocortex's Codex home is `codex-home/` in the instance's data directory
(`config/data/codex-home` on the main daemon). Its `config.toml` is rewritten on
each start: credentials in memory only, no update checks or analytics, Codex's
own subagents, goals, memories, browser, apps and plugins off, and a
`PreToolUse` hook that applies Exocortex's command safety rules to Codex's
shell and patches. One app-server serves every conversation; it signs in with
the key and starts again if it exits.

## What runs where

- **Conversation turns** with tools go to Codex. Each conversation keeps one
  Codex thread. The next turn continues it while the system prompt, tools, cwd
  and the transcript up to the last turn are unchanged. Otherwise a new thread
  starts and the transcript is injected into it. That happens after an edit,
  an undo, a compaction, a model switch away and back, or a daemon restart
  that lost the thread.
- **Exocortex's tools** (Chrono, exo, goals, browsing and the rest) are Codex
  dynamic tools, run by Exocortex as usual. Host tools are capped at 4m50s per
  call, under Codex's 5-minute tool timeout. Chrono, `client_bash` and similar
  long waits split into several calls.
- **Codex's own system prompt** is used, with Exocortex's system prompt and tool
  notes as developer instructions. `get_system_prompt` says so.
- **Helper calls** stay on the direct API: titles, summaries, compaction
  summaries, transcription and images. **App conversations**
  ([app API](app-api.md)) and Daybreak stay native too.
- **Effort**: `ultra` is plain `max` (or `xhigh` on models without `max`). Fast
  and ultrafast map to Codex's service tiers.
- **Steering**: a message queued during a turn is steered into it at the next
  boundary. While tools are still open it waits for that round to close.
- **Abort** interrupts the turn and kills its background terminals. What
  streamed so far is kept, and the next turn continues the same thread.
- **Costs** are counted per model request from Codex's token reports, at
  published rates (including cache writes), into the same API-key ledger and
  usage bars as the native loop.
- **Compaction** under Codex is the plaintext kind. Codex re-ids injected
  items, so OpenAI's encrypted compaction items can't be carried into a Codex
  thread. A conversation's existing native checkpoint is converted to plaintext
  when it is next compacted or replayed.
- Idle threads are unloaded from the app-server after 30 minutes and resumed
  from Codex's own rollout on the next turn.

## Transcript mapping

Codex items are stored as Exocortex tool calls so the TUI, history and a later
switch back to the native loop or another provider read them as usual:

| Codex item | Stored as |
|---|---|
| `commandExecution` | `exec_command` `{cmd, workdir}` with its output |
| `fileChange` | `apply_patch` `{input}` (the patch text) |
| `dynamicToolCall` | the Exocortex tool by name |
| `mcpToolCall` | `server__tool` |
| `webSearch` | `WebSearch` `{query}` |
| `imageView` | `view_image` `{path}` |

The thread id and the last turn's resume mark sit in the assistant message's
provider data (`codex`); `codex-thread-heads.json` in the data directory keeps
each conversation's current head.

## Code and tests

`daemon/src/providers/openai/codex/`: `server.ts` (the app-server process),
`turn.ts` (one turn), `stream.ts` (items to transcript), `prompt.ts` (thread
reuse and history injection), `binary.ts` (binary, Codex home, config),
`hook.ts`/`safety.ts` (the safety hook), and `api.ts` (routing).
`codex.test.ts` replays recorded app-server sessions and drives a fake
app-server (`test-fixtures/fake-codex.ts`) through sign-in, tools, steering,
abort and failure.
