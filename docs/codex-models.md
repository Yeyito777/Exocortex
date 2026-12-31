# Codex model catalog

Verified 2026-09-29 against Codex `ceea67163f` (`codex-rs/models-manager/models.json`)
and the account's `/backend-api/codex/models` response.

- New model: `gpt-6.1-sol`, 272K Codex context, low default effort,
  low/medium/high/xhigh/max/ultra, Responses Lite, low verbosity.
  Ultra reasoning maps to `xhigh` with delegation instructions, as in Codex.
- Latest size aliases: Astra = GPT-6, Sol = GPT-6.1, Luna = GPT-6;
  Terra remains GPT-5.6. Existing conversation/default model IDs are not rewritten.
- `/fast on` still means `service_tier: "priority"`; `/fast off` means standard.
  `/ultrafast [on|off]` independently selects the distinct `service_tier: "ultrafast"`
  only when advertised for the model/account. Both commands toggle their own tier
  when called without arguments and work inline, e.g. `explain this /ultrafast`
  or `/ultrafast on explain this`. `/default-model ... ultrafast` still saves it
  as the default tier.
  Missing metadata does not grant Ultrafast access. At verification time this
  Codex account advertised Priority only, despite public API Ultrafast availability.
  A fresh check with Codex client versions 0.160.0 and 0.161.0 also advertised
  only Priority. The default client version is now 0.161.0: 0.153.4 omitted the
  GPT-6.1 catalog metadata. Syntax highlighting/completion does not depend on
  entitlement; an unavailable inline Ultrafast selection blocks submission and
  leaves the prompt/settings intact rather than silently sending at another tier.
- Reasoning `ultra` and the Ultrafast service tier are independent settings.
- [`/model` with optional effort and speed](model-switching.md) also works
  inside a prompt, e.g. `/model astra xhigh fast explain this` or
  `explain this /model openai gpt-6.1-sol /effort max`. Model changes persist
  in the conversation. During a turn, standalone switches wait for the turn
  to end and inline switches are blocked. Modifiers are applied in textual order and invalid selections
  block submission without partially changing settings.

## GPT-6.3 Astra and client 0.177.3 (December 12, 2026)

Checked against Codex `219674a394` (`codex-rs/models-manager/models.json`,
"Add GPT-6.3 Astra to the Codex model catalogs") and a Pro 200 ChatGPT
account's `/backend-api/codex/models` response.

- The ChatGPT catalog is gated by `client_version`, and the server's gate is
  stricter than the bundled `minimal_client_version`. Visible models per
  version on the Pro 200 account:
  - `0.161.0` (the old default): GPT-6.1 Sol/Terra, GPT-6 Astra/Sol/Luna,
    GPT-5.6. **No GPT-6.2**: Exocortex only showed GPT-6.2 through its
    fallback list.
  - `0.175.0` and `0.177.0`: adds GPT-6.2 Sol/Astra. No GPT-6.3 Astra, even
    though `models.json` says `minimal_client_version: 0.177.0`.
  - `0.177.1` onward (checked 0.177.1/2/3, 0.178.0, 0.180.0): adds
    **GPT-6.3 Astra** at priority 1.
- The default client version is now **0.177.3** (the latest stable Codex
  release). `OPENAI_CODEX_CLIENT_VERSION` still overrides it.
- GPT-6.3 Astra on the account: 272K context (872K configurable maximum, not
  exposed), **medium** default effort (the bundled `models.json` says low; the
  server wins), low…max + ultra + `persistent`, Responses Lite, low verbosity,
  text/image/audio input. Exocortex shares GPT-6.2's request contract: ultra
  is sent as plain `max`. On the Codex harness, `/effort persistent` passes
  `persistent` directly to Codex at turn start. The app-server manages the
  instructions and rolling deadline (24 hours, renewed every 12 hours).
  The native loop does not offer this mode.
- Service tiers: Priority (`/fast`) only. **No Ultrafast on Pro 200**, matching
  the public API page ("supports Fast mode but doesn't support Ultrafast").
  Cyber programs: `standard`; Daybreak is unavailable for the model.
- Pricing (https://developers.openai.com/api/docs/models/gpt-6.3-astra):
  GPT-6.2 Astra's rates ($8 / $0.40 cached / $10 cache writes / $40 output,
  long context above 272K, Fast 2x). No Ultrafast rate.
- GPT-6.3 Astra is now the latest Astra size, so the `astra` delegation alias
  resolves to it and GPT-6.2 Astra counts as a legacy delegation model.
- The [Codex harness](codex-harness.md) separately pins app-server 0.177.3.

## Daybreak (October 6, 2026)

Checked against Codex `0b863c69f5`, notably `tui/src/daybreak.rs`,
`protocol/src/openai_models/access_programs.rs`, and `codex-api/src/common.rs`.
Upstream Daybreak selects a per-request cyber access program, not a wire model
slug or a Responses Lite switch. Exocortex exposes it as a selectable model alias.

- Select **`/model openai gpt-6-sol-daybreak`**. Only GPT-6 Sol / Blue is supported.
  It appears beside GPT-6 Sol in model completion when available. There is no
  `/daybreak` toggle or separately persisted mode flag. Defaults and inline
  model selection work normally.
- Discovery must advertise `available_access_programs.cyber: ["daybreak_blue", ...]`
  on GPT-6 Sol. No fallback entitlement, and no automatic model substitution.
  The current account advertises Blue on **GPT-6 Sol**, but not GPT-6.1 Sol.
- Personal Daybreak Blue needs a session signed in with a registered physical
  FIDO2 key (synced passkeys don't count). Otherwise the server refuses with
  "not authenticated with one of your authorized hardware keys", even on
  non-Daybreak models. Fix: `/login openai code` (or `browser`), then sign in
  with the key. Naming the method signs the same account in again even when the
  stored session is valid; running turns reconnect on the new token.
- Requests use **`model: "gpt-6-sol"`** plus
  `access_programs: { cyber: "daybreak_blue" }`, preserving Sol's effort,
  tools, speed, context and transport behavior. Standard Sol sends `"standard"` when
  advertised, otherwise omits the field. HTTP, WebSocket, retries, tool rounds,
  replay, and native/plaintext compaction share the same treatment.
- Conversation storage, summaries, queues, cloning, and resumed clients retain
  the alias. Account/catalog changes cannot silently downgrade Daybreak turns.
  Normal model-switch streaming protections apply. The alias resolves before
  replay-scope checks, so standard and Daybreak Sol share base-model reasoning
  scope without allowing other models/accounts. Inference enforces authorization.
- The retired hidden model is no longer listed or accepted for new selections.
  Old `gpt-daybreak-blue-latest` conversations migrate to the selectable alias,
  preserving historical messages and compaction provenance. Saved defaults
  and queued draft selections also normalize to the alias.

Validation:

- Typecheck passes; shared/TUI suite: 1,253 passed.
- Daybreak boundary/turn/queue/compaction cases and HTTP/WebSocket wire tests pass.
  Storage/migration/loader regression group: 47 passed.
- Nested `dwm`/`exotest`: the exact alias returned `DAYBREAK_ALIAS_OK`; ordinary
  model switching, unsupported alias rejection, persisted reload (no separate
  flag), and a resumed `DAYBREAK_RESUMED_OK` turn were checked.
- Full daemon suite has two clone-integrity failures, reproduced on untouched
  `34031f8`. Earlier runs also varied on shell/loader/background timing checks.
  These unrelated tests were not weakened or changed.

## ChatGPT subscription eligibility (September 29, 2026)

OpenAI introduced **Pro 500 ($500/month)** on September 29. Among Pro plans,
Astra Ultrafast is available only on Pro 500 at launch. Pro 100 and Pro 200
do not gain access by purchasing credits; grandfathered Pro 200 usage does not
grant Ultrafast either. Eligible Enterprise/Edu workspaces have separate
billing, admin, and inference-residency requirements. No date for Pro 200
Ultrafast access is announced in these sources.

- https://help.openai.com/en/articles/6825453-chatgpt-release-notes
- https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers
- https://learn.chatgpt.com/docs/agent-configuration/speed

This is separate from API Ultrafast availability. Subscription included-usage
and credit multipliers are not API token prices.

Pricing sources (API-cost estimates, not ChatGPT subscription charges):

- https://developers.openai.com/api/docs/models/gpt-6.1-sol
- https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast
- https://developers.openai.com/api/docs/guides/ultrafast-mode

GPT-6.1 Sol cached reads are 5%, not GPT-6 Sol's 10%. Published Astra Ultrafast
rates are recorded separately; unpublished model/tier combinations stay unpriced.

## Initial implementation validation (before the separate `/ultrafast` command)

- `bun test tui/src shared/src`: 1,127 passed.
- `bun test daemon/src`: 1,133 passed; two existing failing test groups
  (oversized-image compaction and orchestrator persistence). Both reproduced
  on the unchanged base commit `7691938` in a separate, temporary worktree.
- Shared/daemon typechecks pass. The TUI typecheck still reports the same
  pre-existing narrowing error at `historynavigation.test.ts:79`, also reproduced
  on that base commit.
- Nested `dwm` + `exotest`: live GPT-6.1 Sol replies succeeded in standard and
  Fast modes; unadvertised Ultrafast was rejected without changing the tier.
  Migration, reopen/clone, capability gating, wire/billing tier, and exact pricing
  are covered by regression tests.
