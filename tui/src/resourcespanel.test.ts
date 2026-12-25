import { describe, expect, test } from "bun:test";
import { render } from "./render";
import { createInitialState, type RenderState } from "./state";
import { cursorZone, handleMouseEvent } from "./mouse";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { handleEvent } from "./events";
import { centeredCard } from "./cardgeometry";
import { handleFocusedKey } from "./focus";
import type { KeyEvent } from "./input";
import {
  closeResourcesPanel,
  formatBytes,
  formatCpu,
  handleResourcesPanelKey,
  handleResourcesPanelMouse,
  keepKnownCpu,
  openResourcesPanel,
  prefetchResourcesBreakdown,
  resourcesBreakdownRouteSwitched,
  resourcesPanelReconnected,
  toggleResourcesPanel,
} from "./resourcespanel";
import type { ResourcesBreakdown } from "./protocol";
import type { DaemonActions } from "./events/types";

function captureOutput(fn: () => void): string {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    fn();
  } finally {
    process.stdout.write = write as typeof process.stdout.write;
  }
  return out;
}

const GIB = 1024 ** 3;

function baseState(cols = 140, rows = 36): RenderState {
  const state = createInitialState();
  state.cols = cols;
  state.rows = rows;
  state.sidebar.open = false;
  state.machineResources = { cpuPercent: 64, memory: { usedBytes: 20 * GIB, totalBytes: 31 * GIB }, gpuPercent: null, vram: null, sampledAt: 1 };
  return state;
}

function frame(state: RenderState): string[] {
  const screen = new TerminalScreen(state.rows, state.cols);
  screen.feed(captureOutput(() => render(state)));
  return screen.plainRows();
}

function fakeDaemon() {
  const calls: boolean[] = [];
  let n = 0;
  return {
    calls,
    resourcesBreakdown(watch: boolean) {
      calls.push(watch);
      return `resources_${++n}`;
    },
  };
}

const BREAKDOWN: ResourcesBreakdown = {
  host: "whale",
  omittedGroups: 3,
  sampledAt: 1,
  groups: [
    {
      key: "unit:rf-k1695", kind: "unit", name: "rf-k1695", cpuPercent: 38.4, memoryBytes: 1.5 * GIB, processCount: 6,
      processes: [{ pid: 11, name: "pmstrategy-1695", cpuPercent: 19.3, memoryBytes: 0.6 * GIB }, { pid: 12, name: "pmstrategy-1695", cpuPercent: 19.1, memoryBytes: 0.6 * GIB }],
    },
    {
      key: "conv:c1", kind: "conversation", name: "Backrooms creatures QA", convId: "c1", cpuPercent: 17.1, memoryBytes: 14.5 * GIB, processCount: 24,
      processes: [{ pid: 21, name: "java", cpuPercent: 8.7, memoryBytes: 6 * GIB }],
    },
    { key: "proc:Xorg", kind: "process", name: "Xorg", cpuPercent: 1.6, memoryBytes: 130 * 1024 ** 2, processCount: 1, processes: [{ pid: 31, name: "Xorg", cpuPercent: 1.6, memoryBytes: 130 * 1024 ** 2 }] },
  ],
};

function feed(state: RenderState, breakdown: ResourcesBreakdown = BREAKDOWN, reqId?: string): void {
  handleEvent({ type: "resources_breakdown", breakdown, ...(reqId ? { reqId } : {}) }, state, {} as DaemonActions);
}

const press = (col: number, row: number, button = 0) => ({ type: "mouse" as const, shift: false, meta: false, ctrl: false, col, row, button, action: "press" as const });

describe("resources block click", () => {
  test("the block is a hand and a click on it toggles the breakdown", () => {
    const state = baseState();
    const rows = frame(state);
    const rowIndex = rows.findIndex(row => row.includes("CPU:"));
    expect(rowIndex).toBeGreaterThan(0);
    const col = rows[rowIndex].indexOf("CPU:") + 1;
    const rect = state.layout.resourcesBlockRect!;
    expect(rect.top).toBe(rowIndex + 1);
    expect(col).toBeGreaterThanOrEqual(rect.left);
    expect(cursorZone(col, rowIndex + 1, state)).toBe("hand");
    let result: ReturnType<typeof handleMouseEvent> | undefined;
    captureOutput(() => { result = handleMouseEvent(press(col, rowIndex + 2), state); });
    expect(result).toEqual({ type: "toggle_resources" });
  });

  test("opening watches, closing stops watching, a reconnect watches again", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    toggleResourcesPanel(state, daemon);
    expect(state.resourcesPanel?.reqId).toBe("resources_1");
    resourcesPanelReconnected(state, daemon);
    expect(state.resourcesPanel?.reqId).toBe("resources_2");
    toggleResourcesPanel(state, daemon);
    expect(state.resourcesPanel).toBeNull();
    expect(daemon.calls).toEqual([true, true, false]);
  });
});

describe("g p", () => {
  const key = (char: string): KeyEvent => ({ type: "char", char } as KeyEvent);

  test("toggles the breakdown from prompt, history and sidebar normal mode; insert mode types it", () => {
    const prompt = createInitialState();
    handleFocusedKey({ type: "escape" }, prompt);
    expect(handleFocusedKey(key("g"), prompt)).toEqual({ type: "handled" });
    expect(handleFocusedKey(key("p"), prompt)).toEqual({ type: "toggle_resources" });
    expect(prompt.vim.pendingKeys).toBe("");

    const history = createInitialState();
    history.chatFocus = "history";
    history.vim.mode = "normal";
    handleFocusedKey(key("g"), history);
    expect(handleFocusedKey(key("p"), history)).toEqual({ type: "toggle_resources" });

    const sidebar = createInitialState();
    sidebar.sidebar.open = true;
    sidebar.panelFocus = "sidebar";
    sidebar.vim.mode = "normal";
    handleFocusedKey(key("g"), sidebar);
    expect(handleFocusedKey(key("p"), sidebar)).toEqual({ type: "toggle_resources" });

    const typing = createInitialState();
    handleFocusedKey(key("g"), typing);
    expect(handleFocusedKey(key("p"), typing)).toEqual({ type: "handled" });
    expect(typing.inputBuffer).toBe("gp");
  });

  test("closes the open card; g alone still goes to the top and a lone p does nothing", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    feed(state);
    frame(state);
    const panel = state.resourcesPanel!;
    handleResourcesPanelKey(key("G"), panel);
    expect(panel.selected).toBe("proc:Xorg");
    expect(handleResourcesPanelKey(key("p"), panel)).toEqual({ type: "handled" });
    expect(handleResourcesPanelKey(key("g"), panel)).toEqual({ type: "handled" });
    expect(panel.selected).toBe("unit:rf-k1695");
    expect(handleResourcesPanelKey(key("j"), panel)).toEqual({ type: "handled" });
    expect(handleResourcesPanelKey(key("p"), panel)).toEqual({ type: "handled" });
    handleResourcesPanelKey(key("g"), panel);
    expect(handleResourcesPanelKey(key("p"), panel)).toEqual({ type: "close" });
  });
});

describe("breakdown card", () => {
  test("centred on the screen like the Accounts screen, heaviest by CPU first, updating in place", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    feed(state);
    const rows = frame(state);
    const rect = state.resourcesPanel!.layout!.rect;
    expect(rect).toMatchObject(centeredCard(state.rows, state.cols, rect.right - rect.left + 1, rect.bottom - rect.top + 1));
    expect(Math.abs((rect.top - 1) - (state.rows - rect.bottom))).toBeLessThanOrEqual(1);
    expect(Math.abs((rect.left - 1) - (state.cols - rect.right))).toBeLessThanOrEqual(1);
    const card = rows.slice(rect.top - 1, rect.bottom).map(row => row.slice(rect.left - 1, rect.right));
    expect(card[0]).toContain("whale");
    expect(card[1]).toMatch(/avg CPU\s+RAM/);
    expect(card[2]).toMatch(/▸ rf-k1695\s+━{12}\s+38\.4%\s+1\.5G/);
    expect(card[3]).toMatch(/▸ Backrooms creatures QA\s+━{5}╸\s+17\.1%\s+14\.5G/);
    expect(card[4]).toMatch(/ {2}Xorg\s+╸\s+1\.6%\s+130M/);
    expect(card[5]).toContain("3 smaller not shown");

    feed(state, { ...BREAKDOWN, sampledAt: 6_001, groups: [{ ...BREAKDOWN.groups[2], cpuPercent: 90 }, ...BREAKDOWN.groups.slice(0, 2)] });
    const after = frame(state);
    expect(after[rect.top + 1].slice(rect.left - 1, rect.right)).toMatch(/Xorg\s+━{12}\s+45\.8%/);
  });

  test("Tab orders by RAM; Enter opens the selected group to its processes", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    feed(state);
    frame(state);
    const panel = state.resourcesPanel!;
    handleResourcesPanelKey({ type: "tab" }, panel);
    handleResourcesPanelKey({ type: "char", char: "j" }, panel);
    expect(panel.selected).toBe("conv:c1");
    handleResourcesPanelKey({ type: "enter" }, panel);
    const rows = frame(state);
    const rect = panel.layout!.rect;
    const card = rows.slice(rect.top - 1, rect.bottom).map(row => row.slice(rect.left - 1, rect.right));
    expect(card[2]).toMatch(/▾ Backrooms creatures QA/);
    expect(card[3]).toMatch(/java 21\s+━{5}\s+8\.7%\s+6\.0G/);
    expect(card[4]).toContain("+23 more");
    expect(card[5]).toMatch(/▸ rf-k1695/);
    expect(handleResourcesPanelKey({ type: "escape" }, panel)).toEqual({ type: "close" });
  });

  test("clicks: a group opens, a heading orders, outside closes", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    feed(state);
    frame(state);
    const panel = state.resourcesPanel!;
    const { rect, memoryHeading } = panel.layout!;
    const groupRow = [...panel.layout!.rows].find(([, entry]) => entry.type === "group" && entry.key === "unit:rf-k1695")![0];
    expect(cursorZone(rect.left + 4, groupRow, state)).toBe("hand");
    expect(handleResourcesPanelMouse(panel, press(rect.left + 4, groupRow))).toEqual({ type: "handled" });
    expect(panel.expanded.has("unit:rf-k1695")).toBe(true);
    handleResourcesPanelMouse(panel, press(memoryHeading.left, rect.top + 1));
    expect(panel.sort).toBe("memory");
    expect(handleResourcesPanelMouse(panel, press(rect.left - 1, rect.top))).toEqual({ type: "close" });
    const block = state.layout.resourcesBlockRect!;
    expect(handleResourcesPanelMouse(panel, press(block.left + 3, block.top))).toEqual({ type: "close" });
    expect(cursorZone(block.left + 3, block.top, state)).toBe("hand");
  });

  test("an older daemon's error says so in the card", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    openResourcesPanel(state, daemon);
    handleEvent({ type: "error", reqId: "resources_1", message: "Unknown command: resources_breakdown" }, state, {} as DaemonActions);
    expect(state.messages.length).toBe(0);
    const rows = frame(state);
    expect(rows.some(row => row.includes("Not available from this daemon"))).toBe(true);
    closeResourcesPanel(state, daemon);
    expect(daemon.calls).toEqual([true, false]);
  });
});

test("figures", () => {
  expect(formatCpu(null)).toBe("—");
  expect(formatCpu(0.01)).toBe("0%");
  expect(formatCpu(4.64)).toBe("4.6%");
  expect(formatCpu(38.4)).toBe("38.4%");
  expect(formatBytes(14.53 * GIB)).toBe("14.5G");
  expect(formatBytes(130 * 1024 ** 2)).toBe("130M");
  expect(formatBytes(900 * 1024)).toBe("900K");
  expect(formatBytes(120 * GIB)).toBe("120G");
});

const NO_CPU: ResourcesBreakdown = {
  ...BREAKDOWN,
  groups: BREAKDOWN.groups.map(group => ({ ...group, cpuPercent: null, processes: group.processes.map(process => ({ ...process, cpuPercent: null })) })),
};

/** The card's rows as drawn, cut to its rectangle. */
function card(state: RenderState): string[] {
  const rows = frame(state);
  const rect = state.resourcesPanel!.layout!.rect;
  return rows.slice(rect.top - 1, rect.bottom).map(row => row.slice(rect.left - 1, rect.right));
}

describe("opening without a wait", () => {
  test("a connect prefetches a snapshot, stopping at its first reading with CPU", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    resourcesPanelReconnected(state, daemon);
    expect(daemon.calls).toEqual([true]);
    handleEvent({ type: "resources_breakdown", reqId: "resources_1", breakdown: NO_CPU }, state, daemon as unknown as DaemonActions);
    expect(daemon.calls).toEqual([true]);
    handleEvent({ type: "resources_breakdown", breakdown: BREAKDOWN }, state, daemon as unknown as DaemonActions);
    expect(daemon.calls).toEqual([true, false]);
    expect(state.resourcesBreakdownCache.breakdown?.groups[0].cpuPercent).toBe(38.4);
  });

  test("the first frame after the click is the full card with the last rows and their CPU", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    resourcesPanelReconnected(state, daemon);
    handleEvent({ type: "resources_breakdown", breakdown: BREAKDOWN }, state, daemon as unknown as DaemonActions);
    openResourcesPanel(state, daemon);
    const first = card(state);
    expect(first[0]).toContain("whale");
    expect(first[2]).toMatch(/▸ rf-k1695\s+━{12}\s+38\.4%\s+1\.5G/);
    // The live watch's first reading has no CPU yet: the known figures stay.
    handleEvent({ type: "resources_breakdown", reqId: state.resourcesPanel!.reqId, breakdown: NO_CPU }, state, daemon as unknown as DaemonActions);
    expect(state.resourcesPanel!.breakdown!.groups.map(group => group.cpuPercent)).toEqual([38.4, 17.1, 1.6]);
    // Nothing on the card changed, so the next frame redraws none of it.
    expect(card(state).join("")).not.toContain("—");
  });

  test("the card has one size, rows or not", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    frame(state);
    const empty = state.resourcesPanel!.layout!.rect;
    feed(state);
    frame(state);
    expect(state.resourcesPanel!.layout!.rect).toEqual(empty);
    expect(empty.bottom - empty.top + 1).toBe(23);
  });

  test("a hover refreshes a stale snapshot only; an older daemon's error is quiet and final", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    const now = Date.now();
    handleEvent({ type: "resources_breakdown", breakdown: BREAKDOWN }, state, daemon as unknown as DaemonActions);
    prefetchResourcesBreakdown(state, daemon, { now: now + 1_000 });
    expect(daemon.calls).toEqual([]);
    prefetchResourcesBreakdown(state, daemon, { now: now + 6_000 });
    expect(daemon.calls).toEqual([true]);
    prefetchResourcesBreakdown(state, daemon, { now: now + 12_000 });
    expect(daemon.calls).toEqual([true]);
    handleEvent({ type: "error", reqId: "resources_1", message: "Unknown command: resources_breakdown" }, state, daemon as unknown as DaemonActions);
    expect(state.messages.length).toBe(0);
    prefetchResourcesBreakdown(state, daemon, { force: true });
    expect(daemon.calls).toEqual([true]);
    resourcesBreakdownRouteSwitched(state);
    expect(state.resourcesBreakdownCache.breakdown).toBeNull();
    prefetchResourcesBreakdown(state, daemon, { force: true });
    expect(daemon.calls).toEqual([true, true]);
  });

  test("known CPU fills only what the new reading lacks", () => {
    const merged = keepKnownCpu({ ...NO_CPU, groups: [{ ...NO_CPU.groups[0], key: "new", name: "new" }, NO_CPU.groups[1]] }, BREAKDOWN);
    expect(merged.groups.map(group => group.cpuPercent)).toEqual([null, 17.1, 38.4, 1.6]);
    expect(merged.groups[1].processes[0].cpuPercent).toBe(8.7);
    expect(keepKnownCpu(BREAKDOWN, NO_CPU)).toBe(BREAKDOWN);
    // A group only CPU kept on the list stays while the reading has no CPU at all.
    const kernel = { key: "kernel", kind: "kernel" as const, name: "kernel", cpuPercent: 4.6, memoryBytes: 0, processCount: 250, processes: [] };
    expect(keepKnownCpu(NO_CPU, { ...BREAKDOWN, groups: [...BREAKDOWN.groups, kernel] }).groups.map(group => group.key)).toContain("kernel");
  });
});

describe("stable resource rankings", () => {
  test("near ties stay put, larger changes move, RAM stays live and switching back preserves CPU order", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    const panel = state.resourcesPanel!;
    const sample = (sampledAt: number, first: number, second: number) => feed(state, {
      ...BREAKDOWN, sampledAt,
      groups: [{ ...BREAKDOWN.groups[0], cpuPercent: first }, { ...BREAKDOWN.groups[1], cpuPercent: second }],
    });
    sample(1, 6, 5);
    sample(6001, 4, 6.6);
    const tied = card(state);
    expect(tied[2]).toMatch(/rf-k1695.*5\.0%/);
    expect(tied[3]).toMatch(/Backrooms.*5\.8%/);
    handleResourcesPanelKey({ type: "tab" }, panel);
    expect(card(state)[2]).toMatch(/Backrooms.*━{12}.*14\.5G/);
    handleResourcesPanelKey({ type: "tab" }, panel);
    expect(card(state)[2]).toContain("rf-k1695");
    sample(12001, 4, 9);
    expect(card(state)[2]).toMatch(/Backrooms.*7\.4%/);
  });

  test("uneven samples blend per process and owner, only within a live watch", () => {
    const state = baseState();
    const daemon = fakeDaemon();
    feed(state);
    openResourcesPanel(state, daemon);
    feed(state, NO_CPU);
    const sample = (sampledAt: number, cpuPercent: number) => feed(state, {
      ...BREAKDOWN, sampledAt, groups: [{
        ...BREAKDOWN.groups[0], cpuPercent, memoryBytes: sampledAt,
        processes: [{ ...BREAKDOWN.groups[0].processes[0], cpuPercent: cpuPercent / 2 }],
      }],
    });
    sample(501, 20);
    expect(state.resourcesPanel!.roots[0].cpuPercent).toBe(20);
    sample(2501, 0);
    expect(state.resourcesPanel!.roots[0].cpuPercent).toBeCloseTo(20 * 2 ** (-1 / 3));
    sample(6501, 0);
    const result = state.resourcesPanel!.breakdown!.groups[0];
    expect(result.cpuPercent).toBeCloseTo(10);
    expect(result.processes[0].cpuPercent).toBeCloseTo(5);
    expect(result.memoryBytes).toBe(6501);
    expect(state.resourcesBreakdownCache.breakdown!.groups[0].cpuPercent).toBe(0);
    resourcesPanelReconnected(state, daemon);
    sample(8501, 2);
    expect(state.resourcesPanel!.roots[0].cpuPercent).toBe(2);
  });
});

describe("resource projects", () => {
  function scene() {
    const state = baseState();
    state.sidebar.folders = ["subagents", "client"].map(name => ({
      name, id: name, parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1,
    }));
    const groups = [
      ["Vimbrowser R5 · core", "a", 8, 2],
      ["Vimbrowser R5 · paint", "a", 5, 3],
      ["Vimbrowser R9 · metrics", "a", 3, 7],
      ["Vimbrowser R5 · unrelated", "b", 7, 1],
      ["graphics", undefined, 5, 2],
      ["storage", undefined, 4, 1],
    ] as const;
    state.sidebar.conversations = groups.map(([title, parentConversationId], i) => ({
      id: String(i), title, parentConversationId, folderId: parentConversationId ? "subagents" : "client",
      provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false, createdAt: 1, updatedAt: 1,
      messageCount: 1, marked: false, pinned: false, streaming: false, unread: false, sortOrder: i,
    }));
    openResourcesPanel(state, fakeDaemon());
    feed(state, {
      ...BREAKDOWN, groups: groups.map(([name, , cpuPercent, ram], i) => ({
        ...BREAKDOWN.groups[1], name, convId: String(i), key: `conv:${i}`, cpuPercent, memoryBytes: ram * GIB,
      })),
    });
    return state;
  }

  test("projects and rounds expand to tasks and processes, with a common bar scale", () => {
    const state = scene();
    const panel = state.resourcesPanel!;
    const rows = card(state);
    expect(rows[2]).toMatch(/▸ Vimbrowser\s+━{12}\s+16\.0%\s+12\.0G/);
    expect(rows[3]).toMatch(/▸ client\s+.*9\.0%\s+3\.0G/);
    expect(rows[4]).toContain("Vimbrowser R5 · unrelated");
    const { left, top } = panel.layout!.rect;
    expect(cursorZone(left + 3, top + 2, state)).toBe("hand");
    handleResourcesPanelMouse(panel, press(left + 3, top + 2));
    expect(card(state)[3]).toMatch(/▸ R5\s+━{10}\s+13\.0%/);
    handleResourcesPanelMouse(panel, press(left + 5, top + 3));
    expect(card(state)[4]).toMatch(/▸ core\s+━{6}\s+8\.0%/);
    handleResourcesPanelKey({ type: "down" }, panel);
    handleResourcesPanelKey({ type: "enter" }, panel);
    expect(card(state)[5]).toContain("java 21");
    handleResourcesPanelKey({ type: "left" }, panel);
    handleResourcesPanelKey({ type: "left" }, panel);
    handleResourcesPanelKey({ type: "left" }, panel);
    expect(card(state)[3]).toContain("▸ R5");
    handleResourcesPanelKey({ type: "tab" }, panel);
    expect(card(state)[3]).toMatch(/▸ R9\s+━{7}.*7\.0G/);
  });

  test("narrow terminals keep both figures aligned through nested rows without bars", () => {
    const state = scene();
    state.cols = 38;
    const panel = state.resourcesPanel!;
    for (const type of ["enter", "down", "enter", "down", "enter"] as const) handleResourcesPanelKey({ type }, panel);
    const rows = card(state);
    expect(rows.join("")).not.toContain("━");
    expect(rows[5]).toMatch(/java 21\s+8\.7%\s+6\.0G/);
    for (const row of rows.slice(1, -1)) expect(row.endsWith("│")).toBe(true);
  });
});
