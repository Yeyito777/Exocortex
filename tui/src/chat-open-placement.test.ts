import { describe, expect, test } from "bun:test";
import { render } from "./render";
import { createInitialState, type RenderState } from "./state";
import type { Message, MessageMetadata } from "./messages";

// Opening a chat whose newest window is short (most of its history is quiet
// work, folded away) and filling it with older pages must not move what is on
// screen: like a messaging app, the newest message sits above the prompt from
// the first frame and older ones come in above it.

const meta = (startedAt: number, extra: Partial<MessageMetadata> = {}): MessageMetadata =>
  ({ startedAt, endedAt: startedAt + 2_000, model: "gpt-6-astra", tokens: 10, ...extra });
const user = (text: string, startedAt = 500): Message => ({ role: "user", text, metadata: { ...meta(startedAt), tokens: 0 } });
const reply = (text: string, ownerReply?: boolean, startedAt = 1_000): Message =>
  ({ role: "assistant", blocks: [{ type: "text", text }], metadata: meta(startedAt, ownerReply === undefined ? {} : { ownerReply }) });

function renderSilently(state: RenderState): void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try { render(state); } finally { process.stdout.write = write as typeof process.stdout.write; }
}
const plain = (line: string | undefined) => (line ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
const visibleRows = (state: RenderState) => state.layout.historyViewportRows.map(row => row ? plain(state.historyLines[row.lineIndex]) : "");
const rowOf = (state: RenderState, text: string) => visibleRows(state).findIndex(row => row.includes(text));

function chat(ownerChat = true): RenderState {
  const state = createInitialState();
  state.cols = 100;
  state.rows = 30;
  state.sidebar.open = false;
  state.convId = "conv-open";
  state.sidebar.conversations = [{
    id: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: false,
    unread: false, sortOrder: 0, ...(ownerChat ? { ownerChat: true as const } : {}),
  }];
  return state;
}

const older = (): Message[] => Array.from({ length: 12 }, (_, i) => [user(`older question ${i}`), reply(`older answer ${i}`, true)]).flat();

describe("opening a chat", () => {
  test("a short newest window sits above the prompt and stays put while older pages come in", () => {
    const state = chat();
    state.messages = [user("what's the balance?"), reply("About $2,319.", true)];
    state.historyHasOlder = true;
    renderSilently(state);
    const first = rowOf(state, "About $2,319.");
    const height = state.layout.historyViewportRows.length;
    expect(first).toBeGreaterThan(height / 2);
    expect(visibleRows(state).slice(first + 1).some(row => row.includes("|"))).toBe(true);

    state.messages = [...older(), ...state.messages];
    state.historyHasOlder = false;
    renderSilently(state);
    expect(rowOf(state, "About $2,319.")).toBe(first);
  });

  test("a whole chat shorter than the pane sits above the prompt too; the messages view keeps short histories at the top", () => {
    const state = chat();
    state.messages = [user("hi"), reply("hello", true)];
    renderSilently(state);
    const height = state.layout.historyViewportRows.length;
    expect(rowOf(state, "hello")).toBeGreaterThan(height / 2);

    const other = chat(false);
    other.messages = [user("hi"), reply("hello")];
    renderSilently(other);
    expect(rowOf(other, "hi")).toBeLessThan(3);
  });

  test("older pages chained in right after the open show no spinner; a slow one does, under no day row of its own", () => {
    const state = chat();
    const day = 86_400_000;
    const yesterday = Date.now() - day;
    state.messages = [
      reply("quiet sweep", false, yesterday),
      user("what's the balance?", Date.now() - 60_000),
      reply("About $2,319.", true, Date.now() - 50_000),
    ];
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = Date.now();
    renderSilently(state);
    expect(visibleRows(state).some(row => row.includes("Loading"))).toBe(false);
    expect(visibleRows(state).some(row => row.includes("Yesterday"))).toBe(false);

    state.historyLoadingStartedAt = Date.now() - 2_000;
    renderSilently(state);
    const rows = visibleRows(state);
    const loading = rows.findIndex(row => row.includes("Loading"));
    expect(loading).toBeGreaterThanOrEqual(0);
    expect(rows.some(row => row.includes("Yesterday"))).toBe(false);
  });
});
