# OpenAI on the Codex harness: feasibility and A/B (Dec 9 2026)

Branch `codex-harness`. Codex CLI 0.175.0 installed user-level at
`~/.local/share/codex-cli` (npm prefix). The owner's `codex` alias
(`~/.local/bun/bin/codex`, 0.144.1) is untouched.

## Verdict: switch, by building a parallel provider

Build a Codex app-server provider beside the current one, selected by config,
and make it the default once it reaches parity. The current provider stays as
the fallback.

Codex's `app-server` is a documented JSON-RPC protocol for embedding Codex,
with generated TypeScript bindings (`codex app-server generate-ts`). It covers
nearly everything Exocortex needs. In the A/B it beat the hand-built harness
on score, cost and cache efficiency, on the same model and effort.

## Login state found

Exocortex's ChatGPT login expired about 48 days ago (`401 refresh_token_expired`,
with one account in the pool). Since then OpenAI has run on the API key
(`sk-proj-…4CgA`). Everything below was tested on that key. Nothing that needs
ChatGPT auth could be exercised live: usage bars, rate limits, the
`chatgptAuthTokens` login and `/proxy`. The owner needs to run
`/login openai` again for those.

## A/B: one hillclimb, same model and effort

Task (kit in `codex-ab/` at commit 165b9508): speed up a C function that sums the integers in a
comma/newline/space-separated buffer. The score is throughput on a 64 MB
input. Correctness is checked by the given ASan/UBSan tests plus a separate
verifier the agents never saw (`extra.c`: guard pages on both sides, unaligned
starts, pathological inputs). Both runs got the same one-line prompt ("read
TASK.md and do it", 20-minute budget), on gpt-6.2-astra at medium effort,
standard tier, run concurrently on whale.

- **Exocortex:** the current provider on the worktree test daemon (`exo send`),
  API-key mode.
- **Codex:** `codex exec --json` 0.175, isolated `CODEX_HOME`, key passed by
  environment.

| | Exocortex provider | Codex CLI |
|---|---|---|
| Verified throughput (7 interleaved runs, pinned to one core) | 4.86 GB/s (11.5× baseline) | **6.38 GB/s (15.1×)** |
| Self-reported | 4.62 GB/s | 5.24 GB/s |
| Tests + hidden verifier | pass | pass |
| Wall time (both stopped near the 20-minute budget) | 1114 s | 1196 s |
| Model requests | 57 | ~35 (exec does not report the count) |
| Input tokens | 2.15 M, **86.8 % cached** (283 k uncached) | 2.51 M, **97.4 % cached** (65 k uncached) |
| Output tokens | 32.4 k | 31.2 k (23.3 k reasoning) |
| Cost estimate (gpt-6-astra list rates; Exocortex has no 6.2-astra price) | ~$6.3 | ~$4.7 |
| Tool calls | 34 `exec_command`, **18 `write_stdin` polls**, 4 `apply_patch`; 1 failed poll | 33 shell commands, 0 failed |
| Odd behaviour | Model ran `date -u` repeatedly to track its budget | Codex's own policy blocked one `rm -f` command; the model worked around it |

How to read it:

- **Score.** n = 1 per side, and agent variance on hillclimbs is large, so the
  +31 % in Codex's favour is suggestive, not proof.
- **Efficiency.** These differences come from the harness, not the model's
  luck. Exocortex's `exec_command` yielded the build-and-bench commands back
  early, so the model spent 18 extra requests polling them, each resending the
  context. Its cache hit rate was also 10 points lower. Together that is about
  $1.6 (25 %) more for the same work.
- **Total spend:** about $11, plus about $0.2 for the protocol probes.

## What a current Codex exposes (0.175, verified by probes)

Probe scripts are `codex-ab/probe*.ts` (commit 165b9508), run against `codex app-server` over stdio.

| Need | Codex app-server | Status |
|---|---|---|
| Embedding | `app-server` (JSON-RPC over JSONL stdio, or unix/ws); `exec --json` for one-shots | verified |
| Host tools (exo, chrono, goal, client_bash, remote_bash, attach) | `dynamicTools` on `thread/start` → `item/tool/call` server request answered by the host (experimental API flag). An MCP stdio server via `config.mcp_servers` also works, reusing gemini's `mcp-bridge.ts` | verified (dynamic) |
| Session / resume | Persistent threads in `CODEX_HOME`, `thread/resume`, `thread/fork`, `thread/revert`, ephemeral threads | advertised; start + continue verified |
| Handoff from other providers | `thread/inject_items` takes raw Responses items, so Exocortex's existing translator (`request.ts`) can seed a thread natively instead of with a transcript | verified with message + function_call + output items |
| Steering | `turn/steer` (taken at the next tool boundary) | verified |
| Abort | `turn/interrupt` | advertised |
| Approvals / sandbox | `approvalPolicy: never` + `sandbox: danger-full-access` (= today), or approval server requests the host answers; PreToolUse hooks | verified (never/full) |
| Effort | Per turn (`effort`); catalog lists low…max, ultra for 6.x | verified (low, medium) |
| Fast / priority | `serviceTier` / `serviceTierForTurn` (`priority`; ultrafast if advertised) | accepted; billing tier not checked |
| Usage | `thread/tokenUsage/updated` per request (last + total + cached + context window) | verified |
| Rate limits | `account/rateLimits/read` + `account/rateLimits/updated`, `account/rateLimitResetCredit/consume` | ChatGPT auth only, untested (login expired) |
| Images in | `image` with a data URL, or `localImage` path | verified |
| Image generation | Built-in `image_generation` tool (feature flag) | not tested |
| Compaction | Automatic, plus `thread/compact/start` and a `contextCompaction` item | verified |
| Auth | `apiKey`; `chatgpt` / `chatgptDeviceCode` (Codex owns tokens); **`chatgptAuthTokens`** (host supplies the access token and answers `account/chatgptAuthTokens/refresh`) | apiKey verified |
| Multiple accounts | One auth per app-server process; with `chatgptAuthTokens` Exocortex picks the account per process | by design |
| Remote / proxy | `chatgpt_base_url` / `openai_base_url` config keys | present in binary, untested |
| Catalog | `model/list`; bundled catalog has 6.2 Sol/Astra (low…ultra, 272 k window, max 872 k) | verified |

Codex's own features Exocortex must switch off per thread:

- `multi_agent` (subagents; use `exo`)
- `goals` (Codex goals; Exocortex keeps its own)
- `memories`, plugins/apps
- possibly `sleep_tool` (use chrono)

This is the same treatment as Claude Code's Agent tool and its schedulers.

## Feature map: current provider → Codex provider

**Kept:** the feature works under the Codex provider, mostly through Codex's
own protocol. The "To build" notes say what Exocortex still has to write.

| Feature | Under Codex | To build |
|---|---|---|
| Effort menus | From Codex's catalog: low…max for 6.x; ultra kept, see Changed below | — |
| Fast / ultrafast | `serviceTier` per turn | — |
| Daybreak | `--cyber-access-program` / app-server Daybreak fields | Re-test |
| Usage bars (ChatGPT) | `account/rateLimits/*` replaces `usage.ts`'s own `wham/usage` fetch | Rewire bars; the reset-credit consume moves too |
| API-key spend tracking | Fed by `thread/tokenUsage/updated` | Add 6.2-astra pricing (currently records $0: `estimatedCostUsd: 0`, `unpricedRequests: 57` in the run) |
| API-key mode | `account/login/start {type: apiKey}` | — |
| ChatGPT login + account pool | Exocortex keeps OAuth, refresh and the pool, and hands Codex only access tokens via `chatgptAuthTokens`. Codex never holds the refresh token, so it can never rotate it out from under the main daemon, and worktree "never refresh shared login" rules carry over | — |
| Handoff / model switching / edit / rewind / trim | Thread per conversation plus a head mark (as gemini), and a new thread seeded by `thread/inject_items` when history diverged. Native items, better than Claude/Gemini's transcript | — |
| Steering | `turn/steer`, which is better than Gemini's interrupt-and-resend | — |
| History rendering | Codex items map to blocks: `commandExecution` → `exec_command`, `fileChange` → `apply_patch`, `dynamicToolCall` → host tool name, reasoning summary → thinking | Map like `tools/antigravity.ts`, so existing renderers and other providers' replay keep working |
| Round-by-round commit | `item/completed` + `onProviderRound` | As Claude/Gemini do |
| Token / context meter, tok/s | `tokenUsage.last`, item timestamps | — |
| Image input | Data URL | — |
| Image generation (`image` CLI) and transcription | Separate endpoints, not the chat harness; unchanged | Both still call ChatGPT's backend directly with the Codex originator. Leave for now |
| Safety denylist | Codex PreToolUse hook, or answer Codex's approval requests | Build the hook |
| Usage-limit waits / network-outage waits | Codex errors (rate-limit type, retries exhausted) | Map to the existing waits |
| /proxy from the Mac | `chatgpt_base_url` → the loopback forwarder | The forwarder allowlist must cover the paths Codex calls; the Mac daemon needs the codex binary. Untested |
| Tests | Fake app-server (JSONL fixtures, like `gemini/test-fixtures`) | — |

**Replaced by Codex's own:**

- Exocortex's OpenAI tool implementations (`exec_command`, `write_stdin`,
  `apply_patch`, `view_image`; docs/codex-primitives.md) become Codex's real
  ones.
- The system prompt becomes Codex's base instructions plus Exocortex's
  additions as `developerInstructions` (as Claude Code gets its append).
- Native compaction (`compaction`/`codexWindowId` plumbing) becomes Codex's
  automatic compaction; `/compact` calls `thread/compact/start`.
- The model catalog and its fallbacks become `model/list`.
- WebSocket/HTTP transport, incremental continuation, retries and prompt-cache
  keys move inside Codex. This is where the A/B's cache gain comes from.

**Changed:** `ultra` means "xhigh/max + automatic delegation" to Codex's own
multi-agent. With `multi_agent` off for `exo`, either ultra becomes plain max,
or ultra is the one setting that allows Codex subagents. This needs an owner
call.

**Lost (or weaker):**

- **Ctrl+A force-background of a running command.** Codex decides when to
  yield. `turn/interrupt` is the only lever.
- **Exocortex's prewarm on conversation open.** Codex warms its own
  connection when the thread starts.
- **Long chrono calls may need a cap.** If Codex times out a dynamic tool
  call, long chrono sleeps get a cap, as under Gemini (2m50s). The timeout is
  unverified.
- **Helper one-shots (titles, summaries, `/btw`).** These pay Codex's ~9 k-token
  base prompt unless run as ephemeral threads with a `baseInstructions`
  override (which exists).
- **Pinning.** Codex auto-updates itself (`daemon_updates`), so behaviour can
  shift under Exocortex. Pin the binary path and version and disable self-update.

## Build plan (step 2, after go-ahead)

1. **Client and selection.** `daemon/src/providers/openai/codex/`: an
   app-server client (bindings generated from the pinned binary), with
   `providers.openai.harness: "native" | "codex"`. The default stays native
   until parity. Exocortex owns a `CODEX_HOME` under its data directory,
   separate from `~/.codex`. Add a binary path and minimum version (≥0.171
   for 6.2) to doctor.
2. **Processes and threads.** One app-server per account with threads per
   conversation (idle reaping as in gemini `session.ts`). Persist the thread
   id and head in providerData; on divergence, start a new thread and inject.
3. **Auth.** `chatgptAuthTokens` from the existing pool, refresh served by
   `auth.ts`; API key via `apiKey`.
4. **Turn streaming.** Map items to callbacks and rounds; add dynamic host
   tools through the turn's tool executor; steer, interrupt, errors,
   usage-limit and network waits.
5. **Settings and usage.** Effort, tier and Daybreak per turn; rate limits to
   the usage bars; token usage to the meters and API-key spend.
6. **Safety and isolation.** PreToolUse safety hook. Turn off Codex
   subagents, goals, memories and plugins, and turn off self-update.
7. **Stale models (both paths).** Fallback list and default gain
   `gpt-6.2-astra` / `gpt-6.2-sol` with low…max/ultra efforts and
   272 k context. Add 6.2-astra pricing. Change `DEFAULT_MODEL_BY_PROVIDER.openai`
   from `gpt-6-astra` to `gpt-6.2-astra`.
8. **Verification.** Fail-fast unit tests on a fake app-server,
   `bun run check`, `scripts/dev/tui-stall-profile.ts` over `--ssh`, and an
   e2e on an instance-scoped test daemon (no goals) with a real
   tool / steer / handoff / compact turn.

**Open questions for the owner:** ultra semantics (above); whether helper
one-shots may stay on the direct API path in API-key mode; restoring the
ChatGPT login so rate limits and `/proxy` can be tested.
