import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { registerAppConversation, removeAppConversationRecord } from "./app-registry";
import * as convStore from "./conversations";
import "./providers/catalog";
import { clearOpenAIApiKey, saveOpenAIApiKey } from "./providers/openai/api-key";
import type { DaemonServer } from "./server";
import { PENDING_TITLE, recoverPendingTitles, sanitizeGeneratedTitle, startTitleGeneration, titleModelForProvider } from "./titlegen";

describe("titleModelForProvider", () => {
  test("uses GPT-6 Luna for OpenAI titles, not the unsupported mini model", () => {
    expect(titleModelForProvider("openai")).toBe("gpt-6-luna");
  });

  test("keeps other providers on their own title models", () => {
    expect(titleModelForProvider("deepseek")).toBe("deepseek-v4-flash");
    expect(titleModelForProvider("opencode")).toBe("ox-alpha");
    expect(titleModelForProvider("openrouter")).toBe("nousresearch/hermes-4-70b");
  });
});

describe("sanitizeGeneratedTitle", () => {
  test("keeps decimal points in model names", () => {
    expect(sanitizeGeneratedTitle("exo gpt 5.5 support")).toBe("exo gpt 5.5 support");
    expect(sanitizeGeneratedTitle("exo gpt-5.5 support")).toBe("exo gpt-5.5 support");
  });

  test("strips sentence punctuation periods and quotes", () => {
    expect(sanitizeGeneratedTitle('"context tool."')).toBe("context tool");
  });
});

describe("startTitleGeneration", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearOpenAIApiKey();
  });

  for (const [convId, what, part, title] of [
    ["titlegen-title", "a title", { type: "output_text", text: "Berlin airbnb" }, "berlin airbnb"],
    ["titlegen-refusal", "a refusal, which never becomes the title", { type: "refusal", refusal: "I'm sorry, I can't help with that." }, "old title"],
  ] as const) {
    test(`the model answers with ${what}`, async () => {
      saveOpenAIApiKey("sk-test-titlegen", ["gpt-6-luna"]);
      const item = { type: "message", id: "msg_1", content: [part] };
      const events = [{ type: "response.created", response: { id: "r" } }, { type: "response.completed", response: { id: "r", output: [item] } }];
      // An API-key request is plain HTTPS.
      globalThis.fetch = (async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""))) as unknown as typeof fetch;
      convStore.create(convId, "openai", "gpt-6.3-astra", "old title");
      convStore.get(convId)!.messages.push({ role: "user", content: "find me a place in berlin", metadata: null });
      const server = new Proxy({}, { get: () => () => false }) as DaemonServer;
      expect(startTitleGeneration(server, convId, { force: true })).toBe(true);
      const deadline = Date.now() + 3_000;
      while (convStore.get(convId)!.title === PENDING_TITLE && Date.now() < deadline) await Bun.sleep(5);
      expect(convStore.get(convId)!.title).toBe(title);
    });
  }
});

test("startup recovers only visible pending titles in sidebar order without building the whole list", async () => {
  const hidden = "titlegen-hidden";
  await registerAppConversation({
    convId: hidden, app: "title-test", lifetime: "ephemeral", createdAt: Date.now(), lastActivityAt: Date.now(),
    system: { text: "", base: "none" }, builtin: [], appTools: [],
  });
  const pinned = "titlegen-pinned", newer = "titlegen-newer", done = "titlegen-done";
  try {
    convStore.create(pinned, "openai", "gpt-5.4", "🔥 pending");
    convStore.pin(pinned, true);
    convStore.create(newer, "openai", "gpt-5.4", PENDING_TITLE);
    convStore.create(done, "openai", "gpt-5.4", "review pending");
    convStore.create(hidden, "openai", "gpt-5.4", PENDING_TITLE);
    // No messages, so the jobs stop at the title context check.
    const lookup = spyOn(convStore, "getCached");
    const list = spyOn(convStore, "listSummaries");
    try {
      recoverPendingTitles({} as DaemonServer);
      expect(lookup.mock.calls.map(([id]) => id)).toEqual([pinned, newer]);
      expect(list).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      list.mockRestore();
    }
  } finally {
    convStore.purge(hidden);
    removeAppConversationRecord(hidden);
    for (const id of [pinned, newer, done]) convStore.remove(id);
  }
});
