import { describe, expect, spyOn, test } from "bun:test";
import type { ApiMessage, StoredMessage } from "./messages";
import { createModelVisibleSystemNotice } from "./messages";
import {
  annotateApiMessagesContextTokens,
  contextMessageCharBreakdown,
  contextMessageChars,
  contextMessageSignature,
  copyContextTokenAttributionsToStoredHistory,
  emptyContextTokenBreakdown,
  sumContextTokenBreakdown,
  validContextTokenAttribution,
} from "./context-token-attribution";

describe("context token attribution", () => {
  test("replay totals include every attribution category exactly once", () => {
    const empty = emptyContextTokenBreakdown();
    for (const key of Object.keys(empty)) {
      expect(sumContextTokenBreakdown({ ...empty, [key]: 1 })).toBe(1);
    }
  });

  test("replay budget matches attribution for plain messages, notices and tool outputs", () => {
    const messages: StoredMessage[] = [
      { role: "user", content: "🎨", metadata: null },
      { role: "assistant", content: "reply", metadata: null },
      { role: "system", content: "private", metadata: null },
      createModelVisibleSystemNotice("notice", "gpt-5.5", "test", 123),
      { role: "user", content: [{ type: "text", text: "🕰" }], metadata: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "id", content: "output" }], metadata: null },
      { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], metadata: null },
    ];
    for (const message of messages) {
      for (const providerData of [undefined, { openai: { compactionItems: [{ encryptedContent: "opaque" }] } }]) {
        const candidate = { ...message, providerData };
        expect(contextMessageChars(candidate, "openai")).toBe(sumContextTokenBreakdown(contextMessageCharBreakdown(candidate, "openai")));
      }
    }
  });

  test("calibrates provider-reported input tokens onto replay messages and copies to stored history", () => {
    const apiMessages: ApiMessage[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "bash", input: { command: "true" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "large output ".repeat(100) }] },
    ];
    const stored: StoredMessage[] = apiMessages.map((msg) => ({
      role: msg.role,
      content: msg.content,
      metadata: null,
      providerData: msg.providerData,
    }));

    annotateApiMessagesContextTokens(apiMessages, 2_000, "openai", "gpt-5.5", 123);
    const copied = copyContextTokenAttributionsToStoredHistory(stored, apiMessages);

    expect(copied).toBe(3);
    expect(stored[2].contextTokens?.totalTokens).toBeGreaterThan(stored[0].contextTokens?.totalTokens ?? 0);
    expect(stored[2].contextTokens?.breakdown.toolResultText).toBeGreaterThan(0);
    expect(validContextTokenAttribution(stored[2], "openai", "gpt-5.5")).not.toBeNull();
  });

  test("invalidates attribution when message replay content changes", () => {
    const msg: StoredMessage = { role: "user", content: "hello", metadata: null };
    const before = contextMessageSignature(msg);
    msg.contextTokens = {
      version: 1,
      provider: "openai",
      model: "gpt-5.5",
      signature: before,
      totalTokens: 10,
      breakdown: {
        userText: 10,
        userImage: 0,
        assistantText: 0,
        toolUse: 0,
        toolResultText: 0,
        toolResultImage: 0,
        thinking: 0,
        providerReasoning: 0,
        systemHint: 0,
      },
      source: "provider_calibrated",
      updatedAt: 0,
    };

    expect(validContextTokenAttribution(msg, "openai", "gpt-5.5")).not.toBeNull();
    msg.content = "hello changed";
    expect(validContextTokenAttribution(msg, "openai", "gpt-5.5")).toBeNull();
  });

  test("OpenAI image replay attribution uses image-token scale, not raw base64 size", () => {
    const png = Buffer.alloc(100_000);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    png.writeUInt32BE(1024, 16);
    png.writeUInt32BE(1024, 20);
    const base64 = png.toString("base64");
    const msg: StoredMessage = {
      role: "user",
      metadata: null,
      content: [{
        type: "tool_result",
        tool_use_id: "call_1",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: base64 } }],
      }],
    };

    const deepseek = contextMessageCharBreakdown(msg, "deepseek");
    expect(deepseek.toolResultImage).toBe(base64.length);
    const decode = spyOn(Buffer, "from");
    try {
      const openai = contextMessageCharBreakdown(msg, "openai");
      expect(openai.toolResultImage).toBe((85 + 170 * 4) * 4);
      expect(openai.toolResultImage).toBeLessThan(base64.length / 10);
      expect(decode.mock.calls.some(([input]) => input === base64)).toBe(false);
    } finally { decode.mockRestore(); }
  });

  test("a JPEG may have a long application segment before its frame header", () => {
    const bytes = Buffer.alloc(20_000);
    bytes.set([0xff, 0xd8, 0xff, 0xe1]);
    bytes.writeUInt16BE(16_000, 4);
    bytes.set([0xff, 0xc2, 0, 17, 8, 3, 0, 4, 0], 16_004);
    const image = (data: string): StoredMessage => ({
      role: "user", metadata: null,
      content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }],
    });
    const message = image(bytes.toString("base64"));
    expect(contextMessageCharBreakdown(message, "anthropic").userImage).toBe(Math.ceil(1024 * 768 / 750) * 4);
    expect(contextMessageCharBreakdown(message, "openai").userImage).toBe((85 + 4 * 170) * 4);
    const truncated = image(bytes.subarray(0, 16_012).toString("base64"));
    expect(contextMessageCharBreakdown(truncated, "openai").userImage).toBe(1105 * 4);
  });

  test("Anthropic image replay attribution uses Claude's pixel-based image tokens, not raw base64 size", () => {
    const png = (width: number, height: number) => {
      const bytes = Buffer.alloc(1_000_000);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      bytes.write("IHDR", 12, "ascii");
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      return bytes.toString("base64");
    };
    const userImage = (data: string): StoredMessage => ({
      role: "user",
      metadata: null,
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
    });

    const small = png(1024, 768);
    expect(contextMessageCharBreakdown(userImage(small), "anthropic").userImage).toBe(Math.ceil(1024 * 768 / 750) * 4);
    // A 1 MB screenshot was estimated at ~333k tokens; Claude bills a few thousand at most.
    expect(contextMessageCharBreakdown(userImage(small), "anthropic").userImage).toBeLessThan(small.length / 100);
    // Larger images are downscaled to the input size first.
    expect(contextMessageCharBreakdown(userImage(png(5152, 2576)), "anthropic").userImage).toBe(Math.ceil(2576 * 1288 / 750) * 4);
    // Unknown dimensions fall back to the largest image cost, not the payload size.
    expect(contextMessageCharBreakdown(userImage(Buffer.alloc(500_000).toString("base64")), "anthropic").userImage).toBe(5_000 * 4);
  });
});
