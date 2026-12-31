import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { dataDir, runtimeDir } from "@exocortex/shared/paths";
import { clearProviderAuth, saveProviderAuth } from "../../store";
import {
  clearUsage,
  consumeUsageReset,
  consumeUsageResetForSessionForTest,
  getLastUsage,
  handleUsageHeaders,
  mergeRemoteUsageForTest,
  OPENAI_USAGE_ACCOUNT_KEY_HEADER,
  refreshRemoteUsage,
  refreshUsage,
  setOpenAIUsageFetchForTest,
  usageLimitResetAt,
} from "./usage";
import type { UsageData } from "../../messages";
import { getChatGPTAccountScope, switchAccount, type StoredOpenAIAuthPool } from "./auth";
import { saveOpenAIApiKey } from "./api-key";
import { createLocalUpstreamAuth } from "../../provider-proxy/upstream-auth";
import { setProviderProxyRoute } from "../../provider-proxy/route";
import type { StoredOpenAIAuth } from "./session";

function makeAuth(email: string, accountId: string, accessToken: string): StoredOpenAIAuth {
  return {
    tokens: {
      accessToken,
      refreshToken: `${accessToken}-refresh`,
      expiresAt: Date.now() + 60 * 60_000,
      scopes: [],
      subscriptionType: "pro",
      rateLimitTier: null,
    },
    profile: {
      accountUuid: accountId,
      email,
      displayName: null,
      organizationUuid: null,
      organizationName: null,
      organizationType: null,
      organizationRole: null,
      workspaceRole: null,
    },
    updatedAt: new Date().toISOString(),
    source: "oauth",
    authMode: null,
    accountId,
    idToken: null,
  };
}

function savePool(currentIndex: number, firstToken = "token-one"): void {
  const accounts = [
    makeAuth("one@example.com", "acct_one", firstToken),
    makeAuth("two@example.com", "acct_two", "token-two"),
  ];
  saveProviderAuth("openai", {
    ...accounts[currentIndex],
    multiAccountVersion: 1,
    accounts,
    currentIndex,
  } satisfies StoredOpenAIAuthPool);
}

function resetUsageStorage(): void {
  rmSync(runtimeDir(), { recursive: true, force: true });
  rmSync(dataDir(), { recursive: true, force: true });
  mkdirSync(runtimeDir(), { recursive: true });
  mkdirSync(dataDir(), { recursive: true });
}

afterEach(() => {
  setOpenAIUsageFetchForTest(null);
  clearUsage();
  clearProviderAuth("openai");
  clearProviderAuth("openai-api-key");
  resetUsageStorage();
});

describe("OpenAI usage header parsing", () => {
  test("merges reset-credit details with remotely fetched rate-limit windows", () => {
    const now = 1_700_000_000_000;
    const usage = mergeRemoteUsageForTest(
      null,
      {
        rate_limit: {
          primary_window: {
            used_percent: 12.5,
            limit_window_seconds: 5 * 60 * 60,
            reset_at: 1_700_018_000,
          },
          secondary_window: {
            used_percent: 40,
            limit_window_seconds: 7 * 24 * 60 * 60,
            reset_after_seconds: 3600,
          },
        },
        rate_limit_reset_credits: { available_count: 4 },
      },
      {
        available_count: 3,
        credits: [
          { status: "redeemed", expires_at: "2026-07-01T00:00:00Z" },
          { status: "available", expires_at: "2026-07-20T00:00:00Z" },
          { status: "available", expires_at: "2026-07-18T00:00:00Z" },
          { status: "available", expires_at: null },
        ],
      },
      now,
    );

    expect(usage).toEqual({
      fiveHour: { utilization: 12.5, resetsAt: 1_700_018_000_000 },
      sevenDay: { utilization: 40, resetsAt: now + 3_600_000 },
      resetCredits: {
        availableCount: 3,
        nextExpiresAt: Date.parse("2026-07-18T00:00:00Z"),
      },
    });
  });

  test("uses the usage summary count when reset-credit details are unavailable", () => {
    const previous: UsageData = {
      fiveHour: null,
      sevenDay: null,
      resetCredits: { availableCount: 2, nextExpiresAt: 1_800_000_000_000 },
    };

    expect(mergeRemoteUsageForTest(
      previous,
      { rate_limit_reset_credits: { available_count: 2 } },
      null,
      1_700_000_000_000,
    ).resetCredits).toEqual(previous.resetCredits);

    // A fresh count can be unchanged even when an old grant expired.
    expect(mergeRemoteUsageForTest(
      previous,
      { rate_limit_reset_credits: { available_count: 2 } },
      null,
      1_800_000_000_000,
    ).resetCredits).toEqual({ availableCount: 2, nextExpiresAt: null });

    expect(mergeRemoteUsageForTest(
      previous,
      { rate_limit_reset_credits: { available_count: 1 } },
      null,
      1_700_000_000_000,
    ).resetCredits).toEqual({ availableCount: 1, nextExpiresAt: null });
  });

  test("a delayed refresh keeps newer turn headers and dates relative resets from the usage response", async () => {
    const clock = Date.now;
    let now = 1_800_000_000_000;
    const details = Promise.withResolvers<Response>();
    const session = { accessToken: "", accountId: null, accountKey: null };
    setOpenAIUsageFetchForTest(async input => {
      if (!String(input).endsWith("/wham/usage")) return details.promise;
      return Response.json({ rate_limit: {
        primary_window: { used_percent: 82, reset_after_seconds: 500 },
        secondary_window: { used_percent: 47, reset_after_seconds: 600 },
      } });
    });
    try {
      Date.now = () => now;
      const receivedAt = now;
      const refresh = usageLimitResetAt(session);
      await new Promise<void>(resolve => setImmediate(resolve));
      now += 5_000;
      handleUsageHeaders(new Headers({
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-reset-at": String(receivedAt + 500_000),
      }), () => {});
      details.resolve(Response.json({ available_count: 2 }));
      await refresh;
      expect(getLastUsage()).toEqual({
        fiveHour: { utilization: 100, resetsAt: receivedAt + 500_000 },
        sevenDay: { utilization: 47, resetsAt: receivedAt + 600_000 },
        resetCredits: { availableCount: 2, nextExpiresAt: null },
      });
    } finally {
      Date.now = clock;
    }
  });

  test("a newer weekly-only header clears even an unseen five-hour limit from a delayed refresh", async () => {
    const details = Promise.withResolvers<Response>();
    setOpenAIUsageFetchForTest(async input => {
      if (!String(input).endsWith("/wham/usage")) return details.promise;
      return Response.json({ rate_limit: {
        primary_window: { used_percent: 100, reset_after_seconds: 500 },
        secondary_window: { used_percent: 48, reset_after_seconds: 600 },
      } });
    });

    const refresh = usageLimitResetAt({ accessToken: "", accountId: null, accountKey: null });
    await new Promise<void>(resolve => setImmediate(resolve));
    handleUsageHeaders(new Headers({
      "x-codex-primary-used-percent": "53",
      "x-codex-primary-window-minutes": "10080",
    }), () => {});
    details.resolve(Response.json({ available_count: 2 }));
    expect(await refresh).toBeNull();
    expect(getLastUsage()).toMatchObject({
      fiveHour: null, sevenDay: { utilization: 53 }, resetCredits: { availableCount: 2 },
    });
  });

  test("a secondary-only reading leaves a delayed five-hour window intact", async () => {
    const resetAt = Date.now() + 500_000;
    const details = Promise.withResolvers<Response>();
    setOpenAIUsageFetchForTest(async input => {
      if (!String(input).endsWith("/wham/usage")) return details.promise;
      return Response.json({ rate_limit: { primary_window: { used_percent: 100, reset_at: resetAt } } });
    });

    const refresh = usageLimitResetAt({ accessToken: "", accountId: null, accountKey: null });
    handleUsageHeaders(new Headers({
      "x-codex-secondary-used-percent": "53",
      "x-codex-secondary-window-minutes": "10080",
    }), () => {});
    details.resolve(Response.json({}));
    expect(await refresh).toBe(resetAt);
    expect(getLastUsage()).toMatchObject({ fiveHour: { utilization: 100 }, sevenDay: { utilization: 53 } });
  });

  test("simultaneous forced usage reads share one fresh follow-up after the pending read", async () => {
    const session = { accessToken: "", accountId: null, accountKey: null };
    const first = Promise.withResolvers<Response>();
    const resetsAt = Date.now() + 60_000;
    let lookups = 0;
    setOpenAIUsageFetchForTest(async input => {
      if (!String(input).endsWith("/wham/usage")) return Response.json({});
      if (++lookups === 1) return first.promise;
      return Response.json({ rate_limit: { primary_window: { used_percent: 100, reset_at: resetsAt } } });
    });
    const reads = Array.from({ length: 5 }, () => usageLimitResetAt(session));
    first.resolve(Response.json({}));
    const results = await Promise.all(reads);
    expect(lookups).toBe(2);
    expect(results.slice(1)).toEqual(Array(4).fill(resetsAt));
  });

  test("a forced refresh queued behind an old request cannot repopulate cleared usage", async () => {
    const details = Promise.withResolvers<Response>();
    const session = { accessToken: "", accountId: null, accountKey: null };
    let lookups = 0;
    setOpenAIUsageFetchForTest(async input => {
      if (String(input).endsWith("/wham/usage")) {
        lookups++;
        return Response.json({ rate_limit: { primary_window: { used_percent: 100 } } });
      }
      return lookups === 1 ? details.promise : Response.json({});
    });
    const first = usageLimitResetAt(session);
    const next = usageLimitResetAt(session);
    clearUsage();
    details.resolve(Response.json({}));
    await Promise.all([first, next]);
    expect(lookups).toBe(1);
    expect(getLastUsage()).toBeNull();
  });

  test("waiting for credit details cannot make a pre-expiry summary fresh again", async () => {
    const clock = Date.now;
    const expiry = 1_800_000_000_000;
    let now = expiry - 1000;
    const session = { accessToken: "", accountId: null, accountKey: null };
    const slowDetails = Promise.withResolvers<Response>();
    let calls = 0;
    setOpenAIUsageFetchForTest(async input => {
      if (String(input).endsWith("/wham/usage")) {
        return Response.json({ rate_limit_reset_credits: { available_count: 2 } });
      }
      calls++;
      if (calls === 2) return slowDetails.promise;
      if (calls > 2) throw new Error("details unavailable");
      return Response.json({ available_count: 2, credits: [expiry, expiry + 100_000].map(expires_at => ({ status: "available", expires_at })) });
    });
    try {
      Date.now = () => now;
      await usageLimitResetAt(session);
      const original = { availableCount: 2, nextExpiresAt: expiry };
      expect(getLastUsage()?.resetCredits).toEqual(original);

      const refresh = usageLimitResetAt(session);
      // Let the immediate summary finish while the details request is pending.
      await new Promise<void>(resolve => setImmediate(resolve));
      now = expiry + 1;
      slowDetails.reject(new Error("slow details failed"));
      await refresh;
      expect(getLastUsage()?.resetCredits).toEqual(original);

      await usageLimitResetAt(session);
      expect(getLastUsage()?.resetCredits).toEqual({ availableCount: 2, nextExpiresAt: null });
      expect(calls).toBe(3);
    } finally {
      Date.now = clock;
    }
  });

  test.each(["account", "route"])("a reset cannot follow a change of %s while checking sign-in", async change => {
    savePool(0, `checking-${change}`);
    const original = globalThis.fetch;
    const checking = Promise.withResolvers<void>();
    globalThis.fetch = (async () => {
      await checking.promise;
      return Response.json({});
    }) as unknown as typeof fetch;
    const redeemed: Array<string | null> = [];
    setOpenAIUsageFetchForTest(async (_, init) => {
      if (init?.method !== "POST") return Response.json({});
      redeemed.push(new Headers(init.headers).get("ChatGPT-Account-ID"));
      return Response.json({ code: "reset", windows_reset: 1 });
    });
    try {
      const pending = consumeUsageReset();
      await new Promise<void>(resolve => setImmediate(resolve));
      if (change === "account") switchAccount("two@example.com");
      else clearUsage();
      checking.resolve();
      const error = await pending.then(() => null, cause => String(cause));
      expect(redeemed).toEqual([]);
      expect(error).toMatch(/changed/i);
      expect(await consumeUsageReset()).toEqual({ outcome: "reset", windowsReset: 1 });
      expect(redeemed).toEqual([change === "account" ? "acct_two" : "acct_one"]);
    } finally {
      checking.resolve();
      globalThis.fetch = original;
    }
  });

  test("clearing usage during sign-in prevents a late poll on the old route", async () => {
    savePool(0);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    let requests = 0;
    setOpenAIUsageFetchForTest(async () => {
      requests++;
      return Response.json({ available_count: 3 });
    });
    try {
      const pending = refreshRemoteUsage();
      clearUsage();
      await pending;
      expect(requests).toBe(0);
      expect(getLastUsage()).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });

  test("proxy usage follows the ChatGPT plan while local usage follows an active API key", async () => {
    savePool(0);
    handleUsageHeaders(new Headers({ "x-codex-primary-used-percent": "57" }), () => {});
    saveOpenAIApiKey("sk-test-private-local-key", []);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    const plans: Array<string | null> = [];
    setOpenAIUsageFetchForTest(async (input, init) => {
      if (!String(input).endsWith("/wham/usage")) return Response.json({});
      plans.push(new Headers(init?.headers).get("ChatGPT-Account-ID"));
      return Response.json({ rate_limit: { primary_window: { used_percent: 61 } } });
    });
    try {
      const remote = createLocalUpstreamAuth();
      const cached = await remote.status("openai");
      expect(cached.usage?.apiKey).toBeUndefined();
      expect(cached.usage?.fiveHour?.utilization).toBe(57);
      const updated = await remote.status("openai", { refreshUsage: true });
      expect(updated.usage?.apiKey).toBeUndefined();
      expect(updated.usage?.fiveHour?.utilization).toBe(61);
      expect(plans).toEqual(["acct_one"]);
      expect(getLastUsage()?.apiKey).toBeDefined();
    } finally {
      globalThis.fetch = original;
    }
  });

  test.each(["account", "route"])("proxy status follows a change of %s during a delayed refresh", async change => {
    savePool(0);
    const original = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    const details = Promise.withResolvers<Response>();
    setOpenAIUsageFetchForTest(async input => {
      if (!String(input).endsWith("/wham/usage")) return details.promise;
      return Response.json({ rate_limit: { primary_window: { used_percent: 35 } } });
    });
    try {
      const pending = createLocalUpstreamAuth().status("openai", { refreshUsage: true });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (change === "account") {
        switchAccount("two@example.com");
        handleUsageHeaders(new Headers({ "x-codex-primary-used-percent": "91" }), () => {});
      } else {
        setProviderProxyRoute("openai", { provider: "openai", alias: "other", baseUrl: "http://127.0.0.1:1/openai", token: "test" });
        clearUsage();
      }
      details.resolve(Response.json({}));
      const status = await pending;
      if (change === "route") {
        expect(status).toMatchObject({ loggedIn: false, accountScope: null, authInfo: null, usage: null });
        return;
      }
      expect(status.authInfo?.email).toBe("two@example.com");
      expect(status.usage?.fiveHour?.utilization).toBe(91);
      expect(status.accountScope).toBe(getChatGPTAccountScope());
    } finally {
      setProviderProxyRoute("openai", null);
      globalThis.fetch = original;
    }
  });

  test("a reset receipt after a usage clear survives without restarting reads on the old route", async () => {
    const receipt = Promise.withResolvers<Response>();
    const methods: string[] = [];
    setOpenAIUsageFetchForTest(async (_, init) => {
      methods.push(init?.method ?? "GET");
      if (init?.method === "POST") return receipt.promise;
      return Response.json({ available_count: 1 });
    });

    const session = { accessToken: "", accountId: null, accountKey: null };
    const reset = consumeUsageResetForSessionForTest(session, "test-redeem");
    clearUsage();
    receipt.resolve(Response.json({ code: "reset", windows_reset: 2 }));
    const result = await reset;
    expect(methods).toEqual(["POST"]);
    expect(result).toEqual({ outcome: "reset", windowsReset: 2 });
    expect(getLastUsage()).toBeNull();
  });

  test("a failed post-reset refresh cannot apply fallback credits after a usage clear", async () => {
    const failed = Promise.withResolvers<Response>();
    setOpenAIUsageFetchForTest(async (_, init) => {
      if (init?.method === "POST") return Response.json({ code: "no_credit", windows_reset: 0 });
      return failed.promise;
    });

    const session = { accessToken: "", accountId: null, accountKey: null };
    const reset = consumeUsageResetForSessionForTest(session, "test-redeem");
    await new Promise<void>(resolve => setImmediate(resolve));
    clearUsage();
    failed.reject(new Error("disconnected"));
    const result = await reset;
    expect(getLastUsage()).toBeNull();
    expect(result).toEqual({ outcome: "no_credit", windowsReset: 0 });
  });

  test("uses the Codex WHAM reset endpoints and redeem request contract", async () => {
    resetUsageStorage();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    setOpenAIUsageFetchForTest(async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith("/rate-limit-reset-credits/consume")) {
        return new Response(JSON.stringify({ code: "reset", windows_reset: 2 }), { status: 200 });
      }
      if (url.endsWith("/rate-limit-reset-credits")) {
        return new Response(JSON.stringify({
          available_count: 1,
          credits: [{ status: "available", expires_at: "2026-07-20T00:00:00Z" }],
        }), { status: 200 });
      }
      if (url.endsWith("/wham/usage")) {
        return new Response(JSON.stringify({
          rate_limit_reset_credits: { available_count: 1 },
        }), { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const result = await consumeUsageResetForSessionForTest({
      accessToken: "test-token",
      accountId: "account-123",
      accountKey: "account-123",
    }, "redeem-123");

    expect(result).toEqual({ outcome: "reset", windowsReset: 2, remainingResets: 1 });
    const consume = requests.find((request) => request.url.endsWith("/rate-limit-reset-credits/consume"));
    expect(consume?.url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume");
    expect(consume?.init?.method).toBe("POST");
    expect(JSON.parse(String(consume?.init?.body))).toEqual({ redeem_request_id: "redeem-123" });
    const headers = new Headers(consume?.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(headers.get("chatgpt-account-id")).toBe("account-123");
    expect(requests.map((request) => request.url)).toContain("https://chatgpt.com/backend-api/wham/usage");
    expect(requests.map((request) => request.url)).toContain("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits");
  });

  test("uses standard codex used-percent headers for the statusline windows", () => {
    resetUsageStorage();

    const headers = new Headers({
      "x-codex-primary-used-percent": "12.5",
      "x-codex-secondary-used-percent": "40",
      "x-codex-primary-window-minutes": "300",
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-primary-reset-at": "1704069000",
      "x-codex-secondary-reset-at": "1704074400",
    });

    let usage: UsageData | null = null;
    handleUsageHeaders(headers, (next) => {
      usage = next;
    });

    expect(usage).not.toBeNull();
    if (usage === null) throw new Error("expected usage update");
    const actual: UsageData = usage;

    expect(actual).toEqual({
      fiveHour: {
        utilization: 12.5,
        resetsAt: 1704069000 * 1000,
      },
      sevenDay: {
        utilization: 40,
        resetsAt: 1704074400 * 1000,
      },
    });
  });

  test("maps a lone seven-day primary window and clears the cached five-hour limit", () => {
    resetUsageStorage();

    handleUsageHeaders(new Headers({
      "x-codex-primary-used-percent": "12",
      "x-codex-secondary-used-percent": "34",
    }), () => {});

    let usage: UsageData | null = null;
    handleUsageHeaders(new Headers({
      "x-codex-primary-used-percent": "53",
      "x-codex-primary-window-minutes": "10080",
      "x-codex-primary-reset-at": "1784499577",
    }), (next) => {
      usage = next;
    });

    expect(usage).not.toBeNull();
    if (usage === null) throw new Error("expected usage update");
    const actual: UsageData = usage;
    expect(actual).toEqual({
      fiveHour: null,
      sevenDay: {
        utilization: 53,
        resetsAt: 1784499577 * 1000,
      },
    });
  });

  test("reads the active non-default codex limit family and normalizes underscores to dashed header prefixes", () => {
    resetUsageStorage();

    const headers = new Headers({
      "x-codex-active-limit": "codex_other",
      "x-codex-other-primary-used-percent": "77",
      "x-codex-other-secondary-used-percent": "88",
      "x-codex-other-primary-reset-at": "1705000000",
      "x-codex-other-secondary-reset-at": "1706000000",
    });

    let usage: UsageData | null = null;
    handleUsageHeaders(headers, (next) => {
      usage = next;
    });

    expect(usage).not.toBeNull();
    if (usage === null) throw new Error("expected usage update");
    const actual: UsageData = usage;

    expect(actual).toEqual({
      fiveHour: {
        utilization: 77,
        resetsAt: 1705000000 * 1000,
      },
      sevenDay: {
        utilization: 88,
        resetsAt: 1706000000 * 1000,
      },
    });
  });

  test("refreshUsage immediately emits cached usage for the current account and null when unknown", () => {
    resetUsageStorage();
    savePool(0);

    handleUsageHeaders(new Headers({
      "x-codex-primary-used-percent": "12",
      "x-codex-secondary-used-percent": "34",
    }), () => {});

    let refreshed: UsageData | null | undefined;
    refreshUsage((usage) => {
      refreshed = usage;
    });
    expect(refreshed).toEqual({
      fiveHour: { utilization: 12, resetsAt: null },
      sevenDay: { utilization: 34, resetsAt: null },
    });

    savePool(1);
    refreshed = undefined;
    refreshUsage((usage) => {
      refreshed = usage;
    });
    expect(refreshed).toBeNull();
  });

  test("keeps provider-observed usage across a reset boundary until the provider sends a new value", () => {
    resetUsageStorage();
    savePool(0);

    const realDateNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    const resetAt = 1_700_000_001_000;
    let now = resetAt - 1_000;
    let scheduledCallback: (() => void) | null = null;
    const updates: UsageData[] = [];
    const initialUsage: UsageData = {
      fiveHour: { utilization: 97, resetsAt: resetAt },
      sevenDay: { utilization: 27, resetsAt: resetAt + 7 * 24 * 60 * 60_000 },
    };

    try {
      Date.now = () => now;
      globalThis.setTimeout = ((callback: TimerHandler, _delay?: number, ...args: unknown[]) => {
        if (typeof callback === "function") scheduledCallback = () => callback(...args);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout;

      handleUsageHeaders(new Headers({
        "x-codex-primary-used-percent": "97",
        "x-codex-secondary-used-percent": "27",
        "x-codex-primary-reset-at": String(resetAt),
        "x-codex-secondary-reset-at": String(resetAt + 7 * 24 * 60 * 60_000),
      }), (usage) => {
        updates.push(usage);
      });

      now = resetAt + 5_000;
      (scheduledCallback as (() => void) | null)?.();

      let refreshed: UsageData | null | undefined;
      refreshUsage((usage) => {
        refreshed = usage;
      });
      expect(refreshed).toEqual(initialUsage);
      expect(updates).toEqual([initialUsage]);

      handleUsageHeaders(new Headers({
        "x-codex-primary-used-percent": "1",
        "x-codex-primary-reset-at": String(resetAt + 5 * 60 * 60_000),
      }), (usage) => {
        updates.push(usage);
      });

      expect(updates[1]?.fiveHour).toEqual({
        utilization: 1,
        resetsAt: resetAt + 5 * 60 * 60_000,
      });
    } finally {
      Date.now = realDateNow;
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test("usage headers for a non-current scoped account are cached without changing the displayed usage", () => {
    resetUsageStorage();
    savePool(1);

    const headers = new Headers({
      "x-codex-primary-used-percent": "12",
      "x-codex-secondary-used-percent": "34",
      [OPENAI_USAGE_ACCOUNT_KEY_HEADER]: "acct_one",
    });

    let displayed: UsageData | null | undefined;
    handleUsageHeaders(headers, (usage) => {
      displayed = usage;
    });
    expect(displayed).toBeUndefined();

    refreshUsage((usage) => {
      displayed = usage;
    });
    expect(displayed).toBeNull();

    savePool(0);
    refreshUsage((usage) => {
      displayed = usage;
    });
    expect(displayed).toEqual({
      fiveHour: { utilization: 12, resetsAt: null },
      sevenDay: { utilization: 34, resetsAt: null },
    });
  });
});
