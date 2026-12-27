import { expect, test } from "bun:test";
import { switchFrame, switchReply, type SwitchPaint } from "./switchpaint";

const open = { convId: "next", reqId: "open-2" };
const local = (): SwitchPaint => ({ ...open, input: "mouse", startedAt: 0, copy: "local" });
const frame = (convId: string | null, conversationOpenRequest: typeof open | null = open) => ({
  convId, conversationOpenRequest, conversationLoading: null,
});
const loading = { ...frame("next"), conversationLoading: { convId: "next", startedAt: 0 } };
const loaded = { ...open, type: "conversation_loaded" } as const;

test("wait for the requested local load even when the outgoing page is empty or has the same id", () => {
  const pending = local();
  for (const shown of ["old", null, "next"]) {
    expect(switchFrame(pending, frame(shown), undefined, true)).toBe("wait");
  }
  expect(switchReply(pending, loaded)).toBe(pending);
  expect(switchFrame(pending, frame("next"), undefined, true)).toBe("paint");
  expect(switchFrame(pending, frame("other"), undefined, true)).toBe("discard");
});

test("superseding a click or rejecting its request cannot count a paint", () => {
  const pending = local();
  const earlier = { ...open, reqId: "open-1" };
  expect(switchReply(pending, { ...earlier, type: "error" })).toBe(pending);
  switchReply(pending, { ...earlier, type: "conversation_loaded" });
  expect(switchFrame(pending, frame("next"), undefined, true)).toBe("wait");
  expect(switchFrame(pending, frame("next", earlier), undefined, true)).toBe("discard");
  expect(switchFrame(pending, frame(null, null), undefined, true)).toBe("discard");
  expect(switchReply(pending, { type: "error", reqId: open.reqId })).toBeNull();
});

test("a cached copy or a real preview counts, a remote placeholder does not", () => {
  const pending = local();
  pending.copy = "none";
  expect(switchFrame(pending, loading, undefined, true)).toBe("wait");
  expect(switchFrame(pending, loading, 0, true)).toBe("wait");
  expect(switchFrame(pending, loading, 1, true)).toBe("paint");
  for (const copy of ["current", "stale", "prefetched"] as const) {
    pending.copy = copy;
    expect(switchFrame(pending, frame("next"), undefined, true)).toBe("paint");
  }
  pending.copy = "none";
  switchReply(pending, loaded);
  expect(switchFrame(pending, loading, undefined, true)).toBe("wait");
  expect(switchFrame(pending, frame("next"), undefined, true)).toBe("paint");
});

test("without profiling a local request still drops out on its outgoing frame", () => {
  expect(switchFrame(local(), frame("old"), undefined, false)).toBe("discard");
});
