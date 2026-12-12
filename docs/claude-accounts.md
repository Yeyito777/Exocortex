# Several Claude accounts

Exocortex can run Claude conversations on more than one Claude subscription
(for example two Max plans owned by the same person). Each account is its own
Claude Code configuration directory, which is Claude Code's documented way to
stay signed in to several accounts ("Log in with multiple accounts" in Claude
Code's authentication docs). For its own turns Exocortex only chooses which
directory a Claude Code process starts with (`CLAUDE_CONFIG_DIR`). Each
account signs in through Claude Code's own login, and Claude Code refreshes
its own tokens.

One exception: a daemon that lends its Claude logins to another machine
through [/proxy](provider-proxy.md) reads the access token Claude Code stored
for the account a proxied request was routed to (its `.credentials.json`, or
the macOS Keychain item Claude Code keeps for that directory) and puts it in
that request's `Authorization` header. The token never leaves that daemon:
it is not logged, not stored elsewhere, and never sent over the /proxy link.
An expiring token is refreshed by Claude Code itself (a bare usage probe on
that account), so refresh-token rotation stays with Claude Code.

An account may also hold a year-long token that its turns run on instead of
the four-week login: see [Long-lived tokens](#long-lived-tokens).

Code: `daemon/src/providers/anthropic/accounts.ts` (registry and directories),
`routing.ts` (decisions), `account-pool.ts` (runtime state, combined usage),
`auth-cache.ts` (sign-in checks), `usage.ts` (per-account usage).

## Accounts

- **`main`** is the existing login, whatever directory Claude Code uses
  without help (normally `~/.claude`). Exocortex sets no `CLAUDE_CONFIG_DIR`
  for it.
- Every other account is a directory, by default `~/.claude-<name>`. When it
  is added, Exocortex links the main directory's `projects/` (Claude Code
  sessions), `settings.json`, `CLAUDE.md`, `skills/`, `agents/`, `commands/`,
  `plugins/`, `output-styles/`, `hooks/` and `statusline-command.sh` into it,
  where they exist. Sessions therefore resume on any account, and every
  account runs with the same settings. The login (`.credentials.json`,
  `.claude.json`) stays in each directory.
- The registry is `anthropic-accounts.json` in the instance's data directory.

```
/account claude                       # every account: sign-in, limits, usage, warm conversations
/account claude add max2              # create ~/.claude-max2 and register it
/account claude add max2 <dir>        # use another directory
/account claude remove max2           # unregister (the directory and login stay)
/account claude route pace|order|prefer max2   # how new work picks an account
/account claude ends max2 2026-12-15  # its subscription ends (clear: `ends max2 clear`)
/account claude pause max2            # no new work for it (`resume max2` undoes)
```

See [Changing routing](#changing-routing).

`/accounts` (or `g a` in normal mode) opens the Accounts screen once more than
one account is set up: a small card with one row per account, Claude's and
OpenAI's, each with a state dot and its 5-hour and weekly bars and the time to
each reset. The account this conversation runs on (OpenAI: the current login)
is highlighted and the one new work goes to is tagged "new work". A limited
account says for how long; a blocked, signed-out or non-subscription one shows
that word instead of its bars. Under the table, a dim note appears only when
it says something the rows do not: that new work skips an account near its
limit, that no account can take it, or the command that signs an account in.
It updates live while open; Esc or q closes.
The daemon's `accounts` command carries the same data
([direct daemon commands](daemon-ipc.md)).

After `add`, sign the account in from a terminal with Claude Code's own login.
`/account claude add` prints the exact command:

```
CLAUDE_CONFIG_DIR=~/.claude-max2 command claude auth login --claudeai
```

(`command` skips shell aliases such as `claude --permission-mode …`.) Running
`CLAUDE_CONFIG_DIR=~/.claude-max2 claude` and using `/login` inside it works
too. Then run `/account claude` to check that it shows `ready`.

## Which account runs a turn

Decisions happen at turn boundaries, never mid-turn
(`routeClaudeTurn`, `routing.ts`):

1. **A conversation stays on its account** while any of these hold:
   - its Claude Code process has background tasks (moving would stop them);
   - its process is still open (it closes 30 minutes after an idle turn,
     inside the cache's hour below, so it pins nothing the cache does not);
   - its prompt cache is warm: less than an hour since its last request.
     The cache belongs to the account's organization and does not carry
     over. Claude Code 2.1.x writes the main conversation's cache with a
     one-hour TTL on a subscription within its limits (its `promptCacheTtl`
     setting: "Unset = automatic: 1 hour on a Claude subscription"; SDK
     turns count as the main conversation), sometimes five minutes, so one
     hour is the safe bound.

   The exception is an account that cannot serve the turn at all: signed out,
   failing authentication, or rejected at a usage limit. Then the
   conversation moves (unless background tasks pin it, or no other account can
   take it).
2. **A conversation whose cache is cold** moves only when that clearly helps:
   its account is below a floor (under 10% left in its 5-hour or weekly
   window) and another account is above both, or another account scores at
   least 1.25 times its own by rule 3. The margin keeps conversations from
   ping-ponging between accounts at about the same pace. The next turn
   rewrites the cache wherever it runs, so a cold move costs nothing extra.
3. **New conversations, exo subagents and helper requests** (titles,
   summaries, compaction) go to the account furthest behind its weekly pace,
   among accounts that are signed in, not limited, and above both floors.
   The goal is that every account's weekly budget is used up right at its
   own reset, with the accounts burned in parallel rather than one after the
   other:
   - an account's urgency is its weekly headroom divided by the hours until
     its weekly window resets: the burn rate it needs to use the rest by its
     reset. Unused capacity is lost at a reset, so the higher it is, the more
     capacity is at risk. With equal headroom the sooner reset wins; with
     equal resets the account with more room wins; over time the accounts
     converge to the same pace. A window at 0% with a reset time is already
     counting down. One with no reset time, or past its reset, is a fresh
     week: 100% over 7 days from first use;
   - urgency is damped by the 5-hour window: in full from 40% 5-hour headroom
     up, fading linearly to nothing at the 10% floor. An account deep into its
     5-hour window hands new work off before that window blocks, so bursts use
     both accounts' 5-hour windows;
   - scores within 10% of the best count as a tie, broken by the fewest
     running turns (usage readings lag, so a burst of subagents would
     otherwise all land on one account), then the higher score, then account
     order.

   If every account is below a floor, work still runs, on the account with the
   most headroom left.

   For example, with `main` at 0% weekly resetting in 154 hours and `max2` at
   26% weekly resetting in 149 hours, `main` needs 100/154 = 0.65 points an
   hour and `max2` 74/149 = 0.50, so new work goes to `main` until the two
   paces meet, and from then on is shared between them.

   An account whose subscription ends before its weekly reset (one set not
   to renew, with `ends`) loses its headroom at the end, so its urgency
   counts the hours until the end instead: `max2` at 4% weekly with 72 hours
   left needs 96/72 = 1.33 points an hour, and takes new work first until
   its pace meets the others'. The 5-hour damping still hands bursts off.
   Once the end passes it takes no new turns, its conversations move off at
   their next turn, and it counts toward nothing (bars, capacity), whatever
   its login says.

   This is the default mode, `pace`; [Changing routing](#changing-routing)
   has the others.
4. Subagents do not inherit their parent's account; each is placed by rule 3.

A conversation that moves shows a notice in its transcript, for example
`Claude account switched from "main" to "max2": "main" is at a usage limit.`
Its Claude Code session resumes from the shared `projects/`. If that resume
fails on the new account, Exocortex replays the conversation into a fresh
session, as for any failed resume. Verified live (Claude Code 2.1.x, Oct 2026):
a session written on one account, including thinking blocks signed for that
account's organization, resumes on the other account in both directions
without error, so the fallback is not needed for a move.

The log names each decision and why, for example
`Claude account main for <conv> (new: it is furthest behind its weekly pace
(100% left over 6.4 days vs 74% over 6.2 days))` or
`conversation <conv> moves from Claude account max2 to main (cold-move: …)`.

With one account every turn runs on `main` and nothing above applies.

Under [/proxy](provider-proxy.md) the remote daemon routes the proxied
machine's turns across its own accounts with the same rules, per request:
the local daemon names each conversation (`<host>/<conversation id>`), the
remote keeps its assignment as `proxy:<host>/<conversation id>`, and every
response's rate-limit headers update the account that served it. A request
refused at a usage limit is retried once on the account routing picks next,
and an account whose login cannot be refreshed is kept out of routing as
for a failed turn. A move is announced in the proxied conversation's
transcript, as above. The session needs no resume: the local Claude Code
process stays the same and only the login attached on the remote changes.
Rule 1's live-process and background-task pins do not apply to proxied
conversations (moving does not touch the local process); the warm cache
still keeps them in place.

## Changing routing

How new work picks an account can be changed while the daemon runs, with no
restart. It applies from the next routing decision and is kept across
restarts in `config/config.json` (`providers.anthropic.routing` and
`providers.anthropic.accounts`, `routing-settings.ts`); editing the file
directly works the same way, as it is read at every decision.

```
/account claude route pace            # default: furthest behind its weekly pace
/account claude route order           # the first account in order (main, then as added) that can take it
/account claude route prefer max2     # max2 while it can take new work, else by pace
/account claude ends max2 2026-12-15  # subscription ends at the end of that day (local time)
/account claude ends max2 2026-12-15T12:00:00-05:00
/account claude ends max2 clear
/account claude pause max2            # keep it out of new work
/account claude resume max2
```

```json
"anthropic": {
  "routing": { "mode": "prefer", "prefer": "max2" },
  "accounts": { "max2": { "subscriptionEndsAt": "2026-12-15T12:00:00-05:00", "paused": false } }
}
```

- "Can take new work" is the same in every mode: signed in, not limited, not
  paused, subscription not ended, above the 5-hour and weekly floors (and
  the Fable floor for a Fable turn).
- In `order` and `prefer` modes a conversation whose cache is cold moves to
  the account new work goes to. Rule 1 holds in every mode: a warm cache, a
  live process or background tasks keep a conversation where it is, so
  changing the mode never costs a warm cache.
- A paused account keeps its conversations while their cache is warm; a cold
  one moves off. If no other account can take a turn, work still runs on it
  rather than fail.
- `/account claude` names the mode, each account's subscription end ("ends
  Tue, Dec 15, 12:00 PM (in 2d21h)") and pauses; the Accounts screen tags an
  account `paused` or `ends 2d21h`, and shows an ended one as "subscription
  ended". The daemon's `account` command takes the same changes
  ([direct daemon commands](daemon-ipc.md)).

## Limits and blocked accounts

- A `rate_limit_event` with `status: "rejected"` (or a turn that moved onto
  extra usage, which Exocortex stops) marks the account limited until the
  reported reset. An allowed request clears it. A limited account takes no
  turns but still counts in the usage bars at its full share. A turn stopped
  for extra usage runs on like a turn refused at a limit
  ([usage-limit waits](usage-limit-waits.md)): on another account, on API
  credits, or after the reset; it never ends in an error for the agent to
  plan around.
- A turn that fails authentication on an account keeps that account out of
  routing for 15 minutes when there are other accounts, then its sign-in is
  checked again. If another account is signed in, the failed turn runs again
  on it at once instead of ending in an error. Signed-out accounts take no
  turns.
- An account whose organization refuses its Claude subscription (paused after
  a declined renewal, lapsed, or Claude Code access switched off; Claude Code
  says "Your organization has disabled Claude subscription access for Claude
  Code", a 403 `permission_error` / `oauth_not_allowed_for_organization` that
  it tags `oauth_org_not_allowed`; `account_on_hold` is treated alike) is
  blocked for 20 minutes (`SUBSCRIPTION_BLOCK_MS`, `auth-cache.ts`), with one
  account too. Its login still works, so a sign-in check does not end the
  block; its end does, or any request on the account that goes through. A
  blocked account counts as unable to serve the turn (rule 1's exception), so
  its conversations move even while their cache is warm or their process is
  open; background tasks still pin. The failed turn runs again at once on
  another account that is signed in and not at a limit, else on API credits
  where the conversation may use them (it counts as a plan limit for the
  fallback below, unlike a sign-in problem). With neither, the turn ends with
  an error that names the account, says its subscription access is paused,
  and when it is tried again. After the block a turn tries the account again;
  still refused, it is blocked again. Under /proxy the remote reads a
  subscription lease's 403 body and retries the request once elsewhere.
- An account's usage comes from its turns' `rate_limit_event`s and from the
  `/usage` poll, which reads about a point higher for the same moment. Within
  one window (same reset time) a report up to 5 points lower keeps the higher
  figure, so the bars never step back; a new window, a bigger drop or a drop
  from 100% to under it takes the report as it is.

## The Fable allowance

Fable models draw on an allowance of their own: a share of the account's
weekly limit (50% on Max, Nov 2026). Claude Code's `/usage` report lists it as
the `weekly_scoped` row of `limits` whose scope names the model Fable (percent
of the allowance, its reset, and its share in `weekly_scoped_shares`); a
turn's `rate_limit_event` carries it as the `seven_day_overage_included`
window, which Claude Code itself calls the "Fable limit". Each account's
reading is kept with its usage (`usage.fable`, `usage.ts`).

Past the allowance the API refuses Fable requests, or bills them to paid
extra usage where the account has that on, which Exocortex never lets a turn
do. Either is a limit of Fable alone: the account's other models go on, so it
is **not** an account at a usage limit, and never a reason to use API
credits. What a Fable conversation's turn does (`routeClaudeTurn`,
`account-pool.ts`; rules in `routing.ts`):

1. **Another account with allowance takes it.** A Fable turn is routed by the
   Fable allowance as well as the plan's windows: an account out of it cannot
   serve the turn, whatever its cache or background tasks, and new Fable work
   keeps `fableFloor` (10% of the allowance) clear and is paced by the tighter
   of the week and the allowance. The move is announced like any account switch.
2. **No account has any: the turn runs on Opus** (`FABLE_FALLBACK_MODEL`,
   `models.ts`) where any other model's turn would run, on the subscription,
   with one notice in the conversation saying so and when the allowance
   resets. The conversation's model stays Fable: each turn is routed again,
   and the first one after an account has allowance runs Fable, with a notice.
3. **On API credits a Fable conversation runs Opus too**, so credits pay
   Opus prices. It gets there only as any conversation does: every account at
   a plan limit, or the /proxy link down.

How a turn learns the allowance ran out, in Claude Code 2.1.321 (read from its
binary and docs; no account had run out when this was written, so the first
real one is logged raw as `Fable allowance signal`): a `rate_limit_event`
with `status: "rejected"` and `rateLimitType: "seven_day_overage_included"`;
an assistant API error of kind `model_requires_usage_credits`; and the
result's text (`You've reached your Fable limit`, `You're out of usage
credits`, `Fable 5.2 requires usage credits`). Any one is enough
(`stream.ts`), on a Fable turn only. The turn ends as a `ClaudeFableLimitError`,
which is retried like a usage limit; the retry is routed as above. A refusal
holds until the allowance's reset, a full `/usage` report showing allowance
left, or a Fable request going through.

Claude Code has a model switch of its own for this ("Switched to … · Fable
requires usage credits"), which needs a host that answers its consent
dialog. Exocortex declares no dialog kinds, so Claude Code sends the request
and the API decides. Should Claude Code switch a session anyway
(`model_consent_fallback`), the turn is stopped and starts over under the
routing above, so only one mechanism picks the model.

Under /proxy the remote routes each request by its model (read from the
request body, `endpoint.ts`), and its shared pool carries every account's
allowance. The proxying daemon runs Opus while that pool shows no account
with allowance left, or for 15 minutes after a Fable refusal reached it.

## API credits when every account is at a limit

App conversations are routed the same way; an app can keep its turns off
credits or have them stop instead of waiting (`route`, see
[app API](app-api.md#accounts-and-api-credits)).

Each Claude Max plan comes with Claude API credits ($200 a month) that pay for
the Claude API and the Agent SDK, not interactive Claude Code. While every
subscription account is at a usage limit (5-hour or weekly, as routing sees
it; not when they are only signed out), turns run on those credits instead:
the same Claude Code path, model and settings, only authenticated with an API
key. An account whose subscription access is paused counts as at a limit here
(see [Limits and blocked accounts](#limits-and-blocked-accounts)). They go back
to the subscriptions as soon as one can take work. Helper
requests (titles, summaries, compaction) fall back too. Code:
`daemon/src/providers/anthropic/api-credits.ts`.

```json
"providers": {
  "anthropic": {
    "apiCreditFallback": {
      "enabled": true,
      "strategy": "expiry",
      "minBalanceUsd": 2,
      "keys": [
        { "secret": "ANTHROPIC_API_KEY_MAIN_CREDITS", "label": "main", "account": "main",
          "console": { "org": "<organization uuid>" },
          "grants": [
            { "label": "Max", "amountUsd": 200, "expires": "2026-11-11", "monthly": true },
            { "label": "YC", "amountUsd": 500, "expires": "2027-04-18" }
          ] },
        { "secret": "ANTHROPIC_API_KEY_MAX2_CREDITS", "label": "max2", "account": "max2",
          "console": { "org": "<organization uuid>", "browserContext": "claude-max2" },
          "grants": [{ "label": "Max", "amountUsd": 200, "expires": "2026-11-18", "since": "2026-10-29", "monthly": true }] }
      ]
    }
  }
}
```

- **Keys** are names in the `secrets` store, never values. A key whose
  secret does not exist is skipped (the store is checked every few minutes).
- **Which key a turn takes** (`pickApiCreditKey`, api-credits.ts), among the
  keys that are in the store and not out of credits, rejected or
  rate-limited:
  1. **A conversation stays on its key** while its prompt cache there is
     warm: less than 5 minutes since its last request on it. Each
     organization caches apart, so a move rewrites the whole cache. Claude
     Code on an API key writes the cache with a 5-minute TTL (the one-hour
     TTL is a subscription's; seen in credit turns' usage on 2026-10-29), so
     unlike an account's hour this is short, and an open process pins
     nothing. A process with background tasks keeps its key, as it keeps
     its account. A key that refuses (out of credits, rejected, rate-limited)
     cannot keep anyone.
  2. **New conversations, helper requests and conversations whose cache is
     cold** go to the key whose Console organization has the grant that
     expires soonest with at least `minBalanceUsd` left (grants used up don't
     count), ties in config order. With `main` holding only its YC grant
     (expires in 169 days) and `max2` an untouched Max grant (18 days), new
     work goes to `max2`.
  3. **Config order** instead of rule 2 while any usable key has no recent
     Console figures (never synced, or the last sync over 3 hours old, the
     `≈` on the Accounts screen): the configured `grants` alone are not
     trusted to rank. `"strategy": "order"` always uses config order; rule 1
     applies either way.

  A key with less than `minBalanceUsd` left (default $2) is skipped while
  another has more, warm cache or not; when every key is that low they are
  still used, by the same rules, and the API's refusal ends each one. A move
  between keys is announced to programs only (`api_credits` route event with
  the new `creditKey`; hidden from chat), and the log says why, for example
  `<conv> moves from API-credit key "main" and runs on API credits "max2"
  (…; key: its cache on "main" is cold; its credit expires soonest: $200 in
  18d, vs "main" 169d; …)`. /tokens shows the key new credit turns take and
  why (`New credit turns go to max2 (its credit expires soonest: …)`).
- **The key never reaches an agent.** A local turn gives Claude Code an
  `apiKeyHelper` (`--settings`) that runs `secrets run --allow NAME -- printenv
  NAME`, which Claude Code prefers to the account's subscription login. The
  key is in no environment a Bash tool inherits, and in no log, transcript,
  config or message. The account still picks the configuration directory, so
  sessions resume as usual. These turns always keep the SDK's own entrypoint,
  even with the [custom one](anthropic.md#entrypoint) on: they are Agent SDK
  requests, which the credits cover (checked live on 2026-10-29: the Console
  lists them under Logs as API requests), and a credit-only organization refuses
  other labels.
- **/proxy**: a remote serving another machine's turns signs their Messages
  API requests with the key (`x-api-key`, without the OAuth beta, with the
  SDK's entrypoint back in the User-Agent if the other machine uses the
  custom one), counts
  their spend from the response stream, and tells the other machine
  (`x-exocortex-claude-api-credits`), so its turns are marked the same way.
  The other machine takes a Messages answer without that header as served on
  a subscription, and follows only these reports for the move onto credits
  and back (its own route always says `main` with no credits).
  Claude Code's account endpoints keep the subscription login. The other
  machine's daemon must be updated too: an older one keeps waiting for a
  subscription to reset.
- **Out of credits** (the API answers that the credit balance is too low, or
  billing refuses): the key sits out until its next renewal (`renewsOnDay`,
  else its monthly grant's expiry day, else a day; on the renewal day itself it
  is tried every 3 hours until the grant lands), and the turn moves to the next
  key. With none left, the turn waits for a subscription to reset, like any
  usage limit. No key is retried in a loop. A key the API rejects sits out an
  hour; one it rate-limits (429, after Claude Code's own backoff) a minute,
  and the turn is retried at once on another key that has credit (under
  /proxy, the request is retried once on it).
- **/proxy down:** with `"whenProxyDown": { "afterSeconds": 60 }`, a machine
  that sends Claude through /proxy also runs its turns on these keys, directly,
  while the proxy cannot serve it, whether or not it has a login of its own;
  see [provider-proxy.md](provider-proxy.md#api-keys-when-the-proxy-is-down).
  Off when unset. `console` and `account` are optional on a key: without
  `console` there is no sync and the balance is `grants` less counted spend
  (`≈`); without `grants` either, none shows.
- **The spend cap** is the credits themselves: an organization without a card
  or auto-reload refuses requests once they run out.
- **Visibility**: the usage block shows it (neither the turn's metadata line
  nor the transcript notes it; programs get the move as an event and
  `turn_result.billing`, see app-api.md). Which conversations last ran on credits is kept in
  `runtime/anthropic-conversation-credits.json`, so a restart is no move. While turns
  run on them, the status bar's usage bars give way to two rows:

  ```
    Credit: [████████████████████░] $862/$900
    Expiry: $162 12d · $200 19d · $500 170d
  ```

  Credit is everything left over everything granted, across every configured
  key, each Console organization once (`≈` and red as on the Accounts screen,
  "sign-in needed" after it); Expiry lists each grant that has not expired
  with what is left of it (the Console's own figure per grant, less the spend
  counted since the last sync from the one expiring soonest), soonest first.
  When a subscription is back is in /tokens and on the Accounts screen. A
  narrow terminal lists fewer grants (`+2`). An older daemon sends no pool: the bars stay, with "API credits
  max2" / "$199 left" beside them. What turns spend is
  estimated at list prices from the responses' usage and kept in the API-key
  ledger as `anthropic-credits:<secret>`; /tokens shows this cycle's.
- **Accounts screen**: a Credits column per account: the balance, then the
  time until each grant expires, soonest first (`$688 13d · 171d`), bold blue
  with `◀` while a turn spends it, red under a tenth of what was granted
  (a red `$0` once none is left, so a spent account doesn't look like one
  without credits), with a leading `≈` while it is only an estimate.
- **Real balances** come from the Claude Console (`credit-sync.ts`). The Admin
  API is not offered to individual organizations and an ordinary key cannot
  read the balance, so the daemon asks the way the Console's billing page
  does: a GET of `/api/organizations/<console.org>/prepaid/credits`, made by
  the page itself in a background vimbrowser tab of `console.browserContext`
  (unset: the default context), which must be signed into that account. The
  cookies stay in the browser; Exocortex keeps each grant's remaining amount,
  amount, name and expiry (`runtime/anthropic-credit-sync.json`). Grants are
  discovered there, so renewals and new grants show up by themselves. It syncs
  about hourly, when the fallback starts on a key, and when a key runs out
  (no sooner than 5 minutes apart). Between syncs the balance is the last
  sync's less the spend Exocortex counted since, from the grant expiring
  soonest; a grant past its expiry drops out at once. Only GETs; the org UUID
  is in config, not secrets.
- **When a sync fails** (vimbrowser not running, a timeout, a 401/403, a
  session sent to a sign-in page), the last figures stay, marked `≈` once they
  are over 3 hours old. Before any sync succeeds, the balance is the configured
  `grants` less the counted spend, also `≈` (a `monthly` grant is assumed to
  renew with the same amount on its expiry day; `since` is the day it was first
  credited). One log line per streak of failures, one when it works again; a
  failing organization is tried again hourly, whatever asks sooner. A signed-out
  session shows a muted "sign-in needed" next to the credits; sign that
  vimbrowser context in again by hand (nothing signs in automatically).
- OpenAI's row shows `providers.openai.credit` the same way, always `≈`: it is
  the grant less what Exocortex counted (platform.openai.com was not signed in
  in vimbrowser to read a real one).

## Testing routing live

Real usage cannot be moved, so a test daemon can steer routing with a JSON
file named by `EXOCORTEX_DEV_CLAUDE_ROUTING` (dev/test only; unset, nothing
changes). It is read again at every routing decision, so a test can edit it
while the daemon runs, and it changes only what routing sees: the usage bars
and `/account claude` keep showing real usage
(`routing-dev-overrides.ts`).

```json
{
  "policy": { "cacheTtlMs": 20000, "weeklyFloor": 15, "coldMoveRatio": 1.5 },
  "accounts": {
    "main": { "usage": { "fiveHour": { "utilization": 20, "resetsInMs": 7200000 },
                         "sevenDay": { "utilization": 95, "resetsInMs": 3600000 } } },
    "max2": { "limitedForMs": 600000 }
  }
}
```

`policy` takes any `RoutingPolicy` field (`routing.ts`): `cacheTtlMs`,
`fiveHourFloor`, `weeklyFloor`, `fableFloor`, `fiveHourComfort`, `scoreTie` and
`coldMoveRatio`. Per account, `usage`
replaces its usage snapshot (windows take `resetsAt` or `resetsInMs`),
`limitedForMs` / `limitedUntil` mark it rejected at a limit,
`usage.fable` sets its Fable allowance and `fableLimitedForMs` marks a Fable
request refused (on top of its real usage when `usage` is not given), and
`available: false` treats it as signed out or blocked. To try the API-credit
fallback, mark every account limited; turns then run on the first key. Start a worktree's
daemon with it, for example
`EXOCORTEX_DEV_CLAUDE_ROUTING=/tmp/routing.json bun run src/main.ts` in
`daemon/`, after copying the main instance's `anthropic-accounts.json` into the
worktree instance's data directory. The daemon logs a warning when it is
active.

## Sign-in checks

Claude Code's short-lived commands such as `claude auth status` can start an
OAuth refresh and exit before saving it, which leaves the login expired
(anthropics/claude-code#95822). Exocortex therefore checks each account's
`claude auth status` at most every 10 minutes (every minute while signed out,
so a new login shows up), and not before every turn. A turn that reports usage
counts as a fresh check. `/account claude` and `/login anthropic` check right
away.

### A login ends about four weeks after sign-in

Anthropic ends each Claude Code login a fixed time after `claude auth login`
(27.6 to 28.6 days seen, Nov 2026), however often it was used. The next
refresh is then refused with "Refresh token expired", Claude Code reports
"this login reached its time limit and cannot be renewed", clears the tokens,
and the account shows as signed out until someone signs in again. Nothing
on this machine causes or can extend it. A claude.ai browser session ends on
about the same schedule, so an account's limit-resets session (below) made
on the same day as its login goes on the same day.

The end date is in the login itself, not a secret:

```bash
jq '.claudeAiOauth.refreshTokenExpiresAt / 1000 | todate' ~/.claude-max2/.credentials.json
```

Signing in again before that date starts a new four weeks.

### Long-lived tokens

An account can run on a `claude setup-token` token instead: Anthropic issues
it for a year, it bills the same subscription, and Claude Code's own
time-limit message recommends it for unattended use. Measured on Nov 13 2026
(Claude Code 2.1.321, a Max account): the same models and effort levels, the
1-hour prompt cache, and the same limit events during turns as the login.

What the token cannot do: it carries the inference scope only, so Anthropic
refuses it the plan's usage report (`/usage`: "OAuth token does not meet scope
requirement user:profile") and it cannot say whose it is or when it ends.
Exocortex makes up for each:

| Without the login | What Exocortex does |
|---|---|
| No usage report | One request of one output token (Haiku) at most every 5 minutes while the account is idle; its response headers carry the 5-hour and weekly windows. Every 30 minutes one more on the Fable model, for the Fable allowance. Turns report usage as always. |
| No owner | The email, organization and plan are recorded with the token when it is set, from the account's login at that moment. Anthropic's answers name the organization; a token of another organization is refused. |
| No end date | The mint date is recorded; `/account claude` shows the end, and from 30 days before it the account's row on the Accounts screen says `token ends 12d` and the log repeats it daily. |
| No reset counts | They still need the account's claude.ai session (below), which still ends every four weeks. |

While the account's login also lasts, the usage report comes from the login
(the full one: reset grants, the Fable allowance's share), and no request is
sent for it.

To put an account on a token, signed in to that account in the browser:

```bash
CLAUDE_CONFIG_DIR=$(mktemp -d) claude setup-token   # authorize in the browser; it prints the token once
secrets add CLAUDE_SETUP_TOKEN_MAX2 --stdin          # paste it; never into a file or a chat
scripts/claude-account-token max2                    # checks it with Anthropic, records it
```

`scripts/claude-account-token <account>` reads the secret
`CLAUDE_SETUP_TOKEN_<ACCOUNT>` (or `--secret NAME`), asks Anthropic that it is
taken and belongs to the organization the account's login is signed in to, and
writes the secret's name, the mint date (today, or `--minted DATE`) and the
owner to `tokens` in `anthropic-accounts.json`. The running daemon picks it up
at the account's next sign-in check. `--check` only checks; `--remove` puts the
account back on its login. For a new token a year later, replace the secret
and run it again.

How it runs:

- **Turns.** The account's Claude Code processes get the token as
  `CLAUDE_CODE_OAUTH_TOKEN`, which Claude Code prefers to the login in the
  directory and does not pass on to the commands its tools run. The directory
  stays the same, so sessions resume as before. The value is read from the
  secrets store into the daemon's memory; it is never logged or written out.
- **Sign-in check.** The 1-token request is the check: `claude auth status`
  would only say that a token is set. The account shows as signed in with
  the recorded email and plan.
- **A refused token** (401, or a 403 naming the token) is set aside and the
  account goes back to the login in its directory. With no login left it is
  signed out, and its turns move to another account as for an ended login.
  The same token is asked about again after 15 minutes, a changed secret at
  once.
- **/proxy.** Requests routed to the account are signed with the token; a 401
  sets it aside and the retry uses the login.
- **API credits.** Unchanged: the `apiKeyHelper` of a credit turn takes
  precedence over the token as it does over a login, and such a process is
  not given the token.

Code: `account-token.ts` (the value, the request, refusals), `usage.ts`
(`probeTokenAccountUsage`), `auth-cache.ts` (`claudeAccountAuthStatus`).

## Usage bars

The 5-hour and weekly bars show the combined usage of the accounts that are
signed in and not blocked: each account adds 100%, so two accounts fill a
0–200% bar (`137/200%`). Next to each bar, "resets in" lists the accounts'
reset times, soonest first, at most two (`resets in 1h20m · 3h05m`,
`resets in 3d · 5d`). With one account the bars are unchanged.
`/account claude` shows each account's own windows.

Verified accounts have no 5-hour limit: `/usage` reports `five_hour: null` for
them. The 5-hour bar then counts only the accounts that still have the limit
(`1/100%`, with only their reset times) and crosses out the others' share of
the bar; with no account left it reads `not applicable`. Only a `/usage` report
clears the window, since a `rate_limit_event` can leave a window out for no
reason, but an event that leaves out a window the account still holds doesn't
put off the next poll. An account whose usage isn't known yet stays counted.
Such an account always has full 5-hour headroom in routing.

The Fable allowance (see "The Fable allowance") is a bar of its own, combined
like the weekly one (`18/200%`, each account's reset). With no 5-hour limit on
any account it takes the 5-Hour row's place, above Weekly (Weekly is always the bottom row); while that row is
in use (some account has a 5-hour limit) it sits beside the bars as two short
rows (`Fable 18/200%` over `resets in 4d6h · 4d11h`), which go first when the
terminal is too narrow for both. Like the 5-hour bar it counts only the
accounts that have an allowance (`fableCapacity`) and crosses out the others'
share; with no allowance on any account nothing of it shows. The Accounts
screen has a Fable column while some account reports an allowance (crossed
out for one that has none), and tags an account `Fable out` when a Fable
request was refused though the bar reads under 100%; `/account claude` lists
it after the weekly window.

Free limit resets (Claude Code's report carries them as `cedar_ember.grants`,
null on Nov 9 2026) show like OpenAI's reset credits once it does: the status
bar's `Usage Resets` / `Next Expiry` block with every account's together, and a
Resets column on the Accounts screen (`2 4d`: how many, and the time until the
nearest expires). Only resets of the weekly limit count (grants whose `clears`
lists `seven_day`, e.g. Nov 2026's "One full limit reset"); grants that clear
only the Fable allowance (`seven_day_overage_included`) are left out. Exocortex
only shows them; spending one is done on claude.ai.

### Limit resets from claude.ai

Until Claude Code's report carries them, the daemon can read them where
claude.ai's usage page does (`web-resets.ts`). Off by default:

```json
"providers": { "anthropic": { "webResets": { "enabled": true, "accounts": ["main", "max2"] } } }
```

`accounts` is optional (default every account). Each account needs its
claude.ai session in the secrets store as `CLAUDE_WEB_SESSION_<ACCOUNT>`.
`scripts/claude-web-session <account>` puts it there from the whale vimbrowser
context signed in to that account on claude.ai (default `claude-<account>`;
`--context NAME` for another, `--check` to only check). It checks first that
the session is that account's, never prints it, and replaces an older one; run
it again when the session expires (claude.ai sessions last about a month).

When an account's usage is refreshed, at most every 15 minutes per account
and only while its own report has no resets, the daemon makes one GET of
`claude.ai/api/organizations/<org>/usage?cedar_ember=1&skip_spend=1`: the
organization Claude Code is signed in to, the session's `sessionKey` cookie,
a 10-second limit. The request is curl under `secrets run`, so the session
goes into curl's environment and never into the daemon (Cloudflare challenges
Bun's own fetch). Nothing else on claude.ai is called.

A failed poll shows no resets for that account until one succeeds; it does not
keep the last figures. The next try waits the full 15 minutes. Each kind of
failure logs one warning per account until a poll works again. The ones the
owner fixes show in that account's Resets cell, muted: `no web session`,
`web session expired` (claude.ai refused it), or `web session is another
account's` (the session's account has no such organization). An HTML answer
(a Cloudflare challenge), a network error or another HTTP error shows nothing.

Idle usage comes from Claude Code's `/usage` data, fetched per account with a
bare Claude Code process for that account (at most once a minute per account,
only when a client connects or a turn ends). During turns, each
`rate_limit_event` updates the account it came from.

## Gaps

- **/proxy** (a Mac using whale's Claude logins): the Mac shows whale's pool
  as whale does, the combined bars and `/accounts` with whale's accounts,
  usage and where new work goes (`provider_proxy_accounts`,
  [/proxy](provider-proxy.md)). Accounts are added, removed and signed in on
  whale itself (`/account claude` on the Mac says so). A whale daemon older
  than pool routing serves everything from its `main` and shares only that
  account's usage. Processes started before the link reached a pool-routing
  whale (e.g. adopted after a restart) do not name their conversation, so
  their requests are routed as new work.
- **macOS.** Claude Code keys the macOS Keychain entry to `CLAUDE_CONFIG_DIR`,
  so a Mac daemon with its own accounts works the same way: sign each one in
  with the command above on the Mac.
- An API-key profile (the Max plan's monthly API credits) would be another
  kind of account in `accounts.ts` that injects a key from `secrets` instead
  of a config directory. It is not built; subscription accounts reject API
  keys (see [Anthropic](anthropic.md)).

## Terms

Claude Code's documentation supports signing in to several accounts, one
configuration directory each, with the unmodified Claude Code. Exocortex keeps
to that: only the owner's own paid accounts, official Claude Code only,
tokens touched only to sign the owner's own /proxy requests on the machine
that holds them (above), no synthetic "window warming" traffic, every account still
stops at its own limits, and every move is announced in the transcript.
Placing new work on another account automatically is Exocortex's own policy,
not something the documentation describes. Anthropic's usage policy
effective Nov 12 2026 forbids creating multiple accounts to circumvent
guardrails or restrictions, so keep the accounts personal, never share one or
lend its capacity to anyone else, and see `/account claude` for what each is
doing.
