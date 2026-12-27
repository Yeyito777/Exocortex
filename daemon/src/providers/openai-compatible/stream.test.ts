import { expect, test } from "bun:test";
import { OpenAICompatibleStreamError, readOpenAICompatibleStream } from "./stream";

const callbacks = { onText() {}, onThinking() {} };

test("stalled reads cancel the body before retrying, even if the transport never finishes cleanup", async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    cancel() {
      cancelled++;
      return new Promise<void>(() => {});
    },
  }));
  await expect(readOpenAICompatibleStream(response, callbacks, 1, "Test")).rejects.toThrow("No data for 0.001s");
  expect(cancelled).toBe(1);
  expect(response.body?.locked).toBe(false);
});

test("a terminal event cancels the open response without hiding the provider's error", async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('data: {"error":{"message":"broken"}}\n\n')); },
    cancel() { cancelled++; throw new Error("cleanup failed"); },
  }));
  await expect(readOpenAICompatibleStream(response, callbacks, 1_000, "Test")).rejects.toBeInstanceOf(OpenAICompatibleStreamError);
  expect(cancelled).toBe(1);
  expect(response.body?.locked).toBe(false);
});

test("a complete response releases the reader without cancellation", async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
      controller.enqueue(Buffer.from("data: [DONE]\n\n"));
      controller.close();
    },
    cancel() { cancelled++; },
  }));
  expect((await readOpenAICompatibleStream(response, callbacks, 1_000, "Test")).text).toBe("ok");
  expect(cancelled).toBe(0);
  expect(response.body?.locked).toBe(false);
});
