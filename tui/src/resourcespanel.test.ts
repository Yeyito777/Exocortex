import { describe, expect, test } from "bun:test";
import { render } from "./render";
import { createInitialState, type RenderState } from "./state";
import { cursorZone, handleMouseEvent } from "./mouse";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { handleEvent } from "./events";
import {
  closeResourcesPanel,
  formatBytes,
  formatCpu,
  handleResourcesPanelKey,
  handleResourcesPanelMouse,
  openResourcesPanel,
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

describe("breakdown card", () => {
  test("drawn above the prompt with the heaviest by CPU first, updating in place", () => {
    const state = baseState();
    openResourcesPanel(state, fakeDaemon());
    feed(state);
    const rows = frame(state);
    const rect = state.resourcesPanel!.layout!.rect;
    expect(rect.bottom).toBeLessThan(state.layout.sepAbove);
    const card = rows.slice(rect.top - 1, rect.bottom).map(row => row.slice(rect.left - 1, rect.right));
    expect(card[0]).toContain("whale");
    expect(card[1]).toMatch(/CPU\s+RAM/);
    expect(card[2]).toMatch(/▸ rf-k1695\s+38%\s+1\.5G/);
    expect(card[3]).toMatch(/▸ Backrooms creatures QA\s+17%\s+14\.5G/);
    expect(card[4]).toMatch(/ {2}Xorg\s+1\.6%\s+130M/);
    expect(card[5]).toContain("3 smaller not shown");

    feed(state, { ...BREAKDOWN, groups: [{ ...BREAKDOWN.groups[2], cpuPercent: 90 }, ...BREAKDOWN.groups.slice(0, 2)] });
    const after = frame(state);
    expect(after[rect.top + 1].slice(rect.left - 1, rect.right)).toMatch(/Xorg\s+90%/);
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
    expect(card[3]).toMatch(/java 21\s+8\.7%\s+6\.0G/);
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
  expect(formatCpu(38.4)).toBe("38%");
  expect(formatBytes(14.53 * GIB)).toBe("14.5G");
  expect(formatBytes(130 * 1024 ** 2)).toBe("130M");
  expect(formatBytes(900 * 1024)).toBe("900K");
  expect(formatBytes(120 * GIB)).toBe("120G");
});
