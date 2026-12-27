import { describe, expect, test } from "bun:test";
import type { DisplayEntry } from "./display";
import { splitReplyReveal, trackToolCalls, type Block } from "./messages";
import { buildParts, unpackBlocks } from "./display-parts";
import type { HistoryUpdatedEvent } from "./protocol";
import {
  budgetHistoryUpdatedEvent,
  buildHistoryUpdatedEvents,
  buildStoredHistoryUpdatedEvent,
  elideFoldedWork,
  estimateBlockRows,
  estimateChatEntryRows,
  estimateEntryRows,
  estimateFoldedEntryRows,
  isValidHistoryViewport,
  OPENING_WINDOW_VIEWPORTS,
  pageDisplayHistory,
  selectHistoryWindow,
  type DisplayHistoryPage,
  type HistoryViewport,
} from "./history-pagination";

function user(text: string): DisplayEntry {
  return { type: "user", text };
}

function ai(text: string): DisplayEntry {
  return { type: "ai", blocks: [{ type: "text", text }], metadata: null };
}

describe("pageDisplayHistory", () => {
  test("returns the newest requested user turns and pins instructions", () => {
    const entries: DisplayEntry[] = [
      { type: "system_instructions", text: "rules" },
      user("u1"), ai("a1"), user("u2"), ai("a2"), user("u3"), ai("a3"),
    ];

    expect(pageDisplayHistory(entries, 2)).toEqual({
      pinnedEntries: [{ type: "system_instructions", text: "rules" }],
      entries: [user("u2"), ai("a2"), user("u3"), ai("a3")],
      startIndex: 2,
      startBlockIndex: 0,
      startUserIndex: 1,
      endIndex: 6,
      endBlockIndex: 0,
      totalEntries: 6,
      hasOlder: true,
    });
  });

  test("loads the page immediately before an absolute cursor", () => {
    const entries: DisplayEntry[] = [
      user("u1"), ai("a1"),
      { type: "system", text: "between" },
      user("u2"), ai("a2"), user("u3"), ai("a3"),
    ];

    const newest = pageDisplayHistory(entries, 1);
    const older = pageDisplayHistory(entries, 1, newest.startIndex);

    expect(newest.entries).toEqual([user("u3"), ai("a3")]);
    expect(older.entries).toEqual([user("u2"), ai("a2")]);
    expect(older).toMatchObject({ startIndex: 3, endIndex: 5, hasOlder: true });
  });

  test("includes a pre-turn prefix when the oldest page is reached", () => {
    const entries: DisplayEntry[] = [
      { type: "system", text: "created" }, user("u1"), ai("a1"), user("u2"), ai("a2"),
    ];

    expect(pageDisplayHistory(entries, 10)).toMatchObject({
      entries,
      startIndex: 0,
      endIndex: entries.length,
      hasOlder: false,
    });
  });
});

/** One agent turn: `rounds` thinking + tool call/result rounds, then a final answer. */
function agentTurn(rounds: number, thinkingChars = 1000): DisplayEntry {
  const blocks: Extract<DisplayEntry, { type: "ai" }>["blocks"] = [];
  for (let round = 0; round < rounds; round++) {
    blocks.push(
      { type: "thinking", text: `round ${round} `.padEnd(thinkingChars, "x") },
      { type: "tool_call", toolCallId: `call-${round}`, toolName: "Bash", input: { command: "ls" }, summary: "ls" },
      { type: "tool_result", toolCallId: `call-${round}`, toolName: "Bash", output: "", isError: false },
    );
  }
  blocks.push({ type: "text", text: "done" });
  return { type: "ai", blocks, metadata: { startedAt: 1, endedAt: 2, model: "claude-opus-5-5", tokens: 99 } };
}

/** Walk every older page from the newest one, as a client scrolling up does. */
function walkPages(entries: DisplayEntry[], turns: number, byteBudget: number): DisplayHistoryPage[] {
  const pages = [pageDisplayHistory(entries, turns, undefined, { byteBudget })];
  while (pages.at(-1)!.hasOlder) {
    const newest = pages.at(-1)!;
    pages.push(pageDisplayHistory(entries, turns, newest.startIndex, { byteBudget, beforeBlockIndex: newest.startBlockIndex }));
    if (pages.length > 1_000) throw new Error("pagination did not terminate");
  }
  return pages;
}

/** Reassemble pages the way the TUI does: an end-partial entry joins the next page's first entry. */
function reassemble(pages: DisplayHistoryPage[]): DisplayEntry[] {
  let joined: DisplayEntry[] = [];
  for (const page of pages) {
    const newer = joined;
    const older = [...page.entries];
    const head = older.at(-1);
    if (page.endBlockIndex > 0 && head?.type === "ai" && newer[0]?.type === "ai") {
      older.pop();
      newer[0] = { ...newer[0], blocks: [...head.blocks, ...newer[0].blocks] };
    }
    joined = [...older, ...newer];
  }
  return joined;
}

describe("byte-budgeted pagination", () => {
  test("counts UTF-8 bytes across prompts, answers and individual tool rounds", () => {
    const turn = agentTurn(12);
    if (turn.type !== "ai") throw new Error("missing turn");
    for (const block of turn.blocks) if (block.type === "thinking") block.text = "界🌱".repeat(500);
    const entries = [user("¿Cómo?".repeat(400)), ai("文".repeat(1800)), user("次"), turn];
    const pages = walkPages(entries, 10, 8192);
    for (const page of pages) expect(Buffer.byteLength(JSON.stringify(page.entries))).toBeLessThan(8500);
    expect(reassemble(pages)).toEqual(entries);
  });

  test("pages a long agent turn by tool rounds and reassembles it exactly", () => {
    const entries: DisplayEntry[] = [user("u1"), agentTurn(3), user("u2"), agentTurn(200)];
    const pages = walkPages(entries, 5, 32 * 1024);

    expect(pages.length).toBeGreaterThan(5);
    expect(reassemble(pages)).toEqual(entries);
    for (const page of pages) {
      expect(JSON.stringify(page.entries).length).toBeLessThan(40 * 1024);
      const first = page.entries[0];
      if (page.startBlockIndex > 0) {
        // Windows begin at a round start, so a tool call is never split from its result.
        expect(first?.type).toBe("ai");
        if (first?.type === "ai") expect(first.blocks[0]?.type).toBe("thinking");
      }
    }
    // The newest window keeps the turn's metadata for its footer.
    const newestTail = pages[0]!.entries.at(-1);
    expect(newestTail?.type === "ai" ? newestTail.metadata?.tokens : null).toBe(99);
  });

  test("always includes at least one round even when it exceeds the budget", () => {
    const entries: DisplayEntry[] = [user("u1"), agentTurn(4, 5000)];
    const newest = pageDisplayHistory(entries, 5, undefined, { byteBudget: 10 });
    // The final answer after the last tool result is the newest round.
    expect(newest).toMatchObject({ startIndex: 1, startBlockIndex: 12, hasOlder: true });
    const older = pageDisplayHistory(entries, 5, 1, { byteBudget: 10, beforeBlockIndex: 12 });
    expect(older).toMatchObject({ startIndex: 1, startBlockIndex: 9, endIndex: 1, endBlockIndex: 12 });
    expect(older.entries[0]?.type === "ai" ? older.entries[0].blocks.map((block) => block.type) : [])
      .toEqual(["thinking", "tool_call", "tool_result"]);
    expect(reassemble(walkPages(entries, 5, 10))).toEqual(entries);
  });

  test("still stops at the requested user-turn count", () => {
    const entries: DisplayEntry[] = [user("u1"), ai("a1"), user("u2"), ai("a2"), user("u3"), ai("a3")];

    expect(pageDisplayHistory(entries, 1, undefined, { byteBudget: 1024 * 1024 })).toMatchObject({
      entries: [user("u3"), ai("a3")],
      startIndex: 4,
      startBlockIndex: 0,
      startUserIndex: 2,
    });
  });

  test("a folded refresh keeps the prompt and previous replies across a long turn and a screenshot", () => {
    const pinned: DisplayEntry = { type: "system_instructions", text: "rules" };
    const screenshot = { mediaType: "image/png" as const, sizeBytes: 150000, base64: "A".repeat(200000), imageId: "screenshot" };
    const event: HistoryUpdatedEvent = {
      type: "history_updated", convId: "c", historyStartIndex: 317, historyStartUserIndex: 100,
      historyTotalEntries: 323, hasOlderHistory: true, toolOutputsIncluded: false, contextTokens: null,
      entries: [pinned, user("first"), ai("previous"), { type: "user", text: "second", images: [screenshot] },
        agentTurn(125, 2000), { type: "system", text: "answer" }, ai("done")],
    };
    expect(budgetHistoryUpdatedEvent(event).historyStartBlockIndex).toBeGreaterThan(0);
    const folded = budgetHistoryUpdatedEvent(event, undefined, true);
    expect(folded.historyStartIndex).toBe(317);
    expect(folded.historyStartUserIndex).toBe(100);
    expect(folded.historyStartBlockIndex).toBeUndefined();
    expect(folded.entries[3]).toMatchObject({ text: "second", images: [{ imageId: "screenshot", base64: "" }] });
    const turn = folded.entries[4];
    if (turn?.type !== "ai") throw new Error("turn missing");
    expect(turn.blocks[1]).toMatchObject({ elided: { entry: 320, block: 1 }, input: {} });
    expect(turn.blocks.at(-1)).toEqual({ type: "text", text: "done" });
    expect(JSON.stringify(folded).length).toBeLessThan(128 * 1024);
    expect(event.entries[3]).toMatchObject({ images: [screenshot] });
  });

  test("bounds a canonical refresh while preserving pinned entries and cursors", () => {
    const pinned: DisplayEntry = { type: "system_instructions", text: "rules" };
    const event: HistoryUpdatedEvent = {
      type: "history_updated",
      convId: "conv-1",
      entries: [pinned, user("u10"), agentTurn(3), user("u11"), agentTurn(200)],
      historyStartIndex: 18,
      historyStartUserIndex: 9,
      historyTotalEntries: 22,
      hasOlderHistory: true,
      contextTokens: null,
      toolOutputsIncluded: false,
    };

    const bounded = budgetHistoryUpdatedEvent(event, 32 * 1024);

    expect(bounded.entries[0]).toEqual(pinned);
    expect(bounded.entries).toHaveLength(2);
    expect(bounded).toMatchObject({ historyStartIndex: 21, historyStartUserIndex: 11, hasOlderHistory: true });
    expect(bounded.historyStartBlockIndex).toBeGreaterThan(0);
    expect(budgetHistoryUpdatedEvent({ ...event, entries: [pinned, user("u1"), ai("a1")] })).toEqual({
      ...event,
      entries: [pinned, user("u1"), ai("a1")],
    });
  });
});

describe("viewport-sized opening windows", () => {
  const viewport: HistoryViewport = { rows: 40, cols: 100 };
  const target = viewport.rows * OPENING_WINDOW_VIEWPORTS;
  const open = (entries: DisplayEntry[], byteBudget = 128 * 1024) =>
    pageDisplayHistory(entries, 100, undefined, { byteBudget, viewport });
  const rows = (entries: DisplayEntry[]) => entries.reduce((total, entry) => total + estimateEntryRows(entry, viewport.cols), 0);
  const shortTurns = (count: number) =>
    Array.from({ length: count }, (_, turn) => [user(`u${turn}`), ai(`a${turn}`)]).flat();
  const image = (bytes: number) => ({
    mediaType: "image/png" as const,
    base64: "A".repeat(bytes),
    sizeBytes: bytes,
    imageId: `img-${bytes}`,
    width: 800,
    height: 600,
  });

  test("returns a short conversation whole", () => {
    const entries = shortTurns(4);
    expect(open(entries)).toMatchObject({ entries, startIndex: 0, startBlockIndex: 0, hasOlder: false });
  });

  test("covers two screens of rendered rows and stops there", () => {
    const entries = shortTurns(200);
    const page = open(entries);
    expect(rows(page.entries)).toBeGreaterThanOrEqual(target);
    // Without its oldest entry the window would fall short: no more than needed.
    expect(rows(page.entries.slice(1))).toBeLessThan(target);
    expect(page.hasOlder).toBe(true);
    // Far more turns than the 5-turn default, far fewer than the 100 allowed.
    expect(page.startUserIndex).toBeLessThan(200 - 5);
    expect(page.startUserIndex).toBeGreaterThan(100);
  });

  test("counts a tool-heavy turn by its collapsed calls, not its tool payloads", () => {
    const toolTurn = (rounds: number): DisplayEntry => ({
      type: "ai",
      blocks: Array.from({ length: rounds }, (_, round) => [
        { type: "tool_call" as const, toolCallId: `c${round}`, toolName: "apply_patch", input: { patch: "x".repeat(800) }, summary: "Edit src/a.ts" },
        // Display entries never carry tool outputs; they are fetched on expansion.
        { type: "tool_result" as const, toolCallId: `c${round}`, toolName: "apply_patch", output: "", isError: false },
      ]).flat(),
      metadata: null,
    });
    // One summary row per call; patch bodies and results add no rows.
    expect(estimateEntryRows(toolTurn(10), viewport.cols)).toBe(10 + 1);
    const entries = Array.from({ length: 30 }, (_, turn) => [user(`u${turn}`), toolTurn(10)]).flat();
    const page = open(entries);
    // Six whole 13-row turns, then the rounds of the next reply that complete the target.
    expect(rows(page.entries)).toBeGreaterThanOrEqual(target);
    expect(rows(page.entries)).toBeLessThan(target + 2);
    expect(page.entries.filter((entry) => entry.type === "user")).toHaveLength(6);
    expect(page.startBlockIndex % 2).toBe(0);
    expect(page.startBlockIndex).toBeGreaterThan(0);
  });

  test("counts a long non-shell tool call as the TUI's collapsed rows", () => {
    const call = (toolName: string, lines: number): DisplayEntry => ({
      type: "ai",
      blocks: [{ type: "tool_call", toolCallId: "c", toolName, input: {}, summary: Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") }],
      metadata: null,
    });
    // A long subagent prompt shows 8 rows and an expand hint; shell commands show in full.
    expect(estimateEntryRows(call("exo", 80), viewport.cols)).toBe(9 + 1);
    expect(estimateEntryRows(call("exo", 12), viewport.cols)).toBe(12 + 1);
    expect(estimateEntryRows(call("Bash", 80), viewport.cols)).toBe(80 + 1);
  });

  test("cuts a newest turn taller than two screens at the round that fills them", () => {
    const entries: DisplayEntry[] = [user("u1"), ai("a1"), user("u2"), agentTurn(100, 500)];
    const page = open(entries);
    expect(page).toMatchObject({ startIndex: 3, hasOlder: true });
    expect(page.startBlockIndex).toBeGreaterThan(0);
    expect(page.entries).toHaveLength(1);
    expect(rows(page.entries)).toBeGreaterThanOrEqual(target);
    // Each round is several rows, so starting one round later would fall short.
    const tail = page.entries[0]!;
    if (tail.type === "ai") expect(rows([{ ...tail, blocks: tail.blocks.slice(3) }])).toBeLessThan(target);
    expect(JSON.stringify(page.entries).length).toBeLessThan(32 * 1024);
    // Older pages continue from the cut and the turn reassembles exactly.
    const pages = [page];
    while (pages.at(-1)!.hasOlder) {
      const newest = pages.at(-1)!;
      pages.push(pageDisplayHistory(entries, 15, newest.startIndex, { byteBudget: 128 * 1024, beforeBlockIndex: newest.startBlockIndex }));
    }
    expect(reassemble(pages)).toEqual(entries);
  });

  test("keeps the byte budget when rows would need more", () => {
    const entries = Array.from({ length: 50 }, (_, turn) => [user(`u${turn}`), ai(`a${turn} ${"x".repeat(20_000)}`)]).flat();
    const page = open(entries, 64 * 1024);
    expect(JSON.stringify(page.entries).length).toBeLessThanOrEqual(64 * 1024);
    expect(page.hasOlder).toBe(true);
  });

  test("a large pasted image no longer crowds out the turns around it", () => {
    const screenshot: DisplayEntry = { type: "user", text: "look", images: [image(600_000)] };
    const small: DisplayEntry = { type: "user", text: "icon", images: [image(2_000)] };
    const entries = [...shortTurns(40), small, ai("seen"), screenshot, ai("I see it")];
    const page = open(entries);
    expect(rows(page.entries)).toBeGreaterThanOrEqual(target);
    expect(JSON.stringify(page.entries).length).toBeLessThanOrEqual(128 * 1024);
    const users = page.entries.filter((entry) => entry.type === "user");
    // The screenshot keeps its id and size for a preview, without its bytes;
    // the small image still fits the budget and keeps them.
    expect(users.at(-1)).toEqual({ ...screenshot, images: [{ ...image(600_000), base64: "" }] });
    expect(users.at(-2)).toEqual(small);
  });

  test("backfill pages drop image bytes that do not fit instead of shrinking to one entry", () => {
    const entries = [...shortTurns(20), { type: "user", text: "look", images: [image(600_000)] } as DisplayEntry, ...shortTurns(2)];
    const page = pageDisplayHistory(entries, 10, entries.length - 4, { byteBudget: 128 * 1024 });
    expect(page.entries.filter((entry) => entry.type === "user")).toHaveLength(10);
  });

  test("canonical refreshes keep image payloads as before", () => {
    const screenshot: DisplayEntry = { type: "user", text: "look", images: [image(200_000)] };
    const event: HistoryUpdatedEvent = {
      type: "history_updated",
      convId: "conv-1",
      entries: [user("u1"), ai("a1"), screenshot, ai("a2")],
      historyStartIndex: 0,
      historyStartUserIndex: 0,
      historyTotalEntries: 4,
      hasOlderHistory: false,
      contextTokens: null,
      toolOutputsIncluded: false,
    };
    expect(budgetHistoryUpdatedEvent(event, 128 * 1024).entries).toEqual([ai("a2")]);
  });

  test("estimates a folding client's turns by their final replies and notification markers", () => {
    const toolTurn: DisplayEntry = {
      type: "ai",
      blocks: [
        { type: "thinking", text: "plan" },
        ...Array.from({ length: 10 }, (_, round) => [
          { type: "tool_call" as const, toolCallId: `c${round}`, toolName: "Bash", input: {}, summary: `ls ${round}` },
          { type: "tool_result" as const, toolCallId: `c${round}`, toolName: "Bash", output: "", isError: false },
        ]).flat(),
        { type: "text", text: "Done." },
      ],
      metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1 },
    };
    // Metadata and its gap plus the one-row reply; the folded calls count nothing.
    expect(estimateFoldedEntryRows(toolTurn, viewport.cols, false)).toBe(3);
    // An older fragment of the same turn shows nothing once a newer one holds the reply.
    expect(estimateFoldedEntryRows(toolTurn, viewport.cols, true)).toBe(0);
    const notification: DisplayEntry = { type: "user", text: "[notification] Subagent completed\n\nlong\nreport", metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "subagent_completion" } } };
    // A notification shows its first lines; a parent conversation's prompt all of it.
    expect(estimateFoldedEntryRows(notification, viewport.cols, false)).toBe(5);
    expect(estimateFoldedEntryRows({ ...notification, text: "line\n".repeat(50) }, viewport.cols, false)).toBe(5);
    expect(estimateFoldedEntryRows({ type: "system", text: "The user's machine mac is connected.", metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, system: true, kind: "client_host" } }, viewport.cols, false)).toBe(2);
    const delegation: DisplayEntry = { ...notification, metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "exo_send" } } };
    expect(estimateFoldedEntryRows(delegation, viewport.cols, false)).toBe(estimateEntryRows(delegation, viewport.cols));
    // A top-level conversation shows the start of its own subagents' messages; another sender's still reads as a prompt.
    const fromChild: DisplayEntry = { ...notification, metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "exo_send", sourceId: "child" } } };
    const fromOther: DisplayEntry = { ...notification, metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "exo_send", sourceId: "other" } } };
    const isOwnSubagent = (id: string) => id === "child";
    expect(estimateFoldedEntryRows({ ...fromChild, text: "line\n".repeat(50) }, viewport.cols, false, isOwnSubagent)).toBe(5);
    expect(estimateFoldedEntryRows(fromOther, viewport.cols, false, isOwnSubagent)).toBe(estimateEntryRows(fromOther, viewport.cols));
    expect(estimateFoldedEntryRows(fromChild, viewport.cols, false)).toBe(estimateEntryRows(fromChild, viewport.cols));
    const silent: DisplayEntry = { ...toolTurn, blocks: toolTurn.blocks.slice(0, -1) };
    expect(estimateFoldedEntryRows(silent, viewport.cols, false)).toBe(0);
    expect(estimateFoldedEntryRows(user("a real\nmultiline\nprompt"), viewport.cols, false)).toBe(estimateEntryRows(user("a real\nmultiline\nprompt"), viewport.cols));

    // A folding client gets proportionally more of these turns in its opening window.
    const entries = Array.from({ length: 60 }, (_, turn) => [user(`u${turn}`), toolTurn]).flat();
    const unfolded = open(entries);
    const folded = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, viewport: { ...viewport, folded: true } });
    const turns = (page: DisplayHistoryPage) => page.entries.filter((entry) => entry.type === "user").length;
    expect(turns(folded)).toBeGreaterThan(2 * turns(unfolded));
    expect(turns(folded)).toBe(Math.ceil(target / 5));
  });

  test("a folding client's split reply counts each revealed call as one row", () => {
    const answer = "Yes, it's a straightforward bug fix. ".repeat(8).trim();
    const prompt = Array.from({ length: 40 }, (_, line) => `Line ${line} of a long subagent prompt that wraps past the screen width.`).join("\n");
    const command = `cd ~/Workspace/exocortex && ${"git pull -q --ff-only && ".repeat(20)}true`;
    const entry: DisplayEntry = { type: "ai", metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1 }, blocks: [
      { type: "text", text: answer },
      { type: "tool_call", toolCallId: "call-0", toolName: "exo", input: { subagent: prompt }, summary: `subagent\n${prompt}` },
      { type: "tool_result", toolCallId: "call-0", toolName: "exo", output: "", isError: false },
      { type: "tool_call", toolCallId: "call-1", toolName: "Bash", input: { command }, summary: command },
      { type: "tool_result", toolCallId: "call-1", toolName: "Bash", output: "", isError: false },
      { type: "text", text: "Started." },
    ] };
    const textRows = estimateBlockRows({ type: "text", text: answer }, viewport.cols) + estimateBlockRows({ type: "text", text: "Started." }, viewport.cols);
    // Metadata and its gap, the two texts, and one row per call however long its input.
    expect(estimateFoldedEntryRows(entry, viewport.cols, false)).toBe(2 + textRows + 2);
    expect(estimateChatEntryRows(entry, viewport.cols, false, false)).toBe(2 + textRows);
  });

  test("folded compaction markers never crowd the visible history out of an opening window", () => {
    const marker: DisplayEntry = {
      type: "system", text: "Context compacted",
      metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 0, kind: "context_compaction_finished" },
    };
    const entries = [user("question"), ai("answer"), marker, marker];
    const page = pageDisplayHistory(entries, 10, undefined, { viewport: { rows: 2, cols: 80, folded: true } });
    expect(page.entries).toEqual(entries);
    expect(estimateEntryRows(marker, 80)).toBeGreaterThan(0);
  });

  test("hidden prompts advance the absolute user cursor without consuming visible chat turns", () => {
    const wake: DisplayEntry = {
      type: "user", text: "[notification] Subagent completed",
      metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 0, automation: { kind: "subagent_completion" } },
    };
    const entries = [user("older"), user("first"), wake, user("second"), wake];
    const window = selectHistoryWindow(entries.map((entry, index) => ({ entry, index })).reverse(), 2, entries.length, 0, {
      rowTarget: { rows: 100, cols: 80, folded: true, chat: true },
    });
    expect(window.startIndex).toBe(1);
    expect(window.entries).toEqual(entries.slice(1));
    expect(window.userEntries).toBe(4);
  });

  test("a quiet run hides unstamped intermediate work up to the last owner turn", () => {
    const meta = { startedAt: 1, endedAt: 2, model: "m", tokens: 0 };
    const wake: DisplayEntry = { type: "user", text: "[notification] Subagent completed",
      metadata: { ...meta, automation: { kind: "subagent_completion" } } };
    const quiet: DisplayEntry = { type: "ai", blocks: [], metadata: { ...meta, ownerReply: false } };
    const entries = [user("older"), ai("older reply"), user("question"), ai("answer"), wake, ai("work\n".repeat(100)), wake, quiet];
    const viewport = { rows: 2, cols: 80, folded: true, chat: true };
    const page = pageDisplayHistory(entries, 100, undefined, { viewport, byteBudget: 128 * 1024 });
    // Both the owner's question and its legacy unstamped answer count.
    expect(page.entries).toEqual(entries.slice(2));
    expect(page.startUserIndex).toBe(1);
  });

  test("chat counts one thumbnail strip per visible message before reading older work", () => {
    const image = { id: "image", width: 860, height: 540, sizeBytes: 42, mediaType: "image/png" as const };
    const sent: DisplayEntry = { type: "system", text: "result", metadata: { kind: "sent_message",
      startedAt: 1, endedAt: 2, model: "m", tokens: 0, sent: { route: "terminal", images: [image, image] } } };
    const question: DisplayEntry = { type: "user", text: "look", images: [{ ...image, imageId: "i", base64: "" }] };
    const entries = [user("older"), ai("older reply"), question, sent, question, sent];
    const viewport = { rows: 24, cols: 180, folded: true, chat: true };
    const imageCell = { width: 14, height: 28 };
    const open = (cell?: typeof imageCell) => pageDisplayHistory(entries, 10, undefined, { viewport: { ...viewport, imageCell: cell } });
    expect(open().entries).toEqual(entries);
    // 24 rows gives eight per strip. Four messages total 42, short of two screens.
    expect(open(imageCell).entries).toEqual(entries);
    viewport.rows = 33;
    // Twelve rows per strip. Five messages with images cover both screens.
    entries.push(sent);
    expect(open(imageCell).entries).toEqual(entries.slice(2));
    expect(isValidHistoryViewport({ ...viewport, imageCell })).toBe(true);
    expect(isValidHistoryViewport({ ...viewport, imageCell: { width: 0, height: 12 } })).toBe(false);
    expect(isValidHistoryViewport({ ...viewport, imageCell: null })).toBe(false);
  });

  test("sizes an owner chat's window by what the chat shows: his messages, sent messages and replies to him", () => {
    const meta = (extra: Record<string, unknown> = {}) => ({ startedAt: 1, endedAt: 2, model: "m", tokens: 1, ...extra });
    const wake: DisplayEntry = { type: "user", text: "[notification] Subagent completed", metadata: { ...meta(), tokens: 0, automation: { kind: "subagent_completion" } } };
    // A work log the chat never shows, long enough that a page of bytes holds little of the chat.
    const work: DisplayEntry = { type: "ai", blocks: [{ type: "text", text: "Checked the lanes, nothing for him yet.\n".repeat(75) }], metadata: meta({ ownerReply: false }) };
    const agents: DisplayEntry = { type: "system", text: "[info] The other agents working in this folder: SIM, TAPE.", metadata: meta({ kind: "folder_agents" }) };
    const sent: DisplayEntry = { type: "system", text: "SIM finished: about $160/day at $2K.", metadata: meta({ kind: "sent_message" }) };
    const reaction: DisplayEntry = { type: "system", text: "👍", metadata: meta({ kind: "reaction" }) };
    const entries: DisplayEntry[] = [];
    for (let turn = 0; turn < 40; turn++) {
      entries.push(user(`how are we doing ${turn}?`), reaction, { type: "ai", blocks: [{ type: "text", text: `Fine ${turn}.` }], metadata: meta({ ownerReply: false }) });
      for (let quiet = 0; quiet < 6; quiet++) entries.push(wake, agents, ...(quiet === 3 ? [sent] : []), work);
    }
    // Rows the chat shows of a window: his prompts and the sent messages; quiet work and reactions show none.
    const chatRows = (page: DisplayHistoryPage) => page.entries.reduce((total, entry) =>
      total + (entry.type === "user" && !entry.metadata?.automation ? estimateEntryRows(entry, viewport.cols)
        : entry.type === "system" && entry.metadata?.kind === "sent_message" ? estimateEntryRows(entry, viewport.cols) : 0), 0);
    const folded = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, viewport: { ...viewport, folded: true } });
    const chat = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, viewport: { ...viewport, folded: true, chat: true } });
    // Counted as the folded view, the quiet replies fill the window: the chat gets well under a screen.
    expect(chatRows(folded)).toBeLessThan(viewport.rows);
    expect(chatRows(chat)).toBeGreaterThanOrEqual(target);
    expect(isValidHistoryViewport({ rows: 50, cols: 200, folded: true, chat: true })).toBe(true);
    expect(isValidHistoryViewport({ rows: 50, cols: 200, folded: true, chat: 1 })).toBe(false);
  });

  test("in the chat a reply's quote row counts: his (r) and the agent's (reply_to)", () => {
    const meta = { startedAt: 1, endedAt: 2, model: "m", tokens: 0 };
    const quote = { id: "s7k2q", author: "agent" as const, excerpt: "Chapters 3 and 4.", at: 1 };
    const his: DisplayEntry = { type: "user", text: "and 5?", metadata: { ...meta, messageId: "m2x9p" } };
    const sent: DisplayEntry = { type: "system", text: "Friday at 10.", metadata: { ...meta, kind: "sent_message", sent: { route: "terminal", id: "a1b2c" } } };
    const hisRows = estimateChatEntryRows(his, 100, false, false);
    const sentRows = estimateChatEntryRows(sent, 100, false, false);
    expect(estimateChatEntryRows({ ...his, metadata: { ...his.metadata!, replyTo: quote } } as DisplayEntry, 100, false, false)).toBe(hisRows + 1);
    expect(estimateChatEntryRows({ ...sent, metadata: { ...sent.metadata!, sent: { route: "terminal", id: "a1b2c", replyTo: quote } } } as DisplayEntry, 100, false, false)).toBe(sentRows + 1);
  });

  test("a legacy agent_message entry (from a display page built before they were dropped) counts no rows anywhere", () => {
    const meta = { startedAt: 1, endedAt: 2, model: "m", tokens: 0 };
    const agent: DisplayEntry = { type: "system", text: "Done: three commits on agent-messages.", metadata: { ...meta, kind: "agent_message", agentMessage: { to: "p", relation: "parent" } } };
    expect(estimateChatEntryRows(agent, 100, false, true)).toBe(0);
    expect(estimateChatEntryRows(agent, 100, false, false)).toBe(0);
    expect(estimateEntryRows(agent, 100)).toBe(0);
  });

  test("folded (not the chat), an own subagent's message with the agent-message header shows: provenance row and body", () => {
    const own = (id: string) => id === "child";
    const body = "Timeline feed done.";
    const headed: DisplayEntry = { type: "user", text: `[message from exo:child (Timeline), your subagent; woken by: feed]\n\n${body}`, metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "exo_send", sourceId: "child" } } };
    const plain: DisplayEntry = { type: "user", text: body, metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0, automation: { kind: "exo_send", sourceId: "child" } } };
    expect(estimateFoldedEntryRows(plain, 100, false, own)).toBe(2);
    expect(estimateFoldedEntryRows(headed, 100, false, own)).toBe(estimateBlockRows({ type: "text", text: body }, 100) + 1);
    // In the chat it stays out.
    expect(estimateChatEntryRows(headed, 100, false, false)).toBe(0);
  });

  test("validates the viewport a client sends", () => {
    expect(isValidHistoryViewport({ rows: 50, cols: 200, folded: true })).toBe(true);
    expect(isValidHistoryViewport({ rows: 50, cols: 200, folded: "yes" })).toBe(false);
    expect(isValidHistoryViewport({ rows: 50, cols: 200 })).toBe(true);
    expect(isValidHistoryViewport({ rows: 0, cols: 200 })).toBe(false);
    expect(isValidHistoryViewport({ rows: 50.5, cols: 200 })).toBe(false);
    expect(isValidHistoryViewport({ rows: 50 })).toBe(false);
    expect(isValidHistoryViewport(null)).toBe(false);
  });
});

/**
 * One message holding `rounds` tool rounds with real-sized inputs (a long
 * subagent turn: ~1000 blocks, ~800 KB), then a short reply.
 */
function hugeAgentTurn(rounds: number): Extract<DisplayEntry, { type: "ai" }> {
  const blocks: Extract<DisplayEntry, { type: "ai" }>["blocks"] = [];
  for (let round = 0; round < rounds; round++) {
    const command = `cd /work && sed -n ${round},+80p src/file-${round}.ts && git status`.padEnd(800, " #");
    blocks.push(
      { type: "thinking", text: `Looking at round ${round}. `.repeat(10) },
      { type: "tool_call", toolCallId: `toolu_${round}`, toolName: "Bash", input: { command }, summary: command },
      { type: "tool_result", toolCallId: `toolu_${round}`, toolName: "", output: "", isError: false },
    );
    if (round % 4 === 3) blocks.push({ type: "text", text: `Progress note ${round}.` });
  }
  blocks.push({ type: "text", text: "All done: the summary." });
  return { type: "ai", blocks, metadata: { startedAt: 1, endedAt: 2, model: "claude-opus-5-5", tokens: 99 } };
}

describe("Chat ranges", () => {
  const options = { chatRanges: true, elideFoldedWork: true, byteBudget: 128 * 1024,
    viewport: { rows: 60, cols: 187, folded: true, chat: true } };

  test("thousands of hidden rounds cannot crowd out the preceding messages", () => {
    const entries = [user("earlier"), ai("earlier reply"), user("current"), hugeAgentTurn(2001)];
    const page = pageDisplayHistory(entries, 100, undefined, options);
    expect(page.entries.slice(0, 3)).toEqual(entries.slice(0, 3));
    expect(page.startIndex).toBe(0);
    expect(page.startBlockIndex).toBe(0);
    expect(JSON.stringify(page.entries)).toContain("All done");
    expect(JSON.stringify(page.entries).length).toBeLessThan(1000);
    const refresh = budgetHistoryUpdatedEvent({ type: "history_updated", convId: "c", entries,
      historyStartIndex: 0, contextTokens: 0, toolOutputsIncluded: false }, 128 * 1024, true, true);
    expect(refresh.entries).toEqual(page.entries);
  });

  test("a hidden tool range counts the first part of a split reply only once", () => {
    const entry = hugeAgentTurn(1);
    entry.blocks.unshift({ type: "text", text: Array(26).fill("a line of the answer").join("\n") });
    const entries = [user("question"), entry];
    const viewport = { ...options.viewport, rows: 24, cols: 80 };
    const page = pageDisplayHistory(entries, 5, undefined, { ...options, viewport });
    const compact = page.entries.at(-1)!;
    expect(estimateChatEntryRows(compact, viewport.cols, false, false))
      .toBe(estimateChatEntryRows(entry, viewport.cols, false, false));
    expect(page.startIndex).toBe(0);
    expect(page.entries[0]).toEqual(entries[0]);
  });

  test("a notice between reply fragments preserves the same visible text as the whole turn", () => {
    const text = (length: number) => ({ type: "text" as const, text: "x".repeat(length) });
    const fragment = (...blocks: Block[]): DisplayEntry => ({ type: "ai", metadata: null, blocks });
    const notice: DisplayEntry = { type: "system", text: "Retrying" };
    const round = (id: string): Block[] => {
      const command = "echo first\necho second\n".repeat(1500);
      return [
        { type: "tool_call", toolCallId: id, toolName: "Bash", input: { command }, summary: command },
        { type: "tool_result", toolCallId: id, toolName: "", output: "", isError: false },
      ];
    };
    const visibleSplitText = (entries: DisplayEntry[]) => {
      const blocks = entries.flatMap(entry => entry.type === "ai" ? entry.blocks : []);
      return splitReplyReveal(blocks).filter(i => blocks[i]!.type === "text").map(i => blocks[i]);
    };
    const cases: [DisplayEntry, DisplayEntry, Block[]][] = [
      // Neither fragment meets the split-reply threshold on its own.
      [fragment(text(150)), fragment(text(130), ...round("b"), text(5)), [text(150), text(130)]],
      // The short progress note keeps an earlier long update out of the answer.
      [fragment(text(240), ...round("a")), fragment(text(4), ...round("b"), text(5)), []],
    ];
    for (const [before, after, visible] of cases) {
      const entries = [user("question"), before, notice, after];
      expect(visibleSplitText(entries)).toEqual(visible);
      const page = pageDisplayHistory(entries, 5, undefined, options);
      expect(visibleSplitText(page.entries)).toEqual(visible);
      const folded = entries.map((entry, index) => entry.type !== "ai" ? entry : {
        ...entry, blocks: buildParts(entry.blocks, index).flatMap(part => JSON.parse(part.fold) as Block[]),
      });
      expect(pageDisplayHistory(folded, 5, undefined, options)).toEqual(page);
      const refresh = budgetHistoryUpdatedEvent({ type: "history_updated", convId: "c", entries,
        historyStartIndex: 0, contextTokens: 0, toolOutputsIncluded: false }, 128 * 1024, true, true);
      expect(refresh.entries).toEqual(page.entries);
      for (const [index, entry] of entries.entries()) {
        if (entry.type !== "ai") continue;
        const parts = buildParts(entry.blocks, index);
        const full = parts.flatMap(part => unpackBlocks(JSON.parse(part.full)));
        const compact = page.entries[index]!;
        if (compact.type !== "ai") throw new Error("missing fragment");
        const restored = compact.blocks.flatMap(block => {
          if (block.type !== "thinking" || !block.elided) return [block];
          expect(block.elided.entry).toBe(index);
          return full.slice(block.elided.block, block.elided.end);
        });
        expect(JSON.stringify(restored)).toBe(JSON.stringify(entry.blocks));
      }
    }
  });

  test("a split reply and its attachment survive while quiet work waits for Ctrl+O", () => {
    const entry = hugeAgentTurn(1);
    const text = { type: "text" as const, text: "first paragraph ".repeat(150) };
    entry.blocks.unshift(text);
    const result = entry.blocks[3]!;
    if (result.type !== "tool_result") throw new Error("missing result");
    result.images = [{ id: "image", mediaType: "image/png", sizeBytes: 10, width: 80, height: 60 }];
    const quiet = hugeAgentTurn(1);
    quiet.metadata!.ownerReply = false;
    const page = pageDisplayHistory([user("one"), entry, user("two"), quiet], 5, undefined, options);
    const reply = page.entries[1]!;
    if (reply.type !== "ai") throw new Error("missing reply");
    expect(reply.blocks).toEqual([text, { type: "thinking", text: "", elided: { entry: 1, block: 1, end: 3, tool: true } },
      result, entry.blocks.at(-1)!]);
    expect(page.entries[3]).toMatchObject({ blocks: [{ type: "thinking", elided: { entry: 3, block: 0, end: 4 } }] });
  });

  test.each([true, false])("a failed send cannot hide an earlier or later message reusing its call ID (failed first: %s)", firstFailed => {
    const round = (isError: boolean) => [
      { type: "tool_call" as const, toolCallId: "call_0", toolName: "exo", summary: "",
        input: { message: { conversation: "parent", text: isError ? "failed" : "delivered" } } },
      { type: "tool_result" as const, toolCallId: "call_0", toolName: "exo", output: "", isError },
    ] as const;
    const entry: DisplayEntry = { type: "ai", metadata: null, blocks: [...round(firstFailed), ...round(!firstFailed)] };
    const shown = pageDisplayHistory([user("go"), entry], 5, undefined, options).entries[1]!;
    if (shown.type !== "ai") throw new Error("missing turn");
    expect(shown.blocks.filter(block => block.type === "tool_call")).toEqual([round(false)[0]]);
  });

  test("a reminder between a failed send and its result does not make the message look delivered", () => {
    const call = { type: "tool_call" as const, toolCallId: "s", toolName: "exo", summary: "",
      input: { message: { conversation: "parent", text: "never arrived" } } };
    const entries: DisplayEntry[] = [
      user("go"),
      { type: "ai", metadata: null, blocks: [call] },
      { type: "system", text: "reminder" },
      { type: "ai", metadata: null, blocks: [{ type: "tool_result", toolCallId: "s", toolName: "exo", output: "", isError: true }] },
    ];
    const page = pageDisplayHistory(entries, 5, undefined, options);
    const blocks = page.entries.flatMap(e => e.type === "ai" ? e.blocks : []);
    const { failed } = trackToolCalls(blocks);
    expect(blocks.filter(block => block.type === "tool_call" && !failed.has(block))).toEqual([]);
  });

  test("a split error from another tool cannot undo a delivered message with the same id", () => {
    const sent = { type: "tool_call" as const, toolCallId: "s", toolName: "exo", summary: "",
      input: { message: { conversation: "parent", text: "delivered" } } };
    const entries: DisplayEntry[] = [
      user("go"),
      { type: "ai", metadata: null, blocks: [
        sent, { type: "tool_result", toolCallId: "s", toolName: "exo", output: "", isError: false },
        { type: "tool_call", toolCallId: "s", toolName: "bash", input: { command: "bulky command" }, summary: "ls" },
      ] },
      { type: "system", text: "reminder" },
      { type: "ai", metadata: null, blocks: [{ type: "tool_result", toolCallId: "s", toolName: "", output: "", isError: true }] },
    ];
    const page = pageDisplayHistory(entries, 5, undefined, options);
    const blocks = page.entries.flatMap(e => e.type === "ai" ? e.blocks : []);
    const { failed } = trackToolCalls(blocks);
    expect(blocks.filter(block => block.type === "tool_call" && block.toolName === "exo" && !failed.has(block))).toEqual([sent]);
    expect(JSON.stringify(page)).not.toContain("bulky command");
  });

  test("an exo message the turn sent stays whole for the agent chat; a failed one and other calls fold", () => {
    const send = (id: string, text: string) => ({ type: "tool_call" as const, toolCallId: id, toolName: "exo", input: { message: { conversation: "parent", text } }, summary: "", sentAt: 5 });
    const entry: DisplayEntry = { type: "ai", metadata: { startedAt: 1, endedAt: 9, model: "gpt-6-astra", tokens: 1, ownerReply: false }, blocks: [
      { type: "tool_call", toolCallId: "b1", toolName: "Bash", input: { command: "ls" }, summary: "ls" },
      { type: "tool_result", toolCallId: "b1", toolName: "", output: "", isError: false },
      send("e1", "Done: three commits."),
      { type: "tool_result", toolCallId: "e1", toolName: "", output: "", isError: false },
      send("e2", "Never arrived."),
      { type: "tool_result", toolCallId: "e2", toolName: "", output: "", isError: true },
      { type: "text", text: "Reported." },
    ] };
    const page = pageDisplayHistory([user("go"), entry], 5, undefined, options);
    const shown = page.entries[1]!;
    if (shown.type !== "ai") throw new Error("missing turn");
    expect(shown.blocks).toEqual([
      { type: "thinking", text: "", elided: { entry: 1, block: 0, end: 2, tool: true } },
      send("e1", "Done: three commits."),
      { type: "thinking", text: "", elided: { entry: 1, block: 3, end: 7, tool: true } },
    ]);
  });
});

describe("folded-work elision", () => {
  test("empties the tool calls and thinking before the last tool call, with where they live", () => {
    const entry = agentTurn(3);
    const elided = elideFoldedWork(entry, 7, true);
    if (elided.type !== "ai" || entry.type !== "ai") throw new Error("not ai");
    expect(elided.blocks.map(block => ("elided" in block ? block.elided : null))).toEqual([
      { entry: 7, block: 0 }, { entry: 7, block: 1 }, null,
      { entry: 7, block: 3 }, { entry: 7, block: 4 }, null,
      // The last round's thinking goes too; its call (the live turn's newest step), result and the reply stay.
      { entry: 7, block: 6 }, null, null, null,
    ]);
    expect(elided.blocks[1]).toEqual({ type: "tool_call", toolCallId: "call-0", toolName: "Bash", input: {}, summary: "", elided: { entry: 7, block: 1 } });
    expect(elided.blocks[0]).toEqual({ type: "thinking", text: "", elided: { entry: 7, block: 0 } });
    expect(elided.blocks.slice(7)).toEqual(entry.blocks.slice(7));
    expect(entry.blocks[1]).toMatchObject({ summary: "ls" });

    // No turn shows it as its newest step: the last call goes as well.
    const finished = elideFoldedWork(entry, 7, false);
    if (finished.type !== "ai") throw new Error("not ai");
    expect(finished.blocks[7]).toEqual({ type: "tool_call", toolCallId: "call-2", toolName: "Bash", input: {}, summary: "", elided: { entry: 7, block: 7 } });
    expect(finished.blocks.slice(8)).toEqual(entry.blocks.slice(8));
  });

  test("a long first part keeps its call even when the text after it is longer", () => {
    const answer = "Yes, one line is worth it, and here is why it changes the habit. ".repeat(12).trim();
    const entry: DisplayEntry = { type: "ai", metadata: null, blocks: [
      { type: "thinking", text: "Weigh it." },
      { type: "text", text: answer },
      { type: "tool_call", toolCallId: "call-0", toolName: "exo", input: { subagent: "audit" }, summary: "subagent DECISIONAUDIT" },
      { type: "tool_result", toolCallId: "call-0", toolName: "exo", output: "", isError: false },
      { type: "text", text: "The audit is running; this is what it checks and what it produces for you. ".repeat(13).trim() },
    ] };
    const elided = elideFoldedWork(entry, 4, false);
    if (elided.type !== "ai" || entry.type !== "ai") throw new Error("not ai");
    expect(elided.blocks[2]).toBe(entry.blocks[2]);
    expect(elided.blocks[1]).toBe(entry.blocks[1]);
    expect(elided.blocks[0]).toMatchObject({ text: "", elided: { entry: 4, block: 0 } });
  });

  test("a reply split by its last tool call keeps that call: the folded view shows it", () => {
    const answer = "Yes, it's a straightforward bug fix. ".repeat(8).trim();
    const entry: DisplayEntry = { type: "ai", metadata: null, blocks: [
      { type: "thinking", text: "Look first." },
      { type: "tool_call", toolCallId: "call-0", toolName: "Bash", input: { command: "git log" }, summary: "git log" },
      { type: "tool_result", toolCallId: "call-0", toolName: "Bash", output: "", isError: false },
      { type: "text", text: answer },
      { type: "tool_call", toolCallId: "call-1", toolName: "Write", input: { path: "scratchpad.md" }, summary: "Write scratchpad.md" },
      { type: "tool_result", toolCallId: "call-1", toolName: "Write", output: "", isError: false },
      { type: "text", text: "Scratchpad updated." },
    ] };
    const elided = elideFoldedWork(entry, 4, false);
    if (elided.type !== "ai" || entry.type !== "ai") throw new Error("not ai");
    expect(elided.blocks[4]).toBe(entry.blocks[4]);
    expect(elided.blocks[3]).toBe(entry.blocks[3]);
    expect(elided.blocks[1]).toMatchObject({ summary: "", elided: { entry: 4, block: 1 } });
    expect(elided.blocks[0]).toMatchObject({ text: "", elided: { entry: 4, block: 0 } });
  });

  test("leaves entries with nothing to elide as they are", () => {
    const prompt = user("u");
    const reply = ai("reply");
    const oneCall: DisplayEntry = { type: "ai", metadata: null, blocks: [
      { type: "text", text: "Checking." },
      { type: "tool_call", toolCallId: "call-0", toolName: "Bash", input: { command: "ls" }, summary: "ls" },
      { type: "tool_result", toolCallId: "call-0", toolName: "Bash", output: "", isError: false },
      { type: "text", text: "Done." },
    ] };
    for (const entry of [prompt, reply, oneCall]) expect(elideFoldedWork(entry, 3, true)).toBe(entry);
    for (const entry of [prompt, reply]) expect(elideFoldedWork(entry, 3, false)).toBe(entry);
  });

  test("keeps last tool calls only where a running turn may show one", () => {
    const entries: DisplayEntry[] = [user("u0"), agentTurn(3), user("u1"), agentTurn(3), user("u2"), agentTurn(3)];
    const lastCall = (entry: DisplayEntry | undefined) => entry?.type === "ai" ? entry.blocks[7] : null;
    const kept = (page: DisplayHistoryPage) => page.entries.filter(entry => entry.type === "ai").map(entry => {
      const call = lastCall(entry);
      return call?.type === "tool_call" && !call.elided;
    });
    // Idle: only the window's newest entry keeps it (a turn resumed after a restart continues it).
    const idle = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, elideFoldedWork: true });
    expect(kept(idle)).toEqual([false, false, true]);
    const older = pageDisplayHistory(entries, 100, 4, { byteBudget: 128 * 1024, elideFoldedWork: true });
    expect(kept(older)).toEqual([false, true]);
    // A turn running: every entry keeps it, as before.
    const running = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, elideFoldedWork: true, turnRunning: true });
    expect(kept(running)).toEqual([true, true, true]);
    expect(lastCall(running.entries[1])).toEqual(lastCall(entries[1]));

    const finished = entries[3]!;
    if (finished.type !== "ai" || !finished.metadata) throw new Error("expected assistant entry");
    finished.metadata.ownerReply = false;
    const chat = pageDisplayHistory(entries, 100, undefined, {
      byteBudget: 128 * 1024, elideFoldedWork: true, turnRunning: true,
      viewport: { chat: true, folded: true, cols: 100, rows: 60 },
    });
    expect(kept(chat)).toEqual([false, false, true]);
    expect(lastCall(chat.entries[3])).toMatchObject({ elided: { entry: 3, block: 7 } });
  });

  test("a conversation that delegates opens folded with the start of its subagents' messages; its finished calls cost nothing", () => {
    // A top-level conversation whose turns are split by its subagents' messages
    // (1793172749114-og7m06): each fragment ends on a big apply_patch and shows
    // nothing folded; the messages count only the few lines shown of them.
    const patch = "*** Begin Patch\n".padEnd(20_000, "+ line\n");
    const fragment = (n: number): DisplayEntry => ({ type: "ai", metadata: null, blocks: [
      { type: "tool_call", toolCallId: `read-${n}`, toolName: "exec_command", input: { cmd: "cat x" }, summary: "cat x" },
      { type: "tool_result", toolCallId: `read-${n}`, toolName: "", output: "", isError: false },
      { type: "tool_call", toolCallId: `patch-${n}`, toolName: "apply_patch", input: { input: patch }, summary: "x.swift" },
      { type: "tool_result", toolCallId: `patch-${n}`, toolName: "", output: "", isError: false },
    ] });
    const report = (n: number): DisplayEntry => ({ type: "user", text: `Report ${n}: `.padEnd(800, "found things. "), metadata: { startedAt: n, endedAt: n, model: "m", tokens: 0, automation: { kind: "exo_send", sourceId: `child-${n % 3}` } } });
    const entries: DisplayEntry[] = [user("Build the feature.\n".repeat(20))];
    for (let n = 0; n < 40; n++) entries.push(fragment(n), report(n));
    entries.push({ type: "ai", metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1 }, blocks: [{ type: "text", text: "Committed it." }] });
    const viewport: HistoryViewport = { rows: 60, cols: 79, folded: true };
    const isOwnSubagent = (id: string) => id.startsWith("child-");

    const before = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, viewport, elideFoldedWork: true, turnRunning: true });
    expect(before.hasOlder).toBe(true);
    const after = pageDisplayHistory(entries, 100, undefined, { byteBudget: 128 * 1024, viewport, elideFoldedWork: true, isOwnSubagent });
    // 60 rows hold the reply and about 11 messages of 4 lines and a gap, not 5 of 11 rows.
    expect(after.entries.filter(entry => entry.type === "user").length).toBeGreaterThan(before.entries.filter(entry => entry.type === "user").length);
    expect(JSON.stringify(after.entries).length).toBeLessThan(128 * 1024);
  });

  test("folding considers the whole reply across a sent message before charging the opening page", () => {
    const command = "x".repeat(70_000);
    const work: DisplayEntry = { type: "ai", metadata: null, blocks: [
      { type: "text", text: "progress ".repeat(35) },
      ...Array.from({ length: 10 }, (_, i) => [
        { type: "tool_call" as const, toolCallId: String(i), toolName: "Bash", input: { command }, summary: command },
        { type: "tool_result" as const, toolCallId: String(i), toolName: "", output: "", isError: false },
      ]).flat(),
    ] };
    const open = (tail: string) => pageDisplayHistory([
      user("previous"), ai("still visible"), user("request"), work, { type: "system", text: "sent" }, ai(tail),
    ], 100, undefined, {
      viewport: { rows: 60, cols: 187, folded: true, chat: true },
      byteBudget: 128 * 1024, elideFoldedWork: true,
    });
    const page = open("answer ".repeat(70));
    expect(page.startIndex).toBe(0);
    expect(page.entries[3]).toMatchObject({ type: "ai" });
    const folded = page.entries[3];
    if (folded?.type !== "ai") throw new Error("missing work");
    expect(folded.blocks[1]).toMatchObject({ elided: { entry: 3, block: 1 } });
    expect(JSON.stringify(page.entries).length).toBeLessThan(10_000);
    // A genuine split answer still shows its calls in the folded view.
    expect(open("Done.").startBlockIndex).toBeGreaterThan(0);
  });

  test("a long Chat run split by incoming reports opens through the hidden batches to the earlier conversation", () => {
    const meta = { startedAt: 100, endedAt: 200, model: "m", tokens: 1 };
    const report: DisplayEntry = { type: "user", text: "report", metadata: {
      ...meta, startedAt: 120, automation: { kind: "exo_send", sourceId: "child" },
    } };
    const entries = [user("earlier question"), ai("earlier answer"), user("current question")];
    for (let i = 0; i < 48; i++) {
      if (i > 0) entries.push(report, report);
      entries.push({ type: "ai", metadata: meta, blocks: [
        { type: "text", text: "Progress before a batch. ".repeat(16) },
        { type: "tool_call", toolCallId: String(i), toolName: "Bash", input: { command: "x".repeat(16_000) }, summary: "call" },
        { type: "tool_result", toolCallId: String(i), toolName: "", output: "", isError: false },
      ] });
    }
    const page = pageDisplayHistory(entries, 20, undefined, {
      viewport: { rows: 60, cols: 188, folded: true, chat: true },
      byteBudget: 128 * 1024, elideFoldedWork: true, turnRunning: true,
    });
    expect(page.startIndex).toBe(0);
    expect(page.entries[1]).toEqual(entries[1]);
    expect(page.entries[3]).toMatchObject({ blocks: [{}, { elided: { entry: 3, block: 1 } }, {}] });
    expect(page.entries.at(-1)).toEqual(entries.at(-1));
    expect(JSON.stringify(page.entries).length).toBeLessThan(100_000);
  });

  test("a running Chat keeps the current step without treating a parallel batch as a finished reply", () => {
    const command = "payload".repeat(1000);
    const calls = Array.from({ length: 68 }, (_, i) => ({
      type: "tool_call" as const, toolCallId: String(i), toolName: "Bash", input: { command }, summary: command,
    }));
    const work: DisplayEntry = { type: "ai", metadata: null, blocks: [
      { type: "text", text: "Progress before a long tool batch. ".repeat(9) },
      ...calls,
      ...calls.map(({ toolCallId }) => ({ type: "tool_result" as const, toolCallId, toolName: "", output: "", isError: false })),
    ] };
    const entries: DisplayEntry[] = [
      user("earlier question"), ai("earlier reply"), user("new question"), work,
      { type: "system", text: "✗ Daemon restarted" },
    ];
    const page = pageDisplayHistory(entries, 100, undefined, {
      viewport: { rows: 24, cols: 187, folded: true, chat: true },
      byteBudget: 128 * 1024, elideFoldedWork: true, turnRunning: true,
    });
    expect(page.startIndex).toBe(0);
    expect(page.entries[1]).toEqual(entries[1]);
    const folded = page.entries[3];
    if (folded?.type !== "ai") throw new Error("missing work");
    expect(folded.blocks[1]).toMatchObject({ elided: { entry: 3, block: 1 } });
    expect(folded.blocks[68]).toEqual(calls[67]);
    expect(JSON.stringify(page.entries).length).toBeLessThan(64 * 1024);
  });

  test("hidden rounds fill the remaining byte budget without consuming visible rows", () => {
    const turn = agentTurn(200);
    const opts = { byteBudget: 8 * 1024, elideFoldedWork: true };
    const byBytes = pageDisplayHistory([turn], 1, undefined, opts);
    expect(byBytes.startBlockIndex).toBeGreaterThan(0);
    const folded = pageDisplayHistory([turn], 1, undefined, {
      ...opts, viewport: { rows: 5, cols: 80, folded: true },
    });
    expect(folded.startBlockIndex).toBe(byBytes.startBlockIndex);
  });

  test("a huge single message opens folded in one page instead of many", () => {
    const entries: DisplayEntry[] = [user("Do the big job."), hugeAgentTurn(320)];
    const byteBudget = 128 * 1024;
    const viewport: HistoryViewport = { rows: 40, cols: 160, folded: true };
    expect(JSON.stringify(entries[1]).length).toBeGreaterThan(600 * 1024);

    // Without elision a folded client pages through every round it never shows.
    const full = walkPages(entries, 100, byteBudget);
    expect(full.length).toBeGreaterThan(4);

    const open = pageDisplayHistory(entries, 100, undefined, { byteBudget, viewport, elideFoldedWork: true });
    expect(open).toMatchObject({ startIndex: 0, startBlockIndex: 0, hasOlder: false });
    expect(JSON.stringify(open.entries).length).toBeLessThan(byteBudget);
    const turn = open.entries[1];
    if (turn?.type !== "ai" || entries[1]!.type !== "ai") throw new Error("not ai");
    const source = entries[1]!.blocks;
    expect(turn.blocks).toHaveLength(source.length);
    turn.blocks.forEach((block, index) => {
      expect(block.type).toBe(source[index]!.type);
      if ("elided" in block && block.elided) expect(block.elided).toEqual({ entry: 1, block: index });
      else expect(block).toEqual(source[index]!);
    });
    // What folded history shows survives: the reply and interim text, and the newest call.
    expect(turn.blocks.at(-1)).toEqual({ type: "text", text: "All done: the summary." });
    expect(turn.blocks.filter(block => block.type === "text")).toHaveLength(source.filter(block => block.type === "text").length);
    const lastCall = source.findLastIndex(block => block.type === "tool_call");
    expect(turn.blocks[lastCall]).toEqual(source[lastCall]!);
  });

  test("elided pages still cut a message too big for the budget at round starts, with absolute references", () => {
    const entries: DisplayEntry[] = [user("Do the big job."), hugeAgentTurn(4000)];
    const pages: DisplayHistoryPage[] = [pageDisplayHistory(entries, 15, undefined, { byteBudget: 128 * 1024, elideFoldedWork: true })];
    while (pages.at(-1)!.hasOlder) {
      const newest = pages.at(-1)!;
      pages.push(pageDisplayHistory(entries, 15, newest.startIndex, { byteBudget: 128 * 1024, beforeBlockIndex: newest.startBlockIndex, elideFoldedWork: true }));
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.length).toBeLessThan(walkPages(entries, 15, 128 * 1024).length / 4);
    const joined = reassemble(pages)[1];
    if (joined?.type !== "ai") throw new Error("not ai");
    joined.blocks.forEach((block, index) => {
      if ("elided" in block && block.elided) expect(block.elided).toEqual({ entry: 1, block: index });
    });
    expect(joined.blocks).toHaveLength(entries[1]!.type === "ai" ? entries[1]!.blocks.length : 0);
  });
});

describe("buildHistoryUpdatedEvents", () => {
  test("builds a canonical refresh directly from a stored page", () => {
    const event = buildStoredHistoryUpdatedEvent({
      convId: "conv-page",
      provider: "openai",
      model: "gpt-5.4",
      effort: "medium",
      fastMode: false,
      contextTokens: 42,
      toolOutputsIncluded: false,
      pinnedEntries: [{ type: "system_instructions", text: "rules" }],
      entries: [user("u20"), ai("a20")],
      startIndex: 38,
      startBlockIndex: 0,
      startUserIndex: 19,
      endIndex: 40,
      endBlockIndex: 0,
      totalEntries: 40,
      hasOlder: true,
      source: {
        baseMtimeMs: 1,
        baseCtimeMs: 1,
        baseSize: 100,
        unwindSize: 0,
        unwindMtimeMs: 0,
        unwindHash: "none",
      },
      storedMessageCount: 40,
    });

    expect(event).toMatchObject({
      type: "history_updated",
      convId: "conv-page",
      entries: [{ type: "system_instructions", text: "rules" }, user("u20"), ai("a20")],
      historyStartIndex: 38,
      historyStartUserIndex: 19,
      historyTotalEntries: 40,
      hasOlderHistory: true,
      contextTokens: 42,
      toolOutputsIncluded: false,
      pendingAI: null,
    });
  });

  test("keeps legacy subscribers full while bounding pagination-aware subscribers", () => {
    const entries: DisplayEntry[] = [];
    for (let turn = 1; turn <= 20; turn++) entries.push(user(`u${turn}`), ai(`a${turn}`));

    const events = buildHistoryUpdatedEvents({
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: false,
      entries,
      contextTokens: 123,
      toolOutputsIncluded: false,
    });

    expect(events.legacy.entries).toHaveLength(40);
    expect(events.legacy).not.toHaveProperty("historyStartIndex");
    expect(events.paginated.entries).toHaveLength(30);
    expect(events.paginated).toMatchObject({
      historyStartIndex: 10,
      historyStartUserIndex: 5,
      historyTotalEntries: 40,
      hasOlderHistory: true,
    });
  });
});
