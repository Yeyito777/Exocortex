import { expect, test } from "bun:test";
import { OpenAICompatibleStreamError, readOpenAICompatibleStream } from "./stream";

const callbacks = { onText() {}, onThinking() {} };

test("event separators survive chunk boundaries in CRLF streams", async () => {
  const event = (text: string) => `data: {"choices":[{"delta":{"content":"${text}"}}]}\r\n\r\n`;
  const wire = Buffer.from(event("one") + event("🌈") + "data: [DONE]\r\n\r\n");
  for (let at = 1; at < wire.length; at++) {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(wire.subarray(0, at));
        controller.enqueue(wire.subarray(at));
        controller.close();
      },
    }));
    const deltas: string[] = [];
    const result = await readOpenAICompatibleStream(response, { ...callbacks, onText: text => deltas.push(text) }, 1_000, "Test");
    expect(result.text).toBe("one🌈");
    expect(deltas).toEqual(["one", "🌈"]);
  }
});

test("a split separator cannot merge a provider error with the next delta", async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('data: {"error":{"message":"broken"}}\r\n\r'));
      controller.enqueue(Buffer.from('\ndata: {"choices":[{"delta":{"content":"after error"}}]}\r\n\r\n'));
      controller.close();
    },
  }));
  await expect(readOpenAICompatibleStream(response, callbacks, 1_000, "Test")).rejects.toThrow("Test stream error: broken");
});

test("a large multiline event and an unterminated final event can span many small reads", async () => {
  const text = "part ".repeat(12_000);
  const wire = Buffer.from(`: keep-alive\r\rdata: {"choices":\r\ndata: [{"delta":{"content":"${text}"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"end"}}]}`);
  let at = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (at >= wire.length) return controller.close();
      controller.enqueue(wire.subarray(at, at + 87));
      at += 87;
    },
  }));
  expect((await readOpenAICompatibleStream(response, callbacks, 1_000, "Test")).text).toBe(text + "end");
});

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

test.each(["", 'data: {"error":{"message":"late error"}}\n\n'])(
  "[DONE] completes the answer even on an open connection (trailing data %j)", async trailing => {
    let cancelled = 0;
    const response = new Response(new ReadableStream({
      start(controller) {
        const answer = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"completion_tokens":4}}\n\ndata: [DONE]\r\n';
        if (trailing) controller.enqueue(Buffer.from(answer + "\r\n" + trailing));
        else {
          controller.enqueue(Buffer.from(answer));
          controller.enqueue(Buffer.from("\r\n"));
        }
      },
      cancel() { cancelled++; return new Promise<void>(() => {}); },
    }));
    const result = await readOpenAICompatibleStream(response, callbacks, 20, "Test");
    expect(result).toMatchObject({ text: "ok", outputTokens: 4 });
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
