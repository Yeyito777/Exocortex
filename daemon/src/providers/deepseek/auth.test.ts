import { fetchDeepSeekModels } from "./models";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { loadProviderAuth } from "../../store";
import { clearAuth, ensureAuthenticated, getVerifiedApiKey, hasConfiguredCredentials } from "./auth";
import type { StoredDeepSeekAuth } from "./types";

const originalFetch = globalThis.fetch;
const originalEnvKey = process.env.DEEPSEEK_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearAuth();
  if (originalEnvKey == null) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = originalEnvKey;
});

describe("DeepSeek API-key auth", () => {
  test("instructs users to provide an API key when none is configured", async () => {
    clearAuth();
    delete process.env.DEEPSEEK_API_KEY;

    await expect(ensureAuthenticated()).rejects.toThrow("/login deepseek <api-key>");
  });

  test("verifies and stores an explicitly supplied API key", async () => {
    delete process.env.DEEPSEEK_API_KEY;
    globalThis.fetch = mock(() => Promise.resolve(new Response(JSON.stringify({
      object: "list",
      data: [{ id: "deepseek-v4-pro" }],
    }), { status: 200 }))) as unknown as typeof fetch;

    const result = await ensureAuthenticated(undefined, { apiKey: "sk-test-deepseek" });

    expect(result.status).toBe("logged_in");
    expect(hasConfiguredCredentials()).toBe(true);
    const stored = loadProviderAuth<StoredDeepSeekAuth>("deepseek");
    expect(stored?.source).toBe("api_key");
    expect(stored?.tokens.accessToken).toBe("sk-test-deepseek");
    expect(stored?.apiKeyLabel).toContain("sk-test");
  });
});

test("DeepSeek keeps a DNS outage distinct from a rejected key", async () => {
  clearAuth();
  process.env.DEEPSEEK_API_KEY = "sk-test-env";
  const offline = new Error("getaddrinfo EAI_AGAIN example.test");
  globalThis.fetch = mock(async () => { throw offline; }) as unknown as typeof fetch;
  await expect(getVerifiedApiKey()).rejects.toBe(offline);
  expect(loadProviderAuth("deepseek")).toBeNull();

  globalThis.fetch = mock(async () => Response.json({ data: [] })) as unknown as typeof fetch;
  expect(await getVerifiedApiKey()).toBe("sk-test-env");
  delete process.env.DEEPSEEK_API_KEY;
  globalThis.fetch = mock(async () => { throw offline; }) as unknown as typeof fetch;
  await expect(getVerifiedApiKey()).rejects.toBe(offline);
  await expect(ensureAuthenticated()).rejects.toBe(offline);

  globalThis.fetch = mock(async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
  await expect(getVerifiedApiKey()).rejects.toThrow("/login deepseek");
});

test("listing models uses the same response that verified the DeepSeek key", async () => {
  clearAuth();
  process.env.DEEPSEEK_API_KEY = "sk-test-env";
  const request = mock(async () => Response.json({ data: [{ id: "additional-model" }] }));
  globalThis.fetch = request as unknown as typeof fetch;
  expect((await fetchDeepSeekModels()).map(model => model.id)).toContain("additional-model");
  expect(request).toHaveBeenCalledTimes(1);
  expect(loadProviderAuth("deepseek")).toBeNull();
});

test.each(["logout", "login"])("a slow model refresh cannot undo a later %s", async action => {
  clearAuth();
  process.env.DEEPSEEK_API_KEY = "sk-test-env";
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = mock(() => response.promise) as unknown as typeof fetch;
  const models = fetchDeepSeekModels();
  if (action === "logout") clearAuth();
  else {
    globalThis.fetch = mock(async () => Response.json({ data: [] })) as unknown as typeof fetch;
    await ensureAuthenticated(undefined, { apiKey: "sk-current" });
  }
  response.resolve(Response.json({ data: [] }));
  await expect(models).rejects.toThrow(/changed/);
  expect(loadProviderAuth<StoredDeepSeekAuth>("deepseek")?.tokens.accessToken).toBe(
    action === "logout" ? undefined : "sk-current",
  );
});

test("an interrupted environment key check does not revive a logged-out account", async () => {
  clearAuth();
  process.env.DEEPSEEK_API_KEY = "sk-test-env";
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = mock(() => response.promise) as unknown as typeof fetch;
  const check = getVerifiedApiKey();
  clearAuth();
  response.resolve(Response.json({ data: [] }));
  await expect(check).rejects.toThrow(/changed/);
  expect(loadProviderAuth("deepseek")).toBeNull();
});
