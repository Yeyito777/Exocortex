import { expect, test } from "bun:test";
import { trackToolCalls, type ToolCallBlock, type ToolResultBlock } from "./messages";

test("a result consumes one call, even across fragments, parallel tools and reused ids", () => {
  const call = (toolCallId: string): ToolCallBlock => ({ type: "tool_call", toolCallId, toolName: "bash", input: {}, summary: "" });
  const result = (toolCallId: string, isError: boolean): ToolResultBlock => ({ type: "tool_result", toolCallId, toolName: "bash", output: "", isError });
  const a = call("a"), b = call("b"), retry = call("a");
  const calls = trackToolCalls([a, b, result("b", false)]);
  expect(calls.open.get("a")).toBe(a);
  expect(calls.open.has("b")).toBe(false);
  trackToolCalls([result("a", true), retry, result("a", false)], calls);
  expect(calls.open.size).toBe(0);
  expect(calls.failed.has(a)).toBe(true);
  expect(calls.failed.has(retry)).toBe(false);
  expect(calls.failed.has(b)).toBe(false);
});
