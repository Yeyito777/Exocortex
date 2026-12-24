import { afterEach, describe, expect, mock, test } from "bun:test";
import { clearProviderAuth, loadProviderAuth, saveProviderAuth } from "../../store";
import {
  ensureAuthenticated,
  getCurrentAccountScope,
  getOpenAIAuthSessionRevision,
  getVerifiedSession,
  listAccounts,
  removeAccount,
  setOpenAIBrowserOAuthForTest,
  setOpenAIDeviceOAuthForTest,
  switchAccount,
  type StoredOpenAIAuthPool,
} from "./auth";
import { OPENAI_TOKEN_URL, OPENAI_USERINFO_URL } from "./constants";
import type { StoredOpenAIAuth } from "./session";

const originalFetch = globalThis.fetch;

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

afterEach(() => {
  globalThis.fetch = originalFetch;
  setOpenAIBrowserOAuthForTest(null);
  setOpenAIDeviceOAuthForTest(null);
  clearProviderAuth("openai");
});

function jwt(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

describe("OpenAI multi-account auth", () => {
  test("uses device-code OAuth when code login is explicitly requested", async () => {
    let browserCalls = 0;
    let deviceCalls = 0;
    globalThis.fetch = mock(() => Promise.resolve(new Response("", { status: 404 }))) as unknown as typeof fetch;
    setOpenAIBrowserOAuthForTest(async () => {
      browserCalls++;
      throw new Error("browser OAuth should not run");
    });
    setOpenAIDeviceOAuthForTest(async () => {
      deviceCalls++;
      return {
        access_token: jwt({ sub: "device-user", email: "device@example.com" }),
        refresh_token: "device-refresh",
        expires_in: 3600,
      };
    });

    await expect(ensureAuthenticated(undefined, { method: "code" })).resolves.toMatchObject({
      status: "logged_in",
      email: "device@example.com",
    });
    expect(deviceCalls).toBe(1);
    expect(browserCalls).toBe(0);
  });

  test("does not accept device as an alias for code login", async () => {
    let browserCalls = 0;
    setOpenAIBrowserOAuthForTest(async () => {
      browserCalls++;
      throw new Error("browser OAuth should not run");
    });

    await expect(ensureAuthenticated(undefined, { method: "device" as never })).rejects.toThrow(/unsupported.*device/i);
    expect(browserCalls).toBe(0);
  });

  test("replaces a rejected current session with browser OAuth for the same account", async () => {
    const stale = makeAuth("one@example.com", "acct_one", "stale-token");
    stale.tokens.expiresAt = Date.now() - 60_000;
    saveProviderAuth("openai", stale);
    globalThis.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      error: { code: "refresh_token_invalidated" },
    }), { status: 401 }))) as unknown as typeof fetch;
    setOpenAIBrowserOAuthForTest(async () => ({
      access_token: jwt({ sub: "google-oauth-subject", email: "one@example.com" }),
      refresh_token: "replacement-refresh",
      expires_in: 3600,
    }));
    const revisionBefore = getOpenAIAuthSessionRevision();

    await expect(ensureAuthenticated(undefined, { requireSameAccount: true })).resolves.toMatchObject({
      status: "logged_in",
      email: "one@example.com",
    });

    const stored = loadProviderAuth<StoredOpenAIAuthPool>("openai");
    expect(stored?.tokens.refreshToken).toBe("replacement-refresh");
    expect(stored?.accounts).toHaveLength(1);
    expect(stored?.accountId).toBe("acct_one");
    expect(stored?.profile?.accountUuid).toBe("acct_one");
    expect(getOpenAIAuthSessionRevision()).not.toBe(revisionBefore);
  });

  test("a forced sign-in replaces a still-valid session for the same account", async () => {
    saveProviderAuth("openai", makeAuth("one@example.com", "acct_one", "valid-token"));
    // Every request succeeds, so without forceReauth the stored session would verify.
    globalThis.fetch = mock(() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;
    let deviceCalls = 0;
    setOpenAIDeviceOAuthForTest(async () => {
      deviceCalls++;
      return {
        access_token: jwt({ sub: "hardware-key-subject", email: "one@example.com" }),
        refresh_token: "hardware-key-refresh",
        expires_in: 3600,
      };
    });
    const revisionBefore = getOpenAIAuthSessionRevision();

    await expect(ensureAuthenticated(undefined, { method: "code", forceReauth: true, requireSameAccount: true })).resolves.toMatchObject({
      status: "logged_in",
      email: "one@example.com",
    });

    expect(deviceCalls).toBe(1);
    const stored = loadProviderAuth<StoredOpenAIAuthPool>("openai");
    expect(stored?.accounts).toHaveLength(1);
    expect(stored?.tokens.refreshToken).toBe("hardware-key-refresh");
    expect(stored?.accountId).toBe("acct_one");
    expect(getOpenAIAuthSessionRevision()).not.toBe(revisionBefore);
  });

  test("a forced sign-in keeps the current session when OAuth returns another account", async () => {
    saveProviderAuth("openai", makeAuth("one@example.com", "acct_one", "valid-token"));
    setOpenAIDeviceOAuthForTest(async () => ({
      access_token: jwt({ sub: "acct_two", email: "two@example.com" }),
      refresh_token: "other-refresh",
      expires_in: 3600,
    }));

    await expect(ensureAuthenticated(undefined, { method: "code", forceReauth: true })).rejects.toThrow(/different OpenAI account/i);

    const stored = loadProviderAuth<StoredOpenAIAuthPool>("openai");
    expect(stored?.tokens.accessToken).toBe("valid-token");
  });

  test("does not replace an active account when browser OAuth returns another account", async () => {
    const stale = makeAuth("one@example.com", "acct_one", "stale-token");
    stale.tokens.expiresAt = Date.now() - 60_000;
    saveProviderAuth("openai", stale);
    globalThis.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      error: { code: "refresh_token_invalidated" },
    }), { status: 401 }))) as unknown as typeof fetch;
    setOpenAIBrowserOAuthForTest(async () => ({
      access_token: jwt({ sub: "acct_two", email: "two@example.com" }),
      refresh_token: "other-refresh",
      expires_in: 3600,
    }));

    await expect(ensureAuthenticated(undefined, { requireSameAccount: true })).rejects.toThrow(/different OpenAI account/i);

    const stored = loadProviderAuth<StoredOpenAIAuthPool>("openai");
    expect(stored?.tokens.accessToken).toBe("stale-token");
    expect(stored?.tokens.refreshToken).toBe("stale-token-refresh");
  });

  test("derives a non-secret persisted account scope", () => {
    const auth = makeAuth("one@example.com", "acct_one", "token-one");
    saveProviderAuth("openai", auth);

    const scope = getCurrentAccountScope();
    expect(scope).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(scope).not.toContain("acct_one");
    expect(scope).not.toContain("token-one");
    expect(getCurrentAccountScope()).toBe(scope);
  });

  test("uses the app-wide selected account consistently", async () => {
    globalThis.fetch = mock(() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;

    const accounts = [
      makeAuth("one@example.com", "acct_one", "token-one"),
      makeAuth("two@example.com", "acct_two", "token-two"),
    ];
    const pool: StoredOpenAIAuthPool = {
      ...accounts[0],
      multiAccountVersion: 1,
      accounts,
      currentIndex: 0,
    };
    saveProviderAuth("openai", pool);

    await expect(getVerifiedSession()).resolves.toEqual({ kind: "chatgpt", accessToken: "token-one", accountId: "acct_one", accountKey: "acct_one" });
    expect(loadProviderAuth<StoredOpenAIAuthPool>("openai")?.tokens.accessToken).toBe("token-one");
    expect(listAccounts().map((account) => ({ email: account.email, current: account.current }))).toEqual([
      { email: "one@example.com", current: true },
      { email: "two@example.com", current: false },
    ]);

    await expect(getVerifiedSession()).resolves.toEqual({ kind: "chatgpt", accessToken: "token-one", accountId: "acct_one", accountKey: "acct_one" });
    expect(loadProviderAuth<StoredOpenAIAuthPool>("openai")?.tokens.accessToken).toBe("token-one");
    expect(listAccounts().map((account) => ({ email: account.email, current: account.current }))).toEqual([
      { email: "one@example.com", current: true },
      { email: "two@example.com", current: false },
    ]);
  });

  test("switches the current account by email", () => {
    const accounts = [
      makeAuth("one@example.com", "acct_one", "token-one"),
      makeAuth("two@example.com", "acct_two", "token-two"),
    ];
    saveProviderAuth("openai", {
      ...accounts[0],
      multiAccountVersion: 1,
      accounts,
      currentIndex: 0,
    } satisfies StoredOpenAIAuthPool);

    expect(switchAccount("two@example.com")).toMatchObject({
      email: "two@example.com",
      current: true,
    });
    const stored = loadProviderAuth<StoredOpenAIAuthPool>("openai");
    expect(stored?.currentIndex).toBe(1);
    expect(stored?.tokens.accessToken).toBe("token-two");
    expect(listAccounts().map((account) => ({ email: account.email, current: account.current }))).toEqual([
      { email: "one@example.com", current: false },
      { email: "two@example.com", current: true },
    ]);
  });

  test("switches the current account by censored email label", () => {
    const accounts = [
      makeAuth("one@example.com", "acct_one", "token-one"),
      makeAuth("two@example.com", "acct_two", "token-two"),
    ];
    saveProviderAuth("openai", {
      ...accounts[0],
      multiAccountVersion: 1,
      accounts,
      currentIndex: 0,
    } satisfies StoredOpenAIAuthPool);

    expect(switchAccount("t**@example.com")).toMatchObject({
      email: "two@example.com",
      current: true,
    });
    expect(loadProviderAuth<StoredOpenAIAuthPool>("openai")?.currentIndex).toBe(1);
  });

  test("uses a switched account on the next request instead of rotating past it", async () => {
    globalThis.fetch = mock(() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch;

    const accounts = [
      makeAuth("one@example.com", "acct_one", "token-one"),
      makeAuth("two@example.com", "acct_two", "token-two"),
    ];
    saveProviderAuth("openai", {
      ...accounts[0],
      multiAccountVersion: 1,
      accounts,
      currentIndex: 0,
    } satisfies StoredOpenAIAuthPool);

    switchAccount("two@example.com");

    await expect(getVerifiedSession()).resolves.toEqual({ kind: "chatgpt", accessToken: "token-two", accountId: "acct_two", accountKey: "acct_two" });
    await expect(getVerifiedSession()).resolves.toEqual({ kind: "chatgpt", accessToken: "token-two", accountId: "acct_two", accountKey: "acct_two" });
    expect(loadProviderAuth<StoredOpenAIAuthPool>("openai")?.currentIndex).toBe(1);
  });

  /** Account "a" of [z, a, b] is selected with an expired token; its refresh is held until `answer`. */
  function heldRefresh() {
    const accounts = ["z", "a", "b"].map(name => makeAuth(`${name}@example.com`, `acct_${name}`, `token-${name}`));
    accounts[1].tokens.expiresAt = Date.now() - 1_000;
    saveProviderAuth("openai", { ...accounts[1], multiAccountVersion: 1, accounts, currentIndex: 1 } satisfies StoredOpenAIAuthPool);
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    let begin!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === OPENAI_USERINFO_URL) return Response.json({ sub: "acct_a", email: "a@example.com" });
      if (String(input) !== OPENAI_TOKEN_URL) return new Response("{}", { status: 200 });
      // OpenAI rotates: each refresh token works once.
      if (new URLSearchParams(String(init?.body)).get("refresh_token") !== "token-a-refresh") {
        return new Response(JSON.stringify({ error: { code: "refresh_token_reused" } }), { status: 401 });
      }
      begin();
      await held;
      return Response.json({ access_token: "token-a2", refresh_token: "token-a2-refresh", expires_in: 3_600 });
    }) as unknown as typeof fetch;
    return { answer, started };
  }
  const storedTokens = () => loadProviderAuth<StoredOpenAIAuthPool>("openai")!.accounts.map(account => account.tokens.refreshToken);

  for (const [caller, refresh] of [
    ["a request", () => getVerifiedSession()],
    ["/login openai", () => ensureAuthenticated()],
  ] as const) {
    test(`switching accounts while ${caller} refreshes the login keeps the new refresh token`, async () => {
      const { answer, started } = heldRefresh();
      const refreshing = refresh();
      await started;
      switchAccount("b@example.com");
      answer();
      await refreshing;
      // The switch stands, and the account left behind still works.
      expect(listAccounts().find(account => account.current)?.email).toBe("b@example.com");
      expect(storedTokens()).toEqual(["token-z-refresh", "token-a2-refresh", "token-b-refresh"]);
      switchAccount("a@example.com");
      expect((await getVerifiedSession()).accessToken).toBe("token-a2");
    });
  }

  test("removing another account during a refresh stores the new login on its own account", async () => {
    const { answer, started } = heldRefresh();
    const refreshing = getVerifiedSession();
    await started;
    removeAccount("z@example.com");
    answer();
    expect((await refreshing).accessToken).toBe("token-a2");
    expect(storedTokens()).toEqual(["token-a2-refresh", "token-b-refresh"]);
  });

  test("a checked login is written only when more than its date changed", async () => {
    const accountCheck = { accounts: { acct_one: { account: { account_id: "acct_one", plan_type: "pro" } } } };
    globalThis.fetch = mock(() => Promise.resolve(Response.json(accountCheck))) as unknown as typeof fetch;
    const fresh = { ...makeAuth("one@example.com", "acct_one", "token-one"), updatedAt: "2026-01-01T00:00:00.000Z" };
    const stored = () => loadProviderAuth<StoredOpenAIAuthPool>("openai")!.accounts[0]!;
    saveProviderAuth("openai", { ...fresh, multiAccountVersion: 1, accounts: [fresh], currentIndex: 0 } satisfies StoredOpenAIAuthPool);
    await ensureAuthenticated();
    await getVerifiedSession();
    expect(stored().updatedAt).toBe(fresh.updatedAt);
    const changed = { ...fresh, tokens: { ...fresh.tokens, subscriptionType: "free" } };
    saveProviderAuth("openai", { ...changed, multiAccountVersion: 1, accounts: [changed], currentIndex: 0 } satisfies StoredOpenAIAuthPool);
    await ensureAuthenticated();
    await getVerifiedSession();
    expect(stored().tokens.subscriptionType).toBe("pro");
    expect(stored().updatedAt).not.toBe(fresh.updatedAt);
  });

  test("removing another account during a login check does not overwrite a third one", async () => {
    const accounts = ["z", "a", "b"].map(name => makeAuth(`${name}@example.com`, `acct_${name}`, `token-${name}`));
    saveProviderAuth("openai", { ...accounts[1], multiAccountVersion: 1, accounts, currentIndex: 1 } satisfies StoredOpenAIAuthPool);
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    let begin!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    globalThis.fetch = (async () => { begin(); await held; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    const checking = getVerifiedSession();
    await started;
    removeAccount("z@example.com");
    answer();
    expect((await checking).accessToken).toBe("token-a");
    expect(listAccounts().map(account => [account.email, account.current])).toEqual([["a@example.com", true], ["b@example.com", false]]);
  });

  test("a refresh that ends after its account was removed does not bring it back", async () => {
    const { answer, started } = heldRefresh();
    const refreshing = getVerifiedSession();
    await started;
    removeAccount("a@example.com");
    answer();
    await refreshing;
    expect(storedTokens()).toEqual(["token-z-refresh", "token-b-refresh"]);
  });
});
