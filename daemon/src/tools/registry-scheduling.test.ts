import { describe, expect, test } from "bun:test";
import { readOpenAIEventsForTest } from "../providers/openai/stream";
import type { ApiToolCall } from "../api";
import {
  buildExecutor,
  getToolDefaultTimeoutMs,
  getToolParallelSafety,
  getToolResourceClass,
  planToolExecutionBatches,
  registryInternalsForTest,
  toolCallsRequireWatchdogPause,
} from "./registry";
import { toolTimeoutReason } from "../abort";

function call(name: string, id = name): ApiToolCall {
  return { id, name, input: {} };
}

describe("tool execution scheduling", () => {
  test("serializes subagent creation and aborts", () => {
    const calls = [
      { id: "1", name: "exo", input: { subagent: "task" } },
      { id: "2", name: "exo", input: { abort: "child" } },
    ];
    expect(planToolExecutionBatches(calls).map(batch => ({ mode: batch.mode, ids: batch.calls.map(call => call.id) }))).toEqual([
      { mode: "exclusive", ids: ["1"] }, { mode: "exclusive", ids: ["2"] },
    ]);
  });
  test("marks independently isolated tools as parallel-safe and potentially conflicting tools as exclusive", () => {
    expect(getToolParallelSafety("read")).toBe("safe");
    expect(getToolParallelSafety("glob")).toBe("safe");
    expect(getToolParallelSafety("grep")).toBe("safe");
    expect(getToolParallelSafety("browse")).toBe("safe");

    expect(getToolParallelSafety("bash")).toBe("exclusive");
    expect(getToolParallelSafety("write")).toBe("exclusive");
    expect(getToolParallelSafety("edit")).toBe("exclusive");
    expect(getToolParallelSafety("patch")).toBe("exclusive");
    expect(getToolParallelSafety("context")).toBe("exclusive");
    expect(getToolParallelSafety("unknown_tool")).toBe("exclusive");
  });

  test("batches adjacent safe tools while keeping exclusive calls ordered", () => {
    const batches = planToolExecutionBatches([
      call("read", "1"),
      call("grep", "2"),
      call("edit", "3"),
      call("glob", "4"),
      call("browse", "5"),
      call("bash", "6"),
      call("read", "7"),
    ]);

    expect(batches.map(batch => ({
      mode: batch.mode,
      names: batch.calls.map(c => c.name),
    }))).toEqual([
      { mode: "parallel", names: ["read", "grep"] },
      { mode: "exclusive", names: ["edit"] },
      { mode: "parallel", names: ["glob", "browse"] },
      { mode: "exclusive", names: ["bash"] },
      { mode: "parallel", names: ["read"] },
    ]);
  });

  test("assigns bounded deadlines and shared scan resources", () => {
    expect(getToolDefaultTimeoutMs("glob")).toBe(30_000);
    expect(getToolDefaultTimeoutMs("grep")).toBe(45_000);
    expect(getToolDefaultTimeoutMs("browse")).toBe(120_000);
    expect(getToolDefaultTimeoutMs("bash")).toBeNull();
    expect(getToolResourceClass("glob")).toBe("filesystem_scan");
    expect(getToolResourceClass("grep")).toBe("filesystem_scan");
    expect(getToolResourceClass("read")).toBeUndefined();
  });

  test("pauses the stream watchdog only for independently managed long-running tools", () => {
    expect(toolCallsRequireWatchdogPause([call("glob")])).toBe(false);
    expect(toolCallsRequireWatchdogPause([call("grep"), call("read")])).toBe(false);
    expect(toolCallsRequireWatchdogPause([call("glob"), call("bash")])).toBe(true);
  });

  test("waits for settle-on-abort tools before returning a timeout", async () => {
    const controller = new AbortController();
    let finishTool!: () => void;
    const toolPromise = new Promise<{ output: string; isError: boolean }>(resolve => {
      finishTool = () => resolve({ output: "No files were changed before the patch stopped.", isError: true });
    });
    let returned = false;
    const execution = registryInternalsForTest.execTool(
      call("patch", "settled-timeout"),
      toolPromise,
      controller.signal,
      true,
    ).then(result => {
      returned = true;
      return result;
    });

    controller.abort(toolTimeoutReason("patch", 30_000));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(returned).toBe(false);

    finishTool();
    const result = await execution;
    expect(returned).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.output).toContain('Tool "patch" timed out');
    expect(result.output).toContain("No files were changed before the patch stopped.");
  });

  test("a tool started after Stop is reported interrupted, and its own rejection is handled", async () => {
    // A later exclusive batch runs with the signal a Stop during an earlier one aborted.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const controller = new AbortController();
      controller.abort();
      // Like a tool that throws at its aborted signal.
      const toolPromise = Bun.sleep(1).then((): { output: string; isError: boolean } => { throw new DOMException("Aborted", "AbortError"); });
      const result = await registryInternalsForTest.execTool(call("edit", "after-stop"), toolPromise, controller.signal);
      expect(result.output).toStartWith("User interrupted after");
      await Bun.sleep(20);
      expect(unhandled.map(String)).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("deduplicates a settle-on-abort tool's own copy of the timeout message", async () => {
    const controller = new AbortController();
    controller.abort(toolTimeoutReason("browse", 120_000));
    const abortMessage = 'Tool "browse" timed out after 0.0s (deadline 120s). The web fetch, browser fallback, download, or page digest did not finish before the deadline; retry the canonical URL or make separate follow-up calls.';

    const result = await registryInternalsForTest.execTool(
      call("browse", "deduplicated-timeout"),
      Promise.resolve({ output: `${abortMessage}\n\n${abortMessage}`, isError: false }),
      controller.signal,
      true,
    );

    expect(result.isError).toBe(true);
    expect(result.output).toBe(abortMessage);
    expect(result.output.match(/Tool "browse" timed out/g)).toHaveLength(1);
  });
});

test("a call the response cut off is answered with an error, never run", async () => {
  const complete = { type: "function_call", call_id: "call_0", name: "exec_command", status: "completed", arguments: '{"cmd":"echo ran"}' };
  const cutOff = { type: "function_call", call_id: "call_1", name: "exec_command", status: "incomplete", arguments: '{"cmd":"rm -r build/ol' };
  const end = { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, output: [complete, cutOff] } };
  const items = [complete, cutOff].map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
  // With and without the per-item events.
  for (const events of [[...items, end], [end]]) {
    const { toolCalls } = readOpenAIEventsForTest(events);
    const results = await buildExecutor({ provider: "openai" }, ["exec_command"])(toolCalls);
    expect(results.map(result => [result.toolCallId, result.isError])).toEqual([["call_0", false], ["call_1", true]]);
    expect(results[0].output).toContain("ran");
    expect(results[1].output).toStartWith("Not run:");
  }
});
