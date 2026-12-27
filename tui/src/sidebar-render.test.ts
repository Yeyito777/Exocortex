import { describe, expect, test } from "bun:test";
import { editConversation } from "./sidebar/version";
import { insertConversation } from "./sidebar/state";
import { createSidebarState, renderSidebar } from "./sidebar";
import type { ConversationSummary } from "./messages";
import { SIDEBAR_WIDTH } from "./sidebar/layout";
import { theme, themes } from "./theme";
import { visibleLength } from "./textwidth";
import { sidebarHitTest } from "./sidebar/hit";
import { sidebarListRows } from "./sidebar/rows";
import { openSidebarSearchBar } from "./sidebarsearch";

function conversation(id: string, sortOrder: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    fastMode: false,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    messageCount: 0,
    title: id,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder,
    ...overrides,
  };
}


/** A green (unread) dot, counted or not. theme.success can equal theme.muted, so match it on the glyph. */
const greenDot = new RegExp(`${theme.success.replace(/[[\]]/g, "\\$&")}\\d*◉`);

describe("sidebar rendering", () => {
  test("a new conversation's draft marks nothing current; its placeholder title shows as pending", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [conversation("Paramount", 0), conversation("pending-id", 1, { title: "pending" }), conversation("marked-id", 2, { title: "🔥 pending" })];
    sidebar.selectedItem = { type: "conversation", id: "Paramount" };
    const draft = renderSidebar(sidebar, 12, false, null).join("\n");
    expect(draft).not.toContain("▸");
    expect(draft).toMatch(/pending/);
    // In the sidebar, or with a conversation open, the cursor is where it was.
    expect(renderSidebar(sidebar, 12, true, null).join("\n")).toContain("▸ Paramount");
    expect(renderSidebar(sidebar, 12, false, "Paramount").join("\n").replace(/\x1b\[[0-9;]*m/g, "")).toContain("▸ Paramount");
  });

  test("restart needed replaces the local update notice", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { local: "restart_needed", remote: null };
    const rows = renderSidebar(sidebar, 12, true, null);
    expect(rows).toHaveLength(12);
    expect(rows[11]).toContain("↻ Restart needed");
    expect(rows.join("")).not.toContain("Update available");
  });

  test("SSH shows Remote then Local, reserving both status lines from hit testing", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = Array.from({ length: 30 }, (_, i) => conversation(String(i), i));
    sidebar.updateStatus = { local: "none", remote: "restart_needed" };
    const rows = renderSidebar(sidebar, 12, true, null);
    expect(rows).toHaveLength(12);
    expect(rows[10]).toContain(theme.muted + " Remote: " + theme.accent + "Restart needed");
    expect(rows[11]).toContain(theme.muted + " Local: " + theme.muted + "None");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
    expect(sidebarListRows(12, sidebar)).toBe(7);
    expect(sidebarHitTest(9, 12, sidebar)).not.toBeNull();
    for (const row of [10, 11, 12]) expect(sidebarHitTest(row, 12, sidebar)).toBeNull();
    expect(renderSidebar(sidebar, 5, true, null)).toHaveLength(5);
    expect(renderSidebar(sidebar, 5, true, null).join("")).not.toContain("Remote:");
    openSidebarSearchBar(sidebar, "forward");
    expect(renderSidebar(sidebar, 12, true, null)).toHaveLength(12);
    expect(renderSidebar(sidebar, 12, true, null).join("")).not.toContain("Remote:");
  });

  test("footer separator stays muted while the straight right edge follows focus in every theme", () => {
    const sidebar = createSidebarState("navigate");
    const original = { ...theme };
    try {
      for (const palette of Object.values(themes)) {
        Object.assign(theme, palette);
        for (const remote of [null, "none", "restart_needed"] as const) {
          sidebar.updateStatus = { local: "restart_needed", remote };
          const count = remote === null ? 2 : 3;
          const focused = renderSidebar(sidebar, 12, true, null).slice(-count);
          const blurred = renderSidebar(sidebar, 12, false, null).slice(-count);
          expect(focused[0]).toContain(theme.sidebarBg + theme.borderUnfocused);
          expect(blurred[0]).toContain(theme.sidebarBg + theme.borderUnfocused);
          for (let i = 0; i < count; i++) {
            const edge = "│";
            const focusedSuffix = theme.borderFocused + edge + theme.reset;
            const blurredSuffix = theme.borderUnfocused + edge + theme.reset;
            expect(focused[i].endsWith(focusedSuffix)).toBe(true);
            expect(blurred[i].endsWith(blurredSuffix)).toBe(true);
            expect(focused[i].slice(0, -focusedSuffix.length)).toBe(blurred[i].slice(0, -blurredSuffix.length));
          }
        }
      }
    } finally { Object.assign(theme, original); }
  });

  test("None is known-current, Unknown is not current, and disabled worktrees stay hidden", () => {
    const sidebar = createSidebarState("navigate");
    for (const local of ["none", "unknown", "disabled", "checking"] as const) {
      sidebar.updateStatus = { local, remote: null };
      expect(sidebarListRows(12, sidebar)).toBe(10);
    }
    sidebar.updateStatus = { local: "disabled", remote: "disabled" };
    expect(sidebarListRows(12, sidebar)).toBe(10);
    sidebar.updateStatus = { local: "none", remote: "none" };
    expect(sidebarListRows(12, sidebar)).toBe(10);
    const currentRows = renderSidebar(sidebar, 12, true, null);
    expect(currentRows).toHaveLength(12);
    expect(currentRows.join("")).not.toContain("Remote:");
    expect(currentRows.join("")).not.toContain("Local:");
    const withoutStatus = renderSidebar({ ...sidebar, updateStatus: undefined }, 12, true, null);
    expect(currentRows).toEqual(withoutStatus);
    sidebar.updateStatus.remote = "unknown";
    expect(renderSidebar(sidebar, 12, true, null)[10]).toContain(theme.muted + " Remote: " + theme.muted + "Unknown");
  });

  test("pending checks are muted Checking, not Unknown or known-current", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { local: "checking", remote: "none" };
    expect(sidebarListRows(12, sidebar)).toBe(7);
    const rows = renderSidebar(sidebar, 12, true, null);
    expect(rows[11]).toContain(theme.muted + " Local: " + theme.muted + "Checking…");
    expect(rows.join("")).not.toContain("Unknown");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
    sidebar.updateStatus.remote = "checking";
    expect(renderSidebar(sidebar, 12, true, null)[10]).toContain(theme.muted + " Remote: " + theme.muted + "Checking…");
  });

  test("remote and local labels mirror muted statusline labels in every theme", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { remote: "restart_needed", local: "update_available" };
    const original = { ...theme };
    try {
      for (const palette of Object.values(themes)) {
        Object.assign(theme, palette);
        const rows = renderSidebar(sidebar, 12, true, null);
        expect(rows[10]).toContain(theme.sidebarBg + theme.muted + " Remote: " + theme.accent + "Restart needed");
        expect(rows[11]).toContain(theme.sidebarBg + theme.muted + " Local: " + theme.accent + "Update available");
        expect(visibleLength(rows[10])).toBe(SIDEBAR_WIDTH);
        expect(visibleLength(rows[11])).toBe(SIDEBAR_WIDTH);
      }
    } finally { Object.assign(theme, original); }
  });

  test("update notice follows the active theme accent on every render", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { local: "update_available", remote: null };
    const original = { ...theme };
    try {
      for (const palette of Object.values(themes)) {
        Object.assign(theme, palette);
        const footer = renderSidebar(sidebar, 12, true, null)[11];
        expect(footer).toContain(theme.sidebarBg + palette.accent + " ↑ Update available");
      }
    } finally {
      Object.assign(theme, original);
    }
  });

  test("update notice is anchored to the bottom and never hits overflowing entries", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { local: "update_available", remote: null };
    sidebar.conversations = Array.from({ length: 30 }, (_, i) => conversation(String(i), i));
    const rows = renderSidebar(sidebar, 12, true, null);
    expect(rows).toHaveLength(12);
    expect(rows[11]).toContain("↑ Update available");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
    expect(sidebarListRows(12, sidebar)).toBe(8);
    expect(sidebarHitTest(10, 12, sidebar)).not.toBeNull();
    expect(sidebarHitTest(11, 12, sidebar)).toBeNull();
    expect(sidebarHitTest(12, 12, sidebar)).toBeNull();
    expect(sidebarHitTest(13, 12, sidebar)).toBeNull();
    sidebar.updateStatus.local = "none";
    expect(renderSidebar(sidebar, 12, true, null).join("")).not.toContain("Update available");
    expect(sidebarListRows(12, sidebar)).toBe(10);
  });

  test("small terminals and editing bars retain their space", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.updateStatus = { local: "update_available", remote: null };
    expect(renderSidebar(sidebar, 4, true, null)).toHaveLength(4);
    expect(renderSidebar(sidebar, 4, true, null).join("")).not.toContain("Update available");
    sidebar.prompt = { purpose: "create_folder", input: "", cursorPos: 0, items: [] };
    expect(sidebarListRows(12, sidebar)).toBe(9);
    expect(renderSidebar(sidebar, 12, true, null).join("")).not.toContain("Update available");
    sidebar.prompt = null;
    openSidebarSearchBar(sidebar, "forward");
    expect(sidebarListRows(12, sidebar)).toBe(9);
    const rows = renderSidebar(sidebar, 12, true, null);
    expect(rows).toHaveLength(12);
    expect(rows.join("")).not.toContain("Update available");
  });

  test("appends the purple remote alias to the contextual sidebar title", () => {
    const sidebar = createSidebarState("navigate");

    const localHeader = renderSidebar(sidebar, 8, true, null)[0];
    const rootRemoteHeader = renderSidebar(
      sidebar,
      8,
      true,
      null,
      new Set(),
      null,
      "whale",
    )[0];

    expect(localHeader).toContain(`${theme.text}${theme.bold} Conversations`);
    expect(rootRemoteHeader).toContain(`${theme.text}${theme.bold} Conversations — ${theme.goal}whale`);
    expect(visibleLength(rootRemoteHeader)).toBe(SIDEBAR_WIDTH);

    sidebar.folders = [{ id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.currentFolderId = "work";
    const folderRemoteHeader = renderSidebar(
      sidebar,
      8,
      true,
      null,
      new Set(),
      null,
      "whale",
    )[0];

    expect(folderRemoteHeader).toContain(`${theme.text}${theme.bold} Work/ — ${theme.goal}whale`);
    expect(visibleLength(folderRemoteHeader)).toBe(SIDEBAR_WIDTH);
  });

  test("keeps visual selection marker muted on the current conversation", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [
      conversation("current", 0, { title: "Current conversation" }),
      conversation("selected", 1, { title: "Selected conversation" }),
    ];
    sidebar.selectedItem = { type: "conversation", id: "selected" };
    sidebar.selectedId = "selected";
    sidebar.selectedIndex = 1;
    sidebar.visualAnchor = { type: "conversation", id: "current" };

    const rows = renderSidebar(sidebar, 8, true, "current");
    const currentRow = rows.find(row => row.includes("Current conversation"));

    expect(currentRow).toBeDefined();
    expect(currentRow).toContain(`${theme.muted}│ ${theme.text}${theme.bold}Current conversation`);
  });

  test("paints only the visible part of a long visual delete range", () => {
    const sidebar = createSidebarState("tree");
    sidebar.conversations = Array.from({ length: 500 }, (_, i) => conversation(`c-${i}`, i));
    sidebar.scrollOffset = 490;
    sidebar.selectedId = "c-493";
    sidebar.selectedIndex = 493;
    let reads = 0;
    sidebar.selectedItem = { type: "conversation", get id() { reads++; return "c-493"; } };
    sidebar.visualAnchor = { type: "conversation", id: "c-0" };
    sidebar.pendingDeleteItem = { type: "conversation", id: "c-493" };
    const rows = renderSidebar(sidebar, 8, true, null);
    for (const row of rows.slice(2, 6)) expect(row).toContain(theme.error);
    expect(rows[2]).toContain("│ c-490");
    expect(rows[5]).toContain("▸ c-493");
    expect(rows[6]).not.toContain(theme.error);
    expect(reads).toBeLessThan(30);
    // A vanished anchor reduces the highlight to just the selected row.
    sidebar.visualAnchor = { type: "conversation", id: "gone" };
    const after = renderSidebar(sidebar, 8, true, null);
    expect(after[2]).not.toContain(theme.error);
    expect(after[5]).toContain(theme.error);
  });

  test("renders conversations with global-idle queued messages using a yellow streaming indicator", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [
      conversation("queued", 0, { title: "Queued conversation" }),
      conversation("plain", 1, { title: "Plain conversation" }),
    ];

    const rows = renderSidebar(sidebar, 8, true, null, new Set(["queued"]));
    const queuedRow = rows.find(row => row.includes("Queued conversation"));
    const plainRow = rows.find(row => row.includes("Plain conversation"));

    expect(queuedRow).toContain(`${theme.warning}◉ `);
    expect(plainRow).not.toContain("◉ ");
  });

  test("renders a locally pending direct send as streaming before the daemon summary arrives", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.conversations = [
      conversation("pending", 0, { title: "Pending send", folderId: "folder", streaming: false }),
    ];

    let rows = renderSidebar(sidebar, 8, true, "pending", new Set(), "pending");
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.accent}◉ `);

    sidebar.currentFolderId = "folder";
    rows = renderSidebar(sidebar, 8, true, "pending", new Set(), "pending");
    expect(rows.find(row => row.includes("Pending send"))).toContain(`${theme.accent}◉ `);
  });

  test("renders goal continuations with the ordinary streaming indicator", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "nested", name: "Nested", parentId: "work", createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("reviewing", 0, {
        title: "Reviewing goal",
        folderId: "nested",
        streaming: true,
      }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.accent}◉ `);

    sidebar.currentFolderId = "work";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Nested"))).toContain(`${theme.accent}◉ `);

    sidebar.currentFolderId = "nested";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Reviewing goal"))).toContain(`${theme.accent}◉ `);
  });

  test("propagates global-idle indicators to containing folders", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.conversations = [
      conversation("queued", 0, { title: "Queued conversation", folderId: "folder" }),
    ];

    const rows = renderSidebar(sidebar, 8, true, null, new Set(["queued"]));
    const folderRow = rows.find(row => row.includes("Work"));

    expect(folderRow).toContain(`${theme.warning}◉ `);
  });

  test("counts streaming conversations recursively on folder indicators", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "nested", name: "Nested", parentId: "work", createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("direct", 0, { title: "Direct", folderId: "work", streaming: true }),
      conversation("nested-stream", 1, { title: "Nested stream", folderId: "nested", streaming: true }),
      conversation("nested-idle", 2, { title: "Nested idle", folderId: "nested" }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.accent}2◉ `);

    sidebar.currentFolderId = "work";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Nested"))).toContain(`${theme.accent}◉ `);
    expect(rows.find(row => row.includes("Nested"))).not.toContain("1◉ ");
    expect(rows.find(row => row.includes("Direct"))).toContain(`${theme.accent}◉ `);
    expect(rows.find(row => row.includes("Direct"))).not.toContain("1◉ ");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
  });

  test("renders managed background task counts on conversations and containing folders", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.conversations = [
      conversation("worker", 0, { title: "Worker", folderId: "folder", backgroundTaskCount: 2 }),
      conversation("plain", 1, { title: "Plain", folderId: "folder" }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.warning}2$ `);

    sidebar.currentFolderId = "folder";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Worker"))).toContain(`${theme.warning}2$ `);
    expect(rows.find(row => row.includes("Plain"))).not.toContain("2$ ");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
  });

  test("counts Claude Code background agents as subagents rather than shell tasks", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.conversations = [conversation("lead", 0, {
      title: "Lead",
      folderId: "folder",
      backgroundTaskCount: 3,
      tasks: [
        { id: "a1", kind: "background", title: "JS engine", startedAt: 0, toolName: "Agent" },
        { id: "a2", kind: "background", title: "CSS engine", startedAt: 0, toolName: "Agent" },
        { id: "b1", kind: "background", title: "make test", startedAt: 0, toolName: "Bash" },
      ],
    })];

    let row = renderSidebar(sidebar, 8, true, null).find(candidate => candidate.includes("Work"));
    expect(row).toContain(`${theme.accent}2◆ `);
    expect(row).toContain(`${theme.warning}$ `);
    expect(row).not.toContain("3$ ");

    sidebar.currentFolderId = "folder";
    row = renderSidebar(sidebar, 8, true, null).find(candidate => candidate.includes("Lead"));
    expect(row).toContain(`${theme.accent}2◆ `);
    expect(row).toContain(`${theme.warning}$ `);
  });

  test("marks overflowing background task counts explicitly", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [conversation("worker", 0, { title: "Worker", backgroundTaskCount: 100 })];

    const rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Worker"))).toContain(`${theme.warning}99+$ `);
  });

  test("renders Chrono, subagent, and shell indicators beside the streaming indicator, mirrored at the right edge, without a goal badge", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [conversation("worker", 0, {
      title: "Worker",
      streaming: true,
      subagentCount: 2,
      backgroundTaskCount: 2,
      tasks: [
        { id: "child", kind: "subagent", title: "Child", startedAt: 0 },
        { id: "shell", kind: "background", title: "Build", startedAt: 0 },
        { id: "chrono-1", kind: "chrono", title: "Wake one", startedAt: 0, chronoMode: "wake" },
        { id: "chrono-2", kind: "chrono", title: "Sleep", startedAt: 0, chronoMode: "sleep" },
        { id: "chrono-wait", kind: "chrono", title: "Wait for shell", startedAt: 0, chronoMode: "wait" },
      ],
      goal: { objective: "Ship it", status: "active", createdAt: 0, updatedAt: 0, turns: 0 },
    })];

    const row = renderSidebar(sidebar, 8, true, null).find(candidate => candidate.includes("Worker"));
    expect(row).toContain(`${theme.accent}◉ `);
    expect(row).toContain(`${theme.accent}2◆ `);
    expect(row).toContain(`${theme.warning}2$ `);
    expect(row).toContain(`${theme.success}◷ `);
    expect(row).not.toContain(`${theme.success}2◷ `);
    expect(row).not.toContain(`${theme.tool}◆ `);
    // Right-aligned (the default), the dot is outermost: `2$ ◷ 2◆ ◉`.
    expect(row!.indexOf("2$ ")).toBeLessThan(row!.indexOf("◷ "));
    expect(row!.indexOf("◷ ")).toBeLessThan(row!.indexOf("2◆ "));
    expect(row!.indexOf("2◆ ")).toBeLessThan(row!.indexOf("◉ "));
    expect(visibleLength(row!)).toBe(SIDEBAR_WIDTH);
  });

  test("renders durable Chrono sleeps and waits with the yellow streaming indicator", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    sidebar.conversations = [
      conversation("deferred-sleep", 0, {
        title: "Deferred sleep",
        folderId: "folder",
        unread: true,
        tasks: [{ id: "chrono-long-sleep", kind: "chrono", title: "Sleep for ten minutes", startedAt: 0, dueAt: Date.now() + 10 * 60_000, chronoMode: "sleep" }],
      }),
      conversation("live-sleep", 1, {
        title: "Live sleep",
        streaming: true,
        tasks: [{ id: "chrono-short-sleep", kind: "chrono", title: "Sleep briefly", startedAt: 0, chronoMode: "sleep" }],
      }),
      conversation("waiting", 2, {
        title: "Waiting",
        folderId: "folder",
        tasks: [{ id: "chrono-wait", kind: "chrono", title: "Wait for build", startedAt: 0, chronoMode: "wait" }],
      }),
      conversation("deferred-wait", 3, {
        title: "Deferred wait",
        folderId: "folder",
        tasks: [{ id: "chrono:wait:wait-call", kind: "chrono", title: "Wait for build", startedAt: 0, chronoMode: "wait" }],
      }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    // Two children wait (the long sleep and the deferred wait): one yellow count.
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.warning}2◉ `);
    expect(rows.find(row => row.includes("Work"))).not.toMatch(greenDot);
    expect(rows.find(row => row.includes("Work"))).not.toContain("◷");
    expect(rows.find(row => row.includes("Live sleep"))).toContain(`${theme.accent}◉ `);
    expect(rows.find(row => row.includes("Live sleep"))).not.toContain("◷");

    sidebar.currentFolderId = "folder";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Deferred sleep"))).toContain(`${theme.warning}◉ `);
    expect(rows.find(row => row.includes("Deferred sleep"))).not.toContain(`${theme.success}◉ `);
    expect(rows.find(row => row.includes("Deferred sleep"))).not.toContain("◷");
    expect(rows.find(row => row.includes("Deferred wait"))).toContain(`${theme.warning}◉ `);
    expect(rows.find(row => row.includes("Deferred wait"))).not.toContain("◷");
    expect(rows.join("\n")).not.toContain("wakes in");
    expect(rows.find(row => row.includes("Waiting"))).not.toContain("◉");
    expect(rows.find(row => row.includes("Waiting"))).not.toContain("◷");
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
  });

  test("renders a streaming turn sleeping inside a long Chrono call like a durable sleep", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{ id: "folder", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 }];
    const sleep = { kind: "chrono" as const, title: "Sleeping", startedAt: 0, dueAt: 20 * 60_000 };
    sidebar.conversations = [
      conversation("inline-sleep", 0, {
        title: "Inline sleep",
        folderId: "folder",
        streaming: true,
        tasks: [{ ...sleep, id: "chrono:sleep:toolu_sleep", chronoMode: "sleep" }],
      }),
      conversation("inline-wait", 1, {
        title: "Inline wait",
        streaming: true,
        tasks: [{ ...sleep, id: "chrono:wait:toolu_wait", chronoMode: "wait" }],
      }),
      conversation("short-sleep", 2, {
        title: "Short sleep",
        streaming: true,
        tasks: [{ ...sleep, id: "chrono:sleep:toolu_short", chronoMode: "sleep", dueAt: 5 * 60_000 }],
      }),
    ];

    // The focused conversation's pendingAI is the sleeping turn, not an optimistic send.
    let rows = renderSidebar(sidebar, 8, true, "inline-sleep", new Set(), "inline-sleep");
    expect(rows.find(row => row.includes("Work"))).toContain(`${theme.warning}◉ `);
    expect(rows.find(row => row.includes("Inline wait"))).toContain(`${theme.warning}◉ `);
    expect(rows.find(row => row.includes("Short sleep"))).toContain(`${theme.accent}◉ `);

    sidebar.currentFolderId = "folder";
    rows = renderSidebar(sidebar, 8, true, "inline-sleep", new Set(), "inline-sleep");
    expect(rows.find(row => row.includes("Inline sleep"))).toContain(`${theme.warning}◉ `);
    expect(rows.find(row => row.includes("Inline sleep"))).not.toContain(`${theme.accent}◉ `);
    expect(rows.find(row => row.includes("Inline sleep"))).not.toContain("◷");
  });

  test("omits goal badges while aggregating other activity through folder trees", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "nested", name: "Nested", parentId: "work", createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("active", 0, {
        title: "Active",
        folderId: "nested",
        subagentCount: 2,
        tasks: [
          { id: "chrono-1", kind: "chrono", title: "Wake one", startedAt: 0 },
          { id: "chrono-2", kind: "chrono", title: "Wake two", startedAt: 0 },
        ],
        goal: { objective: "Active goal", status: "active", createdAt: 0, updatedAt: 0, turns: 0 },
      }),
      conversation("paused", 1, {
        title: "Paused",
        folderId: "work",
        subagentCount: 1,
        tasks: [{ id: "chrono-3", kind: "chrono", title: "Wake three", startedAt: 0 }],
        goal: { objective: "Paused goal", status: "paused", createdAt: 0, updatedAt: 0, turns: 0 },
      }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    const workRow = rows.find(row => row.includes("Work"));
    expect(workRow).toContain(`${theme.accent}3◆ `);
    expect(workRow).toContain(`${theme.success}3◷ `);
    expect(workRow).not.toContain(`${theme.tool}◆ `);

    sidebar.currentFolderId = "work";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("Nested"))).toContain(`${theme.accent}2◆ `);
    expect(rows.find(row => row.includes("Nested"))).toContain(`${theme.success}2◷ `);
    expect(rows.find(row => row.includes("Nested"))).not.toContain(`${theme.tool}◆ `);
    expect(rows.find(row => row.includes("Paused"))).toContain(`${theme.accent}◆ `);
    expect(rows.find(row => row.includes("Paused"))).toContain(`${theme.success}◷ `);
    expect(rows.find(row => row.includes("Paused"))).not.toContain(`${theme.tool}◆ `);
    expect(rows.find(row => row.includes("Paused"))).not.toContain(`${theme.tool}◇ `);
    expect(rows.every(row => visibleLength(row) === SIDEBAR_WIDTH)).toBe(true);
  });

  test("counts unread conversations in a folder tree as a green dot, with no red badge in any mode", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "nested", name: "Nested", parentId: "work", createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("read", 0, { folderId: "work" }),
      conversation("unread-direct", 1, { folderId: "work", unread: true }),
      conversation("unread-nested", 2, { folderId: "nested", unread: true }),
      conversation("unread-root", 3, { unread: true }),
    ];

    const rows = renderSidebar(sidebar, 8, true, null);
    const folderRow = rows.find(row => row.includes("Work"));

    expect(folderRow).toBeDefined();
    expect(folderRow).toContain(`${theme.success}2◉ `);
    expect(folderRow).not.toContain(theme.notificationBg);
    expect(visibleLength(folderRow!)).toBe(SIDEBAR_WIDTH);

    const beforeRow = renderSidebar(sidebar, 8, true, null, new Set(), null, null, { folders: "before", conversations: "before" })
      .find(row => row.includes("Work"));
    expect(beforeRow).toContain(`${theme.success}2◉ `);
    expect(beforeRow).not.toContain(theme.notificationBg);
    expect(visibleLength(beforeRow!)).toBe(SIDEBAR_WIDTH);
  });

  test("folder dots follow summaries edited in place between frames", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("a", 0, { folderId: "work", unread: true }),
      conversation("b", 1, { folderId: "work", unread: true }),
    ];
    const green = (count: number) => `${theme.success}${count > 1 ? count : ""}◉ `;
    const folderRow = () => renderSidebar(sidebar, 8, true, null).find(row => row.includes("Work"));

    expect(folderRow()).toContain(green(2));
    editConversation(sidebar, sidebar.conversations[0], { unread: false });
    expect(folderRow()).toContain(green(1));
    editConversation(sidebar, sidebar.conversations[1], { streaming: true });
    expect(folderRow()).toContain(`${theme.accent}◉ `);
    expect(folderRow()).not.toMatch(greenDot);
    insertConversation(sidebar, sidebar.conversations.length, conversation("c", 2, { folderId: "work", unread: true }));
    expect(folderRow()).toContain(green(1));
    // An edit that skips the bump fails the check instead of leaving a stale count.
    sidebar.conversations[2].unread = false;
    expect(() => folderRow()).toThrow(/without touchSidebar/);
  });

  test("counts a streaming unread conversation as blue, not green, on its folder", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("settled", 0, { folderId: "work", unread: true }),
      conversation("still-streaming", 1, { folderId: "work", unread: true, streaming: true }),
    ];

    const folderRow = renderSidebar(sidebar, 8, true, null).find(row => row.includes("Work"));

    expect(folderRow).toContain(`${theme.accent}◉ `);
    expect(folderRow).toContain(`${theme.success}◉ `);
    expect(folderRow).not.toContain(`${theme.success}2◉`);
  });

  test("keeps queued turn chains blue and shows their final unread state immediately", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    const queuedTurn = conversation("queued-chain", 0, { folderId: "work", unread: true, streaming: true });
    sidebar.conversations = [queuedTurn];

    let folderRow = renderSidebar(sidebar, 8, true, null).find(row => row.includes("Work"));
    expect(folderRow).toContain(`${theme.accent}◉`);
    expect(folderRow).not.toMatch(greenDot);

    const finalCompletion = { ...queuedTurn, streaming: false };
    sidebar.conversations = [finalCompletion];

    folderRow = renderSidebar(sidebar, 8, true, null).find(row => row.includes("Work"));
    expect(folderRow).toContain(`${theme.success}◉ `);
    expect(folderRow).not.toContain(theme.accent + "◉");
  });

  test("renders canonical unread state without interpreting reserved folder names", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "subagents", name: " SubAgents ", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "batch", name: "Batch", parentId: "subagents", createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
    ];
    sidebar.conversations = [
      conversation("direct-agent", 0, { folderId: "subagents", unread: true }),
      conversation("nested-agent", 1, { folderId: "batch", unread: true }),
      conversation("ordinary", 2, { unread: true }),
    ];

    let rows = renderSidebar(sidebar, 8, true, null);
    const subagentsRow = rows.find(row => row.includes("SubAgents"));
    expect(subagentsRow).toContain(`${theme.success}2◉ `);
    expect(rows.find(row => row.includes("ordinary"))).toContain(`${theme.success}◉`);

    sidebar.currentFolderId = "subagents";
    rows = renderSidebar(sidebar, 8, true, null);
    const batchRow = rows.find(row => row.includes("Batch"));
    expect(batchRow).toContain(`${theme.success}◉ `);
    expect(batchRow).not.toContain(theme.notificationBg);
    expect(rows.find(row => row.includes("direct-agent"))).toContain(`${theme.success}◉`);

    sidebar.currentFolderId = "batch";
    rows = renderSidebar(sidebar, 8, true, null);
    expect(rows.find(row => row.includes("nested-agent"))).toContain(`${theme.success}◉`);
  });

  test("renders a right-aligned mute bell instead of completion notifications", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.conversations = [conversation("muted", 0, {
      title: "Muted conversation",
      muted: true,
      notificationsMuted: true,
      unread: true,
    })];

    const row = renderSidebar(sidebar, 8, true, null).find(candidate => candidate.includes("Muted conversation"));

    expect(row).toContain("🔕");
    expect(row).not.toContain(`${theme.success}◉ `);
    expect(row).not.toContain(theme.notificationBg);
    expect(visibleLength(row!)).toBe(SIDEBAR_WIDTH);
  });

  test("shows mute bells only for explicit conversation preferences inside muted folders", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.currentFolderId = "muted-folder";
    sidebar.folders = [{
      id: "muted-folder",
      name: "Muted folder",
      parentId: null,
      createdAt: 0,
      updatedAt: 0,
      pinned: false,
      muted: true,
      sortOrder: 0,
    }];
    sidebar.conversations = [
      conversation("inherited", 0, {
        title: "Inherited preference",
        folderId: "muted-folder",
        muted: false,
        notificationsMuted: true,
        unread: true,
      }),
      conversation("explicit", 1, {
        title: "Explicit preference",
        folderId: "muted-folder",
        muted: true,
        notificationsMuted: true,
        unread: true,
      }),
    ];

    const rows = renderSidebar(sidebar, 8, true, null);
    const inheritedRow = rows.find(candidate => candidate.includes("Inherited preference"));
    const explicitRow = rows.find(candidate => candidate.includes("Explicit preference"));

    expect(inheritedRow).toBeDefined();
    expect(inheritedRow).not.toContain("🔕");
    expect(inheritedRow).not.toContain(`${theme.success}◉ `);
    expect(inheritedRow).not.toContain(theme.notificationBg);
    expect(explicitRow).toContain("🔕");
    expect(explicitRow).not.toContain(`${theme.success}◉ `);
    expect(explicitRow).not.toContain(theme.notificationBg);
  });

  test("shows nested folder mute bells only for each folder's explicit preference", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.currentFolderId = "parent";
    sidebar.folders = [
      { id: "parent", name: "Parent", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, muted: true, sortOrder: 0 },
      { id: "inherited", name: "Inherited child", parentId: "parent", createdAt: 0, updatedAt: 0, pinned: false, muted: false, sortOrder: 0 },
      { id: "explicit", name: "Explicit child", parentId: "parent", createdAt: 0, updatedAt: 0, pinned: false, muted: true, sortOrder: 1 },
    ];

    const rows = renderSidebar(sidebar, 8, true, null);
    const inheritedRow = rows.find(candidate => candidate.includes("Inherited child"));
    const explicitRow = rows.find(candidate => candidate.includes("Explicit child"));

    expect(inheritedRow).toBeDefined();
    expect(inheritedRow).not.toContain("🔕");
    expect(explicitRow).toContain("🔕");
  });

  test("muted folders hide their conversations' streaming indicators and unread badges", () => {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [{
      id: "muted-folder",
      name: "Muted folder",
      parentId: null,
      createdAt: 0,
      updatedAt: 0,
      pinned: false,
      muted: true,
      sortOrder: 0,
    }];
    sidebar.conversations = [conversation("streaming", 0, {
      folderId: "muted-folder",
      streaming: true,
      unread: true,
      notificationsMuted: true,
    })];

    const row = renderSidebar(sidebar, 8, true, null).find(candidate => candidate.includes("Muted folder"));

    expect(row).not.toContain("◉");
    expect(row).toContain("🔕");
    expect(row).not.toContain(theme.notificationBg);
    expect(visibleLength(row!)).toBe(SIDEBAR_WIDTH);
  });
});

describe("Chat view: Discord-style unread counts", () => {
  const strip = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "");
  const badge = (label: string) => `${theme.notificationBg}${theme.notificationFg} ${label} ${theme.reset}`;
  const placements = [
    { folders: "right", conversations: "right" },
    { folders: "after", conversations: "after" },
    { folders: "before", conversations: "before" },
  ] as const;

  function chatSidebar() {
    const sidebar = createSidebarState("navigate");
    sidebar.folders = [
      { id: "work", name: "Work", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 0 },
      { id: "quiet", name: "Quiet", parentId: null, createdAt: 0, updatedAt: 0, pinned: false, sortOrder: 1, muted: true },
    ];
    sidebar.conversations = [
      conversation("three", 0, { unread: true, unreadCount: 3 }),
      conversation("one", 1, { unread: true }),
      conversation("busy", 2, { streaming: true }),
      conversation("read", 3),
      conversation("muted", 4, { unread: true, unreadCount: 2, muted: true, streaming: true }),
      conversation("lots", 5, { unread: true, unreadCount: 140 }),
      conversation("in-work-a", 6, { folderId: "work", unread: true, unreadCount: 4, streaming: true }),
      conversation("in-work-b", 7, { folderId: "work", unread: true, streaming: true }),
      conversation("in-quiet", 8, { folderId: "quiet", unread: true, unreadCount: 5, streaming: true }),
      conversation("both", 9, { streaming: true, unread: true, unreadCount: 7 }),
      conversation("waiting", 10, { streaming: true, providerWaiting: true }),
    ];
    return sidebar;
  }

  test("inbox-only unread rows add no red badge to the conversation or its folder", () => {
    const sidebar = chatSidebar();
    sidebar.conversations = [
      conversation("inbox", 1, { unread: true, unreadCount: 0 }),
      conversation("nested", 2, { folderId: "work", unread: true, unreadCount: 0 }),
    ];
    const render = (chat: boolean) => renderSidebar(sidebar, 12, true, null, new Set(), null, null, placements[0], chat).join("");
    expect(render(true)).not.toContain(theme.notificationBg);
    expect(render(false)).toContain(theme.success + "◉");
  });

  for (const placement of placements) {
    test(`blue streaming dots alongside red unread counts on chats and folders (${placement.conversations})`, () => {
      const rows = renderSidebar(chatSidebar(), 20, true, null, new Set(), null, null, placement, true);
      const row = (name: string) => rows.find(r => strip(r).includes(` ${name}`))!;
      for (const r of rows) expect(visibleLength(r)).toBe(SIDEBAR_WIDTH);
      expect(row("three")).toContain(badge("3"));
      expect(row("one")).toContain(badge("1"));
      expect(row("lots")).toContain(badge("99+"));
      expect(row("busy")).toContain(theme.accent + "◉");
      expect(row("both")).toContain(theme.accent + "◉");
      expect(row("both")).toContain(badge("7"));
      expect(row("Work")).toContain(theme.accent + "2◉");
      for (const name of ["three", "read", "muted", "Quiet", "waiting"]) {
        expect(row(name)).not.toContain("◉");
      }
      expect(row("busy")).not.toContain(theme.notificationBg);
      expect(row("read")).not.toContain(theme.notificationBg);
      expect(row("muted")).not.toContain(theme.notificationBg);
      // The badge is the row's last thing, right against the border (as Discord's).
      expect(strip(row("three"))).toMatch(/ 3 │$/);
      expect(row("Work")).toContain(badge("5"));
      expect(row("Quiet")).not.toContain(theme.notificationBg);
    });
  }

  test("Messages and Work keep today's dots, with no badge", () => {
    const rows = renderSidebar(chatSidebar(), 20, true, null, new Set(), null, null, placements[0], false);
    expect(rows.join("")).not.toContain(theme.notificationBg);
    expect(rows.find(r => strip(r).includes(" three"))).toMatch(greenDot);
  });
});
