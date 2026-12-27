/**
 * The remote side of /proxy for Claude: which of this daemon's Claude
 * accounts serves each proxied request (docs/provider-proxy.md).
 *
 * Proxied requests are routed exactly as this daemon's own turns
 * (routeClaudeTurn in account-pool.ts, rules in routing.ts): a conversation
 * stays on its account while its prompt cache is warm, new work goes to the
 * account whose capacity expires soonest above the floors, and limited or
 * blocked accounts are skipped. The proxied conversation is identified by the
 * client's PROVIDER_PROXY_CONVERSATION_HEADER (`<client host>/<conversation
 * id>`), kept here as `proxy:<that>`. Each response's rate-limit headers
 * update the account that served it. A request for a Fable model is routed
 * by the accounts' Fable allowance too; with none left anywhere it goes out
 * as any other and the client, told by the refusal, runs another model.
 *
 * While every account is at a usage limit, Messages API requests run on an
 * API-credit key instead (providers/anthropic/api-credits.ts), as this
 * daemon's own turns do: the lease names the key, upstream-auth.ts signs the
 * request with it, and what it spends is counted from the response stream.
 */

import { CLAUDE_RATE_LIMIT_HEADER, CLAUDE_ACCOUNT_HEADER, CLAUDE_FABLE_TURN_HEADER, applyUsageHeaders, rateLimitInfoFromHeaders } from "../providers/anthropic/usage";
import { isFableModel } from "../providers/anthropic/models";
import { isSubscriptionBlockedText } from "../providers/anthropic/stream";
import { beginAccountTurn, beginApiCreditTurn, getConversationAccount, multipleClaudeAccounts, noteAccountAuthFailure, noteAccountSubscriptionBlock, refreshConversationRoute, routeClaudeTurn, touchConversationAccount, touchConversationCredit } from "../providers/anthropic/account-pool";
import type { RouteDecision } from "../providers/anthropic/routing";
import { MAIN_ACCOUNT_ID } from "../providers/anthropic/accounts";
import {
  ApiCreditUsageMeter,
  isApiCreditRefusalText,
  markApiCreditRejected,
  markApiCreditSpent,
  markApiCreditThrottled,
  type ApiCreditKey,
} from "../providers/anthropic/api-credits";
import { createAbortError, raceAbort } from "../abort";
import { log } from "../log";

/** Assignment keys of proxied conversations start with this. */
export const PROXIED_CONVERSATION_PREFIX = "proxy:";

/** A client's conversation identity, if it is a sane one. */
export function proxiedConversationKey(value: string | undefined): string | null {
  if (!value || !/^[A-Za-z0-9._@:-]{1,128}\/[A-Za-z0-9._-]{1,128}$/.test(value)) return null;
  return PROXIED_CONVERSATION_PREFIX + value;
}

/** One proxied request's account, held while its response streams. */
export interface ProxiedClaudeLease {
  account: string;
  /** Set when the request is billed to an API-credit key instead of the account's subscription. */
  apiCredit: ApiCreditKey | null;
  /** Set when the request moved its conversation off the account it last used. */
  moved: { from: string; detail: string } | null;
  /**
   * The upstream answered: record its rate-limit headers on this account.
   * Returns true when it refused the request at a usage limit or because the
   * account's subscription is refused (a 403 saying so), or (API credits) for
   * lack of credits or a rate limit; `errorText` is an error response's body,
   * read for API-credit leases and for a subscription lease's 403.
   */
  observe(status: number, headers: Headers, errorText?: string): boolean;
  /** API-credit leases: counts what the response stream spends. */
  meter: ApiCreditUsageMeter | null;
  /** Its login was rejected even after a refresh. */
  authFailed(reason: string): void;
  release(): void;
}

export interface ProxiedClaudeRouter {
  /**
   * Pick the account for a request of `conversation` (null: not tied to one,
   * e.g. a title). `apiCredits`: the request may run on API credits (Messages
   * API requests; Claude Code's account endpoints need the subscription login).
   * `model`: the model a Messages API request asks for.
   */
  lease(conversation: string | null, signal?: AbortSignal, options?: { apiCredits?: boolean; model?: string | null }): Promise<ProxiedClaudeLease>;
}

// The headers' reading lives with the rest of the usage formats.
export { rateLimitInfoFromHeaders };

export interface ProxiedClaudeRouterDeps {
  route?: (key: string | undefined, signal?: AbortSignal, model?: string) => Promise<RouteDecision & { apiCredit?: ApiCreditKey | null; apiCreditDetail?: string; apiCreditMovedFrom?: ApiCreditKey | null }>;
}

export function createProxiedClaudeRouter(deps: ProxiedClaudeRouterDeps = {}): ProxiedClaudeRouter {
  const route = deps.route ?? ((key, signal, model) => routeClaudeTurn(key, null, signal, null, key, model));
  return {
    async lease(conversation, signal, options = {}) {
      const key = conversation ?? undefined;
      const previous = key ? getConversationAccount(key)?.account ?? null : null;
      const fable = isFableModel(options.model);
      // A sign-in probe can outlive this stream. Its result must not move a
      // conversation that has already started its next request.
      if (signal?.aborted) throw createAbortError();
      const decision = await raceAbort(route(key, signal, options.model ?? undefined), signal);
      if (signal?.aborted) throw createAbortError();
      const account = decision.account;
      const apiCredit = options.apiCredits ? decision.apiCredit ?? null : null;
      if (apiCredit) {
        const moved = decision.apiCreditMovedFrom ? ` moves from API-credit key "${decision.apiCreditMovedFrom.label}" and` : "";
        log("info", `provider-proxy: ${key ?? "a proxied helper request"}${moved} runs on API credits "${apiCredit.label}" (every Claude subscription account is at a usage limit; key: ${decision.apiCreditDetail ?? "?"})`);
        if (key) touchConversationCredit(key, apiCredit.id);
        const endCreditTurn = beginApiCreditTurn(apiCredit);
        const meter = new ApiCreditUsageMeter(apiCredit);
        let rejections = 0;
        return {
          account,
          apiCredit,
          moved: null,
          meter,
          observe(status, _headers, errorText = "") {
            if (status === 401) {
              // Retried once with the key read again; a second rejection sets it aside.
              if (++rejections >= 2) markApiCreditRejected(apiCredit, `HTTP 401 ${errorText}`.trim());
              return false;
            }
            if (status === 429) {
              markApiCreditThrottled(apiCredit);
              return true;
            }
            if (status >= 400 && isApiCreditRefusalText(errorText)) {
              markApiCreditSpent(apiCredit, `HTTP ${status}: ${errorText}`.replace(/\s+/g, " ").slice(0, 200));
              return true;
            }
            return false;
          },
          authFailed(reason) {
            markApiCreditRejected(apiCredit, reason);
          },
          release() {
            meter.flushAll();
            if (key) refreshConversationRoute(key, { apiCredit: apiCredit.id });
            endCreditTurn();
          },
        };
      }
      if (decision.movedFrom) {
        log("info", `provider-proxy: proxied conversation ${key} moves from Claude account ${decision.movedFrom} to ${account} (${decision.reason}: ${decision.detail})`);
      } else if (multipleClaudeAccounts() && previous !== account) {
        log("info", `provider-proxy: Claude account ${account} for ${key ?? "a proxied helper request"} (${decision.reason}: ${decision.detail})`);
      }
      if (key) {
        touchConversationAccount(key, account);
        // Claude Code's account endpoints keep the subscription login on a credit turn: not a move off credits.
        if (!decision.apiCredit) touchConversationCredit(key, null);
      }
      const endTurn = beginAccountTurn(account, key);
      return {
        account,
        apiCredit: null,
        meter: null,
        moved: decision.movedFrom ? { from: decision.movedFrom, detail: decision.detail } : null,
        observe(status, headers, errorText = "") {
          // Its organization refuses the subscription (paused, or switched off): out of routing for a while.
          if (status === 403 && isSubscriptionBlockedText(errorText)) {
            noteAccountSubscriptionBlock(account, `HTTP 403: ${errorText}`.replace(/\s+/g, " ").slice(0, 300), key);
            return true;
          }
          const info = rateLimitInfoFromHeaders(headers);
          if (info) {
            applyUsageHeaders(new Headers({
              [CLAUDE_RATE_LIMIT_HEADER]: JSON.stringify(info),
              ...(account !== MAIN_ACCOUNT_ID ? { [CLAUDE_ACCOUNT_HEADER]: account } : {}),
              ...(fable ? { [CLAUDE_FABLE_TURN_HEADER]: "1" } : {}),
            }));
          }
          return status === 429 && info?.status === "rejected";
        },
        authFailed(reason) {
          noteAccountAuthFailure(account, reason);
        },
        release() {
          if (key) refreshConversationRoute(key, { account });
          endTurn();
        },
      };
    },
  };
}
