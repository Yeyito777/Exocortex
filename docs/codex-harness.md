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

Codex runs on whichever OpenAI login is current: the **ChatGPT account**
(`/login openai`) or the **API key** (`/login openai key <api-key>`, or
`OPENAI_API_KEY`). The API key stays the fallback when the ChatGPT session is
unusable, as for the native loop. Under `/proxy`, turns stay on the native
loop: the forwarder's token only works for Exocortex's own requests.

On a ChatGPT login Exocortex stays the only owner of the refresh token. Codex
signs in with `account/login/start` `{ type: "chatgptAuthTokens", accessToken,
chatgptAccountId }` (externally managed auth): it gets the access token only,
cannot refresh it, and keeps it in memory. When the backend rejects it, Codex
sends `account/chatgptAuthTokens/refresh` and Exocortex answers from `auth.ts`:
its stored token if that has changed already, otherwise a refresh Exocortex
does itself. When Exocortex refreshes on its own, the next turn signs Codex in
again with the new token. Switching between the API key and the ChatGPT
account signs in again either way; from ChatGPT tokens to a key that needs an
`account/logout` first, which revokes nothing for external tokens (checked in
`codex-rs/login/src/auth/revoke.rs` at 0.177.3: only managed ChatGPT tokens are
revoked; recheck on Codex bumps). A Codex thread is tied to the ChatGPT account
it ran on (its fingerprint includes the account), so a switch starts a new
thread with the history injected; API-key threads keep their fingerprint.
ChatGPT turns are not counted in the API-key ledger; the plan usage bars
refresh after each turn as on the native loop.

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
the current login and starts again if it exits.

The pin must be at least the `minimal_client_version` of the models in use: on
a ChatGPT login the app-server reads the model catalog from
`chatgpt.com/backend-api/codex/models` with its own version, and the server
hides newer models from older clients (docs/codex-models.md). GPT-6.3 Astra
needs 0.177.1 or later; the pin is 0.177.3 (from 0.175.0, Dec 12, 2026; the
app-server protocol changes between them are additive).

## What runs where

- **Conversation turns** with tools go to Codex. Each conversation keeps one
  Codex thread. The next turn continues it while tool names and schemas, the
  account, cwd and the transcript up to the last turn are unchanged. When the
  system prompt has changed (every new external tool does that), the thread is
  resumed with the new one as its developer instructions, which Codex uses from
  its next compaction, and is told it at once in a developer message
  (`codexInstructionsItem`). Codex cannot change those of a thread it has
  loaded, so that one is forked first. Marks from before Dec 25, 2026 don't
  have the tools' own hash (`toolShape`): Codex's record of the thread shows
  what it started with. Rewording a tool description or a parameter's
  description also keeps existing threads (`codexShape`); they go on with the
  wording they started with. Other tool changes drop the thread of every OpenAI
  conversation. After an edit or
  undo, Exocortex forks through the last retained completed turn and checks
  the fork ends there before sending new input. Codex keeps its existing
  checkpoints and applies the selected model's window to the branch. Only
  pending messages count toward Exocortex's replay estimate. Older owner
  chats without saved turn IDs require a unique match on the final answer
  and completion second. If the retained point is inside a turn, the thread
  is unavailable, or its settings are incompatible, Exocortex falls back to
  a size-checked transcript replay on a new thread. A transcript over twice the
  context window is first cut to about one window (`lostSessionInput`): the
  opening request, the newest dialogue, and a verbatim recent suffix.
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
- **Steering**: an explicit steer goes to Codex immediately. Next-turn messages
  wait for a tool call. Message-end entries stay with the daemon. Each queue
  ID is sent at most once per turn. When Codex takes a message, Exocortex
  records any running unified exec commands and host tools (such as
  `client_bash`) as backgrounded. Their results and attachments are recorded
  separately when they finish. Other open tools still finish their round
  before the message joins history.
- **Abort** interrupts the turn and kills its background terminals. What
  streamed so far is kept, and the next turn continues the same thread.
- **ChatGPT usage limit**: with `providers.openai.retryOnUsageLimitReset`, the
  turn waits for the reset and continues the thread
  ([usage-limit waits](usage-limit-waits.md#scope-and-verification)).
- **Costs** are counted per model request from Codex's token reports, at
  published rates (including cache writes), into the same API-key ledger and
  usage bars as the native loop (API key only; a ChatGPT turn counts against
  the plan's usage windows).
- **Compaction** inside a running thread is managed by Codex. Exocortex
  uses plaintext checkpoints when rebuilding context because Codex re-ids
  injected items, which invalidates OpenAI's encrypted checkpoints.
  Before starting a replacement thread, Exocortex checks the full replay
  size again, including when a planned resume failed. An overflow before
  output or just after a committed tool round gets one checkpoint and retry.
- **Oversized Codex histories** can span many internally compacted windows.
  Above the ordinary replay ceiling, the checkpoint input keeps the dialogue
  and recent tool rounds (up to half a window). Older tool calls and results
  remain in the transcript, available via `exo history`. If this input still
  exceeds the safety ceiling or checkpoint creation fails, the turn stops
  without submitting the full archive.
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
