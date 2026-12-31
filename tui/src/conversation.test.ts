import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { buildMessageLines, compactionFinishedDivider, compactionSpinnerText, wordWrap } from "./conversation";
import { theme } from "./theme";
import { visibleLength } from "./textwidth";
import { createInitialState } from "./state";
import { noteImmediateQueuedDeliveries } from "./queue";
import { handleEvent } from "./events";
import { CONTEXT_COMPACTION_FINISHED_KIND, CONTEXT_COMPACTION_FINISHED_TEXT, FOLDER_AGENTS_NOTICE_KIND, createPendingAI, voiceMarker } from "./messages";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("plain word wrapping", () => {
  test("wraps by terminal columns rather than UTF-16 length", () => {
    const wrapped = wordWrap("abc 重音テト音声ライブラリー def", 14);

    expect(wrapped.lines.length).toBeGreaterThan(1);
    expect(wrapped.lines.every(line => visibleLength(line) <= 14)).toBe(true);
  });
});

describe("assistant metadata pane boundaries", () => {
  for (const source of ["history", "pending"] as const) {
    test(`constrains ${source} metadata after shrinking and restores it after growing`, () => {
      const state = createInitialState();
      const message = createPendingAI(1_000, "gpt-6-astra");
      message.blocks = [{ type: "text", text: "Done." }];
      message.metadata!.tokens = 3161;
      message.metadata!.endedAt = 290_000;
      message.metadata!.generationThroughput = { provider: "openai", model: message.metadata!.model, rates: [123.4] };
      if (source === "pending") state.pendingAI = message;
      else state.messages = [message];

      for (const diagnostics of [false, true]) {
        state.showDiagnostics = diagnostics;
        for (const width of [80, 24, 12, 80]) {
          const rendered = buildMessageLines(state, width, { showDuration: true });
          const lines = rendered.lines.filter((_, i) => rendered.lineAnchors[i].segment === "assistant_metadata");
          expect(lines).toHaveLength(1);
          expect(visibleLength(lines[0])).toBeLessThanOrEqual(width);
          if (width < 37) expect(lines[0]).toContain("…");
          else {
            expect(stripAnsi(lines[0])).toContain("GPT-6-Astra | 123.4 tokens/s | 4m 49s");
            expect(stripAnsi(lines[0]).includes("3,161 tokens")).toBe(diagnostics);
          }
        }
      }
    });
  }
});

describe("system instructions in the history", () => {
  test("render no rows: the transcript is laid out exactly as without them", () => {
    const withInstructions = createInitialState();
    withInstructions.messages.push(
      { role: "system_instructions", text: "# Context from AGENTS.md:\nFolder rules.", metadata: null },
      { role: "system_instructions", text: "Follow these rules.", metadata: null },
      { role: "user", text: "Hello", metadata: null },
    );
    const without = createInitialState();
    without.messages.push({ role: "user", text: "Hello", metadata: null });

    const rendered = buildMessageLines(withInstructions, 80);

    expect(rendered.lines).toEqual(buildMessageLines(without, 80).lines);
    expect(rendered.lines.join("\n")).not.toContain("rules");
    expect(rendered.lineAnchors[0]?.segment).toBe("user_content");
  });
});

describe("user message top margin", () => {
  function segmentsAroundUser(state: ReturnType<typeof createInitialState>, options = {}): string[] {
    const rendered = buildMessageLines(state, 80, options);
    const userIndex = rendered.lineAnchors.findIndex(anchor => anchor.segment === "user_content");
    return rendered.lineAnchors.slice(0, userIndex + 1).map(anchor => anchor.segment);
  }

  test("the opening message of the transcript has no blank row above it", () => {
    const state = createInitialState();
    state.messages.push({ role: "user", text: "Hello", metadata: null });

    expect(segmentsAroundUser(state)).toEqual(["user_content"]);
  });

  test("a paged window that opens mid-turn still separates the next user message", () => {
    const state = createInitialState();
    // The older user message that started this assistant turn is not loaded.
    const reply = createPendingAI(1_000, "gpt-6-astra");
    reply.blocks = [{ type: "text", text: "Tell me when you're satisfied." }];
    reply.metadata!.endedAt = 2_000;
    state.messages.push(reply, { role: "user", text: "Merge it.", metadata: null });

    const segments = segmentsAroundUser(state);
    expect(segments.slice(-3)).toEqual(["assistant_metadata", "user_margin_top", "user_content"]);
  });

  test("a user message after a system notice is separated even when no earlier user message is loaded", () => {
    const state = createInitialState();
    state.messages.push(
      { role: "system", text: "Goal set.", metadata: null },
      { role: "user", text: "Go", metadata: null },
    );

    expect(segmentsAroundUser(state).slice(-2)).toEqual(["user_margin_top", "user_content"]);
  });

  test("a partial render keeps the margin the full render gives", () => {
    const state = createInitialState();
    const reply = createPendingAI(1_000, "gpt-6-astra");
    reply.blocks = [{ type: "text", text: "Done." }];
    reply.metadata!.endedAt = 2_000;
    state.messages.push(reply, { role: "user", text: "Next", metadata: null });

    expect(segmentsAroundUser(state, { startMessageIndex: 1, partial: true })).toEqual(["user_margin_top", "user_content"]);
  });
});

describe("automated user-message provenance", () => {
  for (const automated of [false, true]) {
    test(`bounds ${automated ? "automated" : "regular"} queued labels at narrow widths`, () => {
      const state = createInitialState();
      // Automated queued messages only show with every turn's work (Ctrl+O).
      state.showTurnWork = true;
      state.convId = "conv-1";
      state.queuedMessages.push({
        convId: state.convId, text: "Queued message", timing: automated ? "next-turn" : "steer",
        ...(automated ? { automation: { kind: "background_task_completion" as const } } : {}),
      });
      for (const width of [80, 24, 12, 3, 1, 80]) {
        const rendered = buildMessageLines(state, width);
        const label = rendered.lines[rendered.lineAnchors.findIndex(a => a.segment === "queued_label")];
        // A queued notification's label row keeps its two-column indent, like a delivered one's.
        expect(visibleLength(label)).toBeLessThanOrEqual(automated ? Math.max(width, 3) : width);
        if (width === 80) expect(stripAnsi(label)).toContain(automated ? "queued: next turn" : "queued: steer");
        else if (automated || width < 17) expect(label).toContain("…");
      }
    });
  }

  test("queued voice messages show the audio tag before delivery timing", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.queuedMessages.push({ convId: state.convId, text: voiceMarker(crypto.randomUUID()), timing: "steer" });
    const rendered = buildMessageLines(state, 80);
    const label = rendered.lines[rendered.lineAnchors.findIndex(a => a.segment === "queued_label")];
    expect(stripAnsi(label).trim()).toBe("🎤 Audio · queued: steer");
  });

  test("labels next-turn messages consistently across providers", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.queuedMessages.push({ convId: state.convId, text: "Queued message", timing: "next-turn" });
    const label = (provider: typeof state.provider) => {
      state.provider = provider;
      const rendered = buildMessageLines(state, 80);
      return stripAnsi(rendered.lines[rendered.lineAnchors.findIndex(a => a.segment === "queued_label")]);
    };
    expect(label("anthropic")).toContain("queued: next turn");
    expect(label("openai")).toContain("queued: next turn");
  });

  test("input the daemon delivers at once, because the turn sleeps in Chrono, shows as sent until its echo", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const sleeping = { id: "chrono:sleep:toolu_1", kind: "chrono", title: "Sleeping", startedAt: 0, dueAt: 60_000, chronoMode: "sleep" };
    state.sidebar.conversations = [{ id: "conv-1", streaming: true, tasks: [sleeping] } as never];
    state.queuedMessages.push(
      { id: "now", convId: "conv-1", text: "look at this", timing: "steer", optimistic: true },
      { id: "next", convId: "conv-1", text: "at the boundary", timing: "next-turn", optimistic: true },
      { id: "later", convId: "conv-1", text: "after the turn", timing: "message-end", optimistic: true },
    );
    noteImmediateQueuedDeliveries(state);
    const shown = () => {
      const rendered = buildMessageLines(state, 80);
      return rendered.lineAnchors.flatMap((anchor, index) => {
        if (anchor.segment !== "queued_content" && anchor.segment !== "queued_label") return [];
        return [{ segment: anchor.segment, muted: rendered.lines[index].startsWith(theme.muted), text: stripAnsi(rendered.lines[index]).trim() }];
      });
    };
    const rows = shown();
    expect(rows.some(row => row.text.includes("look at this") && !row.muted)).toBe(true);
    expect(rows.some(row => row.text.includes("at the boundary") && row.muted)).toBe(true);
    expect(rows.some(row => row.text.includes("after the turn") && row.muted)).toBe(true);
    expect(rows.filter(row => row.segment === "queued_label").map(row => row.text)).toEqual(["queued: next turn", "queued: message end"]);

    // The sleep ends a moment before the echo arrives: it stays sent.
    state.sidebar.conversations = [{ id: "conv-1", streaming: true, tasks: [] } as never];
    handleEvent({ type: "queue_updated", messages: state.queuedMessages.map(({ optimistic: _o, ...message }) => ({ ...message, source: "daemon", createdAt: 1 })) } as never, state, {} as never);
    expect(state.deliveringQueueIds).toEqual(new Set(["now"]));
    expect(shown().filter(row => row.segment === "queued_label").map(row => row.text)).toEqual(["queued: next turn", "queued: message end"]);

    // Delivered: the entry leaves the queue and is forgotten.
    handleEvent({ type: "queue_updated", messages: state.queuedMessages.filter(message => message.id !== "now") } as never, state, {} as never);
    expect(state.deliveringQueueIds.size).toBe(0);
  });

  test("bounds a delivered notification's label by the terminal width", () => {
    const state = createInitialState();
    state.messages.push({
      role: "user", text: "Delivered message with a long tail that would otherwise wrap onto several rows",
      metadata: {
        startedAt: 1, endedAt: 1, model: state.model, tokens: 0,
        automation: { kind: "background_task_completion" },
      },
    });
    state.showTurnWork = true;
    for (const width of [120, 24, 12, 1]) {
      const rendered = buildMessageLines(state, width);
      const label = rendered.lines[rendered.lineAnchors.findIndex(a => a.segment === "automation_label")];
      expect(visibleLength(label)).toBeLessThanOrEqual(Math.max(width, 3));
    }
  });

  test("renders notifications in the automated bubble, never the owner's, with why they are there below", () => {
    const state = createInitialState();
    const human = { role: "user" as const, text: "I wrote this", metadata: null };
    const automated = {
      role: "user" as const,
      text: "[chrono wake: chrono:demo] Check the deployment and report back.",
      metadata: {
        startedAt: 2_000,
        endedAt: 2_000,
        model: state.model,
        tokens: 0,
        automation: { kind: "chrono_wake" as const, sourceId: "chrono:demo" },
      },
    };
    state.messages.push(human, automated);

    const folded = buildMessageLines(state, 100);
    const humanLine = folded.lines[folded.lineAnchors.findIndex(anchor => anchor.owner === human && anchor.segment === "user_content")];
    expect(humanLine).toContain(theme.userBg);

    for (const detail of ["messages", "showTurnWork", "showToolOutput"] as const) {
      state.showTurnWork = detail === "showTurnWork";
      state.showToolOutput = detail === "showToolOutput";
      const open = buildMessageLines(state, 100);
      const openRows = open.lineAnchors.flatMap((anchor, row) => anchor.owner === automated && !anchor.segment.includes("margin") ? [row] : []);
      expect(openRows.map(row => stripAnsi(open.lines[row]).trim())).toEqual([
        "[chrono wake: chrono:demo] Check the deployment and report back.",
        "⚙ Chrono",
      ]);
      expect(openRows.map(row => open.lineAnchors[row].segment)).toEqual(["user_content", "automation_label"]);
      expect(open.lines[openRows[0]]).toContain(theme.automatedUserBg);
    }
  });

  test("the folder agents block is hidden in the chat and shown elsewhere as automated text, never the owner's", () => {
    const text = "[info] There are other agents working in this project: {1795737888601-33vb1t: Fix the sidebar}";
    const saved = { userBg: theme.userBg, automatedUserBg: theme.automatedUserBg };
    Object.assign(theme, { userBg: "\x1b[48;2;9;13;53m", automatedUserBg: "\x1b[48;2;14;31;44m" });
    try {
      for (const first of [true, false]) {
        const state = createInitialState();
        state.convId = "c";
        state.sidebar.conversations = [{ id: "c", title: "c", ownerChat: true }] as never;
        const before = { role: "user" as const, text: "earlier", metadata: null };
        const notice = {
          role: "system" as const,
          text,
          color: theme.muted,
          metadata: { startedAt: 2_000, endedAt: 2_000, model: state.model, tokens: 0, system: true, kind: FOLDER_AGENTS_NOTICE_KIND },
        };
        const human = { role: "user" as const, text: "I wrote this", metadata: null };
        state.messages.push(...(first ? [] : [before, { role: "assistant" as const, blocks: [{ type: "text" as const, text: "ok" }], metadata: null }]), notice, human);

        const folded = buildMessageLines(state, 100);
        expect(folded.lineAnchors.some(anchor => anchor.owner === notice)).toBe(false);
        expect(folded.lines.some(line => stripAnsi(line).includes("[info]"))).toBe(false);
        const humanLine = folded.lines[folded.lineAnchors.findIndex(anchor => anchor.owner === human && anchor.segment === "user_content")];
        expect(stripAnsi(humanLine).trim()).toBe("I wrote this");

        for (const detail of ["showAllMessages", "showTurnWork", "showToolOutput"] as const) {
          state.showAllMessages = detail === "showAllMessages";
          state.showTurnWork = detail === "showTurnWork";
          state.showToolOutput = detail === "showToolOutput";
          const open = buildMessageLines(state, 120);
          const rows = open.lineAnchors.flatMap((anchor, row) => anchor.owner === notice && !anchor.segment.includes("margin") ? [row] : []);
          const shown = rows.map(row => stripAnsi(open.lines[row]).trim());
          expect([shown.slice(0, -1).join(" "), shown.at(-1)]).toEqual([text, "⚙ Agents in this folder"]);
          expect(open.lines[rows[0]]).toContain(theme.automatedUserBg);
          expect(open.lines[rows[0]]).not.toContain(theme.userBg);
          expect(open.lineAnchors[rows[0]].segment).not.toBe("user_content");
        }
      }
    } finally {
      Object.assign(theme, saved);
    }
  });

  test("combines queued automation provenance with its timing", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.convId = "conv-1";
    const queued = {
      id: "queue-1",
      convId: "conv-1",
      text: "Process the latest subscription event.",
      timing: "next-turn" as const,
      source: "daemon" as const,
      createdAt: 2_000,
      automation: { kind: "external_notification" as const, sourceId: "subscription-1" },
    };
    state.queuedMessages.push(queued);

    const rendered = buildMessageLines(state, 100);
    const contentIndex = rendered.lineAnchors.findIndex(anchor => anchor.owner === queued && anchor.segment === "queued_content");
    const labelIndex = rendered.lineAnchors.findIndex(anchor => anchor.owner === queued && anchor.segment === "queued_label");

    // In the automated bubble like a delivered notification, never the owner's.
    expect(rendered.lines[contentIndex]).toContain(theme.automatedUserBg);
    expect(stripAnsi(rendered.lines[contentIndex]).trim()).toBe("Process the latest subscription event.");
    expect(stripAnsi(rendered.lines[labelIndex]).trim()).toBe("⚙ Notification · queued: next turn");
  });
});

describe("context compaction status", () => {
  test("renders an animated Compacting status without a synthetic assistant block", () => {
    expect(compactionSpinnerText(1_000, 1_000)).toBe("⠋ Compacting...");
    expect(compactionSpinnerText(1_000, 1_080)).toBe("⠙ Compacting...");

    const state = createInitialState();
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({ type: "text", text: "Assistant work before compaction\n\n" });
    state.contextCompactionStartedAt = Date.now();
    const rendered = buildMessageLines(state, 100).lines;
    const statusLine = rendered.find((line) => line.includes("Compacting..."));
    const plain = rendered.map(stripAnsi);
    const assistantIndex = plain.findIndex((line) => line.includes("Assistant work before compaction"));
    const statusIndex = plain.findIndex((line) => line.includes("Compacting..."));

    expect(statusLine?.startsWith(`  ${theme.dim}`)).toBe(true);
    expect(statusLine?.endsWith(theme.reset)).toBe(true);
    expect(statusLine?.includes(theme.accent)).toBe(false);
    expect(statusIndex).toBeGreaterThan(assistantIndex);
    expect(plain[statusIndex - 1]).toBe("");
    expect(statusIndex).toBe(plain.length - 1);
  });

  test("renders a persisted completion marker as a half-width markdown divider", () => {
    const state = createInitialState();
    // Folded, the divider goes with the turn's work (turncollapse-gutter.test.ts); Ctrl+O shows it.
    state.showTurnWork = true;
    state.messages.push(
      {
        role: "assistant",
        blocks: [{ type: "text", text: "Assistant work before compaction" }],
        metadata: null,
      },
      {
        role: "system",
        text: CONTEXT_COMPACTION_FINISHED_TEXT,
        metadata: {
          startedAt: 2_000,
          endedAt: 2_000,
          model: state.model,
          tokens: 0,
          kind: CONTEXT_COMPACTION_FINISHED_KIND,
        },
      },
    );

    const rendered = buildMessageLines(state, 100).lines;
    const plain = rendered.map(stripAnsi);
    const dividerIndex = plain.findIndex((line) => line.includes("Compaction finished"));

    expect(rendered[dividerIndex].startsWith(`  ${theme.muted}`)).toBe(true);
    expect(plain[dividerIndex]).toBe(`  ${compactionFinishedDivider(100)}`);
    expect(visibleLength(rendered[dividerIndex])).toBe(50);
    expect(plain[dividerIndex - 1]).toBe("");
    expect(plain[dividerIndex + 1]).toBe("");
  });
});

describe("durable Chrono sleep metadata", () => {
  test("continues the committed assistant duration after the provider stream closes", () => {
    const now = Date.now();
    const state = createInitialState();
    state.convId = "conv-sleep";
    state.sidebar.conversations = [{
      id: state.convId,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Durable sleep",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{
        id: "chrono:sleep:sleep-call",
        kind: "chrono",
        title: "Sleeping",
        startedAt: now - 9_000,
        dueAt: now + 10 * 60_000,
        chronoMode: "sleep",
      }],
    }];
    state.messages.push({
      role: "assistant",
      blocks: [{
        type: "tool_call",
        toolCallId: "sleep-call",
        toolName: "chrono",
        input: { action: "sleep", duration: "10m" },
        summary: "sleep: 10m",
      }],
      metadata: {
        startedAt: now - 10_250,
        endedAt: now - 9_250,
        model: state.model,
        tokens: 12,
      },
    });

    const metadataLine = buildMessageLines(state, 100).lines.map(stripAnsi)
      .find(line => line.includes("tokens/s"));

    expect(metadataLine).toContain("10s");
    expect(metadataLine).not.toContain("1s");
  });
});

describe("older history loading status", () => {
  test("renders the animated Loading row above the loaded window", () => {
    const state = createInitialState();
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 1_000;
    state.messages.push({ role: "user", text: "recent", metadata: null });

    const rendered = buildMessageLines(state, 80);

    expect(stripAnsi(rendered.lines[0])).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
    expect(stripAnsi(rendered.lines[0])).toContain("Loading...");
    expect(rendered.lineAnchors[0]?.segment).toBe("history_loading");
  });

  test("renders the Loading row first when pinned system instructions are loaded", () => {
    const state = createInitialState();
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 1_000;
    state.messages.push(
      { role: "system_instructions", text: "Follow these rules.", metadata: null },
      { role: "user", text: "recent", metadata: null },
    );

    const rendered = buildMessageLines(state, 80);

    expect(rendered.lineAnchors[0]?.segment).toBe("history_loading");
    expect(stripAnsi(rendered.lines[0])).toContain("Loading...");
    expect(rendered.lineAnchors.some(anchor => anchor.segment === "user_content")).toBe(true);
    expect(rendered.lines.join("\n")).not.toContain("Follow these rules.");
  });
});

describe("queued message rendering", () => {
  test("groups queue display by timing priority while preserving FIFO within each bucket", () => {
    const state = {
      messages: [],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: "conv-1",
      queuedMessages: [
        { convId: "conv-1", text: "global idle first", timing: "message-end", source: "global-idle" },
        {
          convId: "conv-1",
          text: "specific idle first",
          timing: "message-end",
          source: "global-idle",
          waitTarget: { type: "conversation", convId: "dependency", label: "Dependency" },
        },
        { convId: "conv-1", text: "message end first", timing: "message-end", source: "daemon" },
        { convId: "conv-1", text: "next turn first", timing: "next-turn", source: "daemon" },
        {
          convId: "conv-1",
          text: "specific idle second",
          timing: "message-end",
          source: "global-idle",
          waitTarget: { type: "folder", folderId: "folder", label: "Folder" },
        },
        { convId: "conv-1", text: "next turn second", timing: "next-turn", source: "daemon" },
        { convId: "conv-1", text: "message end second", timing: "message-end", source: "daemon" },
        { convId: "conv-1", text: "global idle second", timing: "message-end", source: "global-idle" },
      ],
    } as any;

    const rendered = buildMessageLines(state, 80).lines.map(stripAnsi);
    const queuedTextOrder = rendered
      .filter(line => /(?:next turn|message end|specific idle|global idle) (?:first|second)/.test(line))
      .map(line => line.trim());

    expect(queuedTextOrder).toEqual([
      "next turn first",
      "next turn second",
      "message end first",
      "message end second",
      "specific idle first",
      "specific idle second",
      "global idle first",
      "global idle second",
    ]);
  });

  test("uses a distinct label for daemon-owned global idle queue entries", () => {
    const state = {
      messages: [],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: "conv-1",
      queuedMessages: [
        { convId: "conv-1", text: "wait for everyone", timing: "message-end", source: "global-idle" },
      ],
    } as any;

    const rendered = buildMessageLines(state, 80).lines.map(stripAnsi);

    expect(rendered.some(line => line.includes("queued: global idle"))).toBe(true);
    expect(rendered.some(line => line.includes("queued: message end"))).toBe(false);
  });

  test("renders queued new-conversation messages in a draft chat", () => {
    const state = {
      messages: [],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      folderInstructionsDoc: null,
      pendingQueuedDraftConvId: "reserved-conv",
      queuedMessages: [
        { convId: "reserved-conv", text: "start a fresh convo", timing: "message-end", source: "global-idle", target: "new-conversation" },
      ],
    } as any;

    const rendered = buildMessageLines(state, 80).lines.map(stripAnsi);

    expect(rendered.some(line => line.includes("start a fresh convo"))).toBe(true);
    expect(rendered.some(line => line.includes("queued: global idle"))).toBe(true);
  });

  test("does not leak queued pending-conversation messages into unrelated blank drafts", () => {
    const state = {
      messages: [],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      folderInstructionsDoc: null,
      pendingQueuedDraftConvId: null,
      queuedMessages: [
        { convId: "pending-conv", text: "belongs elsewhere", timing: "message-end", source: "global-idle", target: "new-conversation" },
      ],
    } as any;

    const rendered = buildMessageLines(state, 80).lines.map(stripAnsi);

    expect(rendered.some(line => line.includes("belongs elsewhere"))).toBe(false);
    expect(rendered.some(line => line.includes("queued: global idle"))).toBe(false);
  });

  test("anchors queued messages below a metadata-only pending assistant turn", () => {
    const state = {
      messages: [
        { role: "user", text: "start work", metadata: null },
      ],
      pendingAI: {
        role: "assistant",
        blocks: [],
        metadata: { startedAt: Date.now(), endedAt: null, tokens: 0, model: "gpt-5.4" },
      },
      pendingAICommittedIndex: null,
      suppressPendingAIMetadataStartedAt: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: "conv-1",
      queuedMessages: [
        { convId: "conv-1", text: "queued voice transcript", timing: "message-end" },
      ],
    } as any;

    const rendered = buildMessageLines(state, 80).lines.map(stripAnsi);
    const pendingMetadataIndex = rendered.findIndex(line => line.includes("tokens/s"));
    const queuedIndex = rendered.findIndex(line => line.includes("queued voice transcript"));

    expect(pendingMetadataIndex).toBeGreaterThan(-1);
    expect(queuedIndex).toBeGreaterThan(pendingMetadataIndex);
  });
});

describe("tool call rendering", () => {
  test("a reused call id marks only the failed invocation, including a result across the live boundary", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.toolRegistry = [{ name: "bash", label: "$", color: "#d19a66" }];
    const call = (summary: string) => ({ type: "tool_call" as const, toolCallId: "call_0", toolName: "bash", input: {}, summary });
    const result = (isError: boolean) => ({ type: "tool_result" as const, toolCallId: "call_0", toolName: "bash", output: "", isError });
    const commands = () => buildMessageLines(state, 120).lines.map(stripAnsi).filter(line => line.includes("$ "));
    state.messages.push(
      { role: "assistant", blocks: [call("a"), result(true), call("b"), result(false)], metadata: null },
      { role: "assistant", blocks: [call("c")], metadata: null },
    );
    expect(commands()).toEqual(["  $ a ✗", "  $ b", "  $ c"]);
    state.pendingAI = createPendingAI(1_000, state.model);
    state.pendingAI.blocks.push(result(true), call("d"), result(false));
    expect(commands()).toEqual(["  $ a ✗", "  $ b", "  $ c ✗", "  $ d"]);
    state.pendingAI.blocks[0] = result(false);
    expect(commands()).toEqual(["  $ a ✗", "  $ b", "  $ c", "  $ d"]);
  });

  test("appends a red error marker to the last line of failed tool calls while output is hidden", () => {
    const failedCall = {
      type: "tool_call" as const,
      toolCallId: "failed",
      toolName: "bash",
      input: {},
      summary: "echo first\necho failed",
    };
    const state = createInitialState();
    state.showToolOutput = false;
    state.showTurnWork = true;
    state.toolRegistry = [{ name: "bash", label: "$", color: "#d19a66" }];
    state.messages.push({
      role: "assistant",
      blocks: [
        failedCall,
        {
          type: "tool_call",
          toolCallId: "successful",
          toolName: "bash",
          input: {},
          summary: "echo success",
        },
        { type: "tool_result", toolCallId: "failed", toolName: "bash", output: "exit 1", isError: true },
        { type: "tool_result", toolCallId: "successful", toolName: "bash", output: "ok", isError: false },
      ],
      metadata: null,
    });

    const rendered = buildMessageLines(state, 120).lines;
    const plain = rendered.map(stripAnsi);

    expect(plain).toContain("  $ echo first");
    expect(plain).toContain("  echo failed ✗");
    expect(plain).toContain("  $ echo success");
    expect(plain.filter(line => line.includes("✗"))).toEqual(["  echo failed ✗"]);
    expect(rendered.find(line => stripAnsi(line).endsWith("echo failed ✗")))
      .toContain(`${theme.error}✗${theme.reset}`);
  });

  test("adds the error marker when a result arrives after the tool call was cached", () => {
    const state = createInitialState();
    state.toolRegistry = [{ name: "bash", label: "$", color: "#d19a66" }];
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({
      type: "tool_call",
      toolCallId: "late-error",
      toolName: "bash",
      input: {},
      summary: "false",
    });

    expect(buildMessageLines(state, 120).lines.map(stripAnsi)).toContain("  $ false");

    state.pendingAI.blocks.push({
      type: "tool_result",
      toolCallId: "late-error",
      toolName: "bash",
      output: "exit 1",
      isError: true,
    });

    expect(buildMessageLines(state, 120).lines.map(stripAnsi)).toContain("  $ false ✗");
  });

  test("wraps wide-character bash tool calls to the chat width", () => {
    const availableWidth = 162;
    const summary = [
      "cd /home/yeyito/Workspace/research/teto-tts/teto-tts-v3 && OTO=voicebanks/english/重音テト音声ライブラリー/重音テト英語音源/oto.ini; for a in 'E s' 'e s' 's t' 's t-' 'sT' 'st' 't -' 'E -' 'I s' 'i s' 's t' 'u' 'U -' 'n i' 'i t' 'u'; do echo --$a; grep -a \\\"=$a\\\" \\\"$OTO\\\" | head -3; done --timeout 10000",
    ].join("\n");
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary,
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, availableWidth).lines;

    expect(rendered.length).toBeGreaterThan(1);
    expect(rendered.every(line => visibleLength(line) <= availableWidth)).toBe(true);
  });

  test("line-wraps long native Exocortex tool calls without losing their tail", () => {
    const availableWidth = 52;
    const summary = `send: ${"Inspect every relevant file and report the exact behavior. ".repeat(5)}TAIL_SENTINEL --max_depth 2 --mode detach`;
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "exo",
          input: {},
          summary,
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "exo", label: "Exocortex", color: "#1d9bf0" }],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, availableWidth).lines.map(stripAnsi);

    expect(rendered.length).toBeGreaterThan(1);
    expect(rendered.every(line => visibleLength(line) <= availableWidth)).toBe(true);
    expect(rendered.some(line => line.includes("TAIL_SENTINEL"))).toBe(true);
    expect(rendered.some(line => line.includes("--max_depth 2"))).toBe(true);
    expect(rendered.some(line => line.includes("--mode detach"))).toBe(true);
    expect(rendered.every(line => !line.includes("…"))).toBe(true);
  });

  test("preserves multiline bash prelude while styling the external tool line", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: "set -euo pipefail\ncd /home/yeyito/Workspace/Exocortex/daemon\nexo status --json --timeout 120000",
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "exo", label: "Exocortex", color: "#1d9bf0" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120).lines.map(stripAnsi);

    expect(rendered).toContain("  $ set -euo pipefail");
    expect(rendered).toContain("  $ cd /home/yeyito/Workspace/Exocortex/daemon");
    expect(rendered).toContain("  Exocortex status --json --timeout 120000");
  });

  test("preserves same-line wrappers as bash before the external tool", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: "env FOO=1 command time exo ls | sed -n '1,3p' --timeout 120000",
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "exo", label: "Exocortex", color: "#1d9bf0" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120).lines.map(stripAnsi);

    expect(rendered).toContain("  $ env FOO=1 command time");
    expect(rendered).toContain("  Exocortex ls | sed -n '1,3p' --timeout 120000");
  });

  test("preserves same-line setup command before an &&-chained external tool", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: "cd /home/yeyito/Workspace/Exocortex/external-tools/exo-cli && exo --help --timeout 120000",
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "exo", label: "Exocortex", color: "#1d9bf0" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120).lines.map(stripAnsi);

    expect(rendered).toContain("  $ cd /home/yeyito/Workspace/Exocortex/external-tools/exo-cli &&");
    expect(rendered).toContain("  Exocortex --help --timeout 120000");
  });

  test("styles external tool after a cat heredoc bash prelude", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "cat > /tmp/kittenml-reply.txt <<'EOF'",
            "Hi!",
            "EOF",
            "",
            "gmail reply -f /tmp/kittenml-reply.txt 19d68e0c3d19ece3 --timeout 120000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "gmail", label: "Gmail", color: "#4ddbb7" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120).lines.map(stripAnsi);

    expect(rendered).toContain("  $ cat > /tmp/kittenml-reply.txt <<'EOF'");
    expect(rendered).toContain("    ▎ Hi!");
    expect(rendered).not.toContain("  $ Hi!");
    expect(rendered).toContain("  Gmail reply -f /tmp/kittenml-reply.txt 19d68e0c3d19ece3 --timeout 120000");
  });

  test("styles whatsapp command with a multiline quoted message body", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            'whatsapp send Mom "Hola ma, update rápido 🙏',
            '',
            'Ya nos sirvió mucho lo que mandaste por email:',
            '- ✅ la referencia bancaria de Banco General',
            'Gracias 💙"',
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "whatsapp", label: "WhatsApp", color: "#25d366" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120).lines.map(stripAnsi);

    expect(rendered).toContain('  WhatsApp send Mom "Hola ma, update rápido 🙏');
    expect(rendered).toContain('  Ya nos sirvió mucho lo que mandaste por email:');
    expect(rendered).toContain('  - ✅ la referencia bancaria de Banco General');
    expect(rendered).toContain('  Gracias 💙"');
  });

  test("styles same-line embedded external tools even without prompt prefixes", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "echo '--- MOM ---' && whatsapp messages Mom -n 20 && echo '\\n--- DAD ---' && whatsapp messages \"Aurelio Linero Archibold\" -n 20",
            "echo '--- EMAILS ---' && gmail search \"newer_than:2d (from:YESENIAB@iadb.org OR from:adobesign@adobesign.com OR IFARHU OR estado de cuenta OR carta de trabajo OR talonario OR signed OR signature requested OR Productos de Prestigio OR Aurelio)\" --limit 25",
            "ls -lt ~/Documents/UofT/proof-of-funds ~/Documents/UofT 2>/dev/null | sed -n '1,220p' --timeout 3600000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [
        { cmd: "gmail", label: "Gmail", color: "#4ddbb7" },
        { cmd: "whatsapp", label: "WhatsApp", color: "#25d366" },
      ],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ echo '--- MOM ---' &&");
    expect(rendered).toContain("  WhatsApp messages Mom -n 20 &&");
    expect(rendered).toContain("  $ echo '\\n--- DAD ---' &&");
    expect(rendered).toContain('  WhatsApp messages "Aurelio Linero Archibold" -n 20');
    expect(rendered).toContain("  $ echo '--- EMAILS ---' &&");
    expect(rendered).toContain('  Gmail search "newer_than:2d (from:YESENIAB@iadb.org OR from:adobesign@adobesign.com OR IFARHU OR estado de cuenta OR carta de trabajo OR talonario OR signed OR signature requested OR Productos de Prestigio OR Aurelio)" --limit 25');
    expect(rendered).toContain("  $ ls -lt ~/Documents/UofT/proof-of-funds ~/Documents/UofT 2>/dev/null | sed -n '1,220p' --timeout 3600000");
  });

  test("styles prompt-prefixed transcript lines with embedded external tools", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "$ echo '--- MOM ---' && whatsapp messages Mom -n 20 && echo '\\n--- DAD ---' && whatsapp messages \"Aurelio Linero Archibold\" -n 20",
            "$ echo '--- EMAILS ---' && gmail search \"newer_than:2d (from:YESENIAB@iadb.org OR from:adobesign@adobesign.com OR IFARHU OR estado de cuenta OR carta de trabajo OR talonario OR signed OR signature requested OR Productos de Prestigio OR Aurelio)\" --limit 25",
            "$ ls -lt ~/Documents/UofT/proof-of-funds ~/Documents/UofT 2>/dev/null | sed -n '1,220p'",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [
        { cmd: "gmail", label: "Gmail", color: "#4ddbb7" },
        { cmd: "whatsapp", label: "WhatsApp", color: "#25d366" },
      ],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ echo '--- MOM ---' &&");
    expect(rendered).toContain("  WhatsApp messages Mom -n 20 &&");
    expect(rendered).toContain("  $ echo '\\n--- DAD ---' &&");
    expect(rendered).toContain('  WhatsApp messages "Aurelio Linero Archibold" -n 20');
    expect(rendered).toContain("  $ echo '--- EMAILS ---' &&");
    expect(rendered).toContain('  Gmail search "newer_than:2d (from:YESENIAB@iadb.org OR from:adobesign@adobesign.com OR IFARHU OR estado de cuenta OR carta de trabajo OR talonario OR signed OR signature requested OR Productos de Prestigio OR Aurelio)" --limit 25');
    expect(rendered).toContain("  $ ls -lt ~/Documents/UofT/proof-of-funds ~/Documents/UofT 2>/dev/null | sed -n '1,220p'");
  });

  test("styles external tools after mixed prompt lines and a quote closed on the next line", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "$ echo '--- MOM ---' &&",
            "whatsapp messages Mom -n 8 &&",
            "$ echo '",
            "$ --- DAD ---' && whatsapp messages \"Aurelio Linero Archibold\" -n 8 --timeout 120000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "whatsapp", label: "WhatsApp", color: "#25d366" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ echo '--- MOM ---' &&");
    expect(rendered).toContain("  WhatsApp messages Mom -n 8 &&");
    expect(rendered).toContain("  $ echo '");
    expect(rendered).toContain("  $ --- DAD ---' &&");
    expect(rendered).toContain('  WhatsApp messages "Aurelio Linero Archibold" -n 8 --timeout 120000');
    expect(rendered).not.toContain("  $ $ echo '");
    expect(rendered).not.toContain("  $ $ --- DAD ---' && whatsapp messages \"Aurelio Linero Archibold\" -n 8 --timeout 120000");
  });

  test("keeps backslash-continued prompt-prefixed external tool args styled as the same tool", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "$ gcloud compute instances create ai-assistant-demo \\",
            "$     --zone=europe-west1-b \\",
            "$     --machine-type=e2-micro",
            "$ else",
            "$   echo \"INSTANCE_EXISTS\"",
            "$ fi",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "gcloud", label: "GCloud", color: "#4285f4" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  GCloud compute instances create ai-assistant-demo \\");
    expect(rendered).toContain("      --zone=europe-west1-b \\");
    expect(rendered).toContain("      --machine-type=e2-micro");
    expect(rendered).not.toContain("  $     --zone=europe-west1-b \\");
    expect(rendered).not.toContain("  $     --machine-type=e2-micro");
    expect(rendered).toContain("  $ else");
    expect(rendered).toContain('  $   echo "INSTANCE_EXISTS"');
    expect(rendered).toContain("  $ fi");
  });

  test("keeps split parent bash timeout, await, and background args attached to prompt-prefixed external tools", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "$ set -euo pipefail",
            "$ vm profiles",
            "$ printf '\\n' ;",
            "$ vm status windows",
            "$  --timeout 120000 --await 30",
            "$ vm status windows",
            "$  --background",
            "$ set -euo pipefail",
            "$ ps -eo pid,args | grep '[q]emu-system-x86_64' || true --timeout 120000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "vm", label: "VM", color: "#7c3aed" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ set -euo pipefail");
    expect(rendered).toContain("  VM profiles");
    expect(rendered).toContain("  $ printf '\\n' ;");
    expect(rendered).toContain("  VM status windows --timeout 120000 --await 30");
    expect(rendered).toContain("  VM status windows --background");
    expect(rendered).not.toContain("  $  --timeout 120000 --await 30");
    expect(rendered).not.toContain("  $  --background");
    expect(rendered).toContain("  $ ps -eo pid,args | grep '[q]emu-system-x86_64' || true --timeout 120000");
  });

  test("styles later external-tool lines in unprompted multiline bash transcripts", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "set -euo pipefail",
            "WID=$(xdotool search --name 'QEMU \\(exo-windows\\)' | head -n1)",
            "xdotool windowactivate --sync \"$WID\"",
            "for X in 1040 1060 1080 1100; do",
            "for Y in 530 545 560; do",
            "xdotool mousemove --window \"$WID\" --sync $X $Y click 1",
            "sleep 0.15",
            "done",
            "done",
            "sleep 4",
            "vm screenshot windows --out /home/yeyito/Workspace/virtual-machines/windows/logs/spice-driver-x11click3.png",
            "ls -l /home/yeyito/Workspace/virtual-machines/windows/logs/spice-driver-x11click3.png --timeout 240000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "vm", label: "VM", color: "#7c3aed" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ set -euo pipefail");
    expect(rendered).toContain("  $ WID=$(xdotool search --name 'QEMU \\(exo-windows\\)' | head -n1)");
    expect(rendered).toContain('  $ xdotool windowactivate --sync "$WID"');
    expect(rendered).toContain("  VM screenshot windows --out /home/yeyito/Workspace/virtual-machines/windows/logs/spice-driver-x11click3.png");
    expect(rendered).toContain("  $ ls -l /home/yeyito/Workspace/virtual-machines/windows/logs/spice-driver-x11click3.png --timeout 240000");
  });

  test("does not style external-tool names that appear inside heredoc bodies during linewise bash rendering", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "cat > /tmp/vm-script.sh <<'EOF'",
            "vm screenshot windows --out /tmp/not-a-real-call.png",
            "EOF",
            "echo before",
            "vm screenshot windows --out /tmp/real-call.png",
            "echo done",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "vm", label: "VM", color: "#7c3aed" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).not.toContain("  VM screenshot windows --out /tmp/not-a-real-call.png");
    expect(rendered).toContain("  $ cat > /tmp/vm-script.sh <<'EOF'");
    expect(rendered).toContain("    ▎ vm screenshot windows --out /tmp/not-a-real-call.png");
    expect(rendered).toContain("  $ echo before");
    expect(rendered).toContain("  VM screenshot windows --out /tmp/real-call.png");
    expect(rendered).toContain("  $ echo done");
  });

  test("keeps later bash commands separate when the first real command is an external tool", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "set -euo pipefail",
            "vm keys windows --backend host left ret",
            "sleep 4",
            "vm screenshot windows --out /tmp/vm-host-keys-test.png",
            "ls -l /tmp/vm-host-keys-test.png --timeout 240000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "vm", label: "VM", color: "#7c3aed" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ set -euo pipefail");
    expect(rendered).toContain("  VM keys windows --backend host left ret");
    expect(rendered).toContain("  $ sleep 4");
    expect(rendered).toContain("  VM screenshot windows --out /tmp/vm-host-keys-test.png");
    expect(rendered).toContain("  $ ls -l /tmp/vm-host-keys-test.png --timeout 240000");
  });

  test("attaches split parent bash timeout lines after simple external-tool matches", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "set -euo pipefail",
            "vm status windows",
            "--timeout 120000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "vm", label: "VM", color: "#7c3aed" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ set -euo pipefail");
    expect(rendered).toContain("  VM status windows --timeout 120000");
    expect(rendered).not.toContain("  --timeout 120000");
  });

  test("styles external tools after a piped multiline heredoc/subshell prelude", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_call",
          toolCallId: "1",
          toolName: "bash",
          input: {},
          summary: [
            "kill 305721 2>/dev/null || true",
            "( cat <<'EOF'",
            "You are helping identify which fictional characters best match a user, based on evidence from many prior conversations.",
            "EOF",
            "cat /tmp/exo_character_evidence.md ) | exo llm -- --model openai/gpt-5.4 --timeout 600 --timeout 720000",
          ].join("\n"),
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [{ name: "bash", label: "$", color: "#d19a66" }],
      externalToolStyles: [{ cmd: "exo", label: "Exocortex", color: "#1d9bf0" }],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 240).lines.map(stripAnsi);

    expect(rendered).toContain("  $ kill 305721 2>/dev/null || true");
    expect(rendered).toContain("  $ cat /tmp/exo_character_evidence.md ) |");
    expect(rendered).toContain("  Exocortex llm -- --model openai/gpt-5.4 --timeout 600 --timeout 720000");
  });
});

/** Rendered row without ANSI. These tests read durations, so they build with showDuration. */
function plainMetadata(text: string): string {
  return stripAnsi(text);
}

describe("assistant metadata spacing", () => {
  test("a fresh optimistic message never displays the previous message's throughput", () => {
    const state = createInitialState();
    const previous = createPendingAI(1_000, "gpt-5.4");
    previous.metadata!.endedAt = 2_000;
    previous.metadata!.tokens = 100;
    previous.metadata!.generationThroughput = { provider: "openai", model: "gpt-5.4", rates: [999] };
    previous.blocks = [{ type: "text", text: "Previous answer" }];
    state.messages = [previous];
    state.pendingAI = createPendingAI(3_000, "gpt-5.4");
    const rendered = buildMessageLines(state, 120, { showDuration: true });
    const metadataLines = rendered.lines
      .filter((_, index) => rendered.lineAnchors[index].segment === "assistant_metadata").map(plainMetadata);
    expect(metadataLines.at(-1)).toContain("0.0 tokens/s");
    expect(metadataLines.at(-1)).not.toContain("999.0 tokens/s");
  });

  test("retains aggregated token counts behind diagnostics for committed and pending turns", () => {
    for (const pending of [false, true]) {
      const state = createInitialState();
      state.showDiagnostics = true;
      const first = createPendingAI(1_000, "gpt-5.4");
      first.metadata!.endedAt = 2_000;
      first.metadata!.tokens = 10;
      first.blocks = [{ type: "text", text: "First round" }];
      const second = createPendingAI(3_000, "gpt-5.4");
      second.metadata!.endedAt = 4_000;
      second.metadata!.tokens = 20;
      second.metadata!.generationThroughput = { provider: "openai", model: "gpt-5.4", rates: [100, 200] };
      second.blocks = [{ type: "text", text: "Second round" }];
      state.messages = [first];
      if (pending) state.pendingAI = second;
      else state.messages.push(second);

      expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata))
        .toContain("  GPT-5.4 | 155.0 tokens/s | 3s | 30 tokens");
      expect(first.metadata!.tokens).toBe(10);
      expect(second.metadata!.tokens).toBe(20);
    }
  });

  test("suppresses trailing blank assistant lines before committed metadata", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "text",
          text: "Done.\n\n- Commit: 3fb9aa0\n- Message: make context pressure target dynamic at 40% of model max context\n\nPushed to:\n- origin/main\n\n",
        }],
        metadata: { startedAt: 0, endedAt: 12_000, model: "gpt-5.4", tokens: 351 },
      }],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Done.",
      "  ",
      "  - Commit: 3fb9aa0",
      "  - Message: make context pressure target dynamic at 40% of model max context",
      "  ",
      "  Pushed to:",
      "  - origin/main",
      "  GPT-5.4 | — tokens/s | 12s",
    ]);
  });

  test("suppresses trailing blank assistant lines before live metadata", () => {
    const state = {
      messages: [],
      pendingAI: {
        role: "assistant",
        blocks: [{ type: "text", text: "Streaming reply\n\n" }],
        metadata: { startedAt: 0, endedAt: 5_000, model: "gpt-5.4", tokens: 42 },
      },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Streaming reply",
      "  GPT-5.4 | — tokens/s | 5s",
    ]);
  });

  test("aggregates metadata for adjacent committed assistant messages without merging messages", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Initial progress" }],
          metadata: { startedAt: 0, endedAt: 1_000, model: "gpt-5.4", tokens: 10 },
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Final result" }],
          metadata: { startedAt: 3_600_000, endedAt: 7_200_000, model: "gpt-5.4", tokens: 25 },
        },
      ],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Initial progress",
      "  Final result",
      "  GPT-5.4 | — tokens/s | 2h 0m 0s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata).at(-1))
      .toBe("  GPT-5.4 | — tokens/s | 2h 0m 0s | 35 tokens");
  });

  test("aggregates metadata across committed assistant messages and live pending assistant", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{ type: "text", text: "Initial progress" }],
        metadata: { startedAt: 0, endedAt: 1_000, model: "gpt-5.4", tokens: 10 },
      }],
      pendingAI: {
        role: "assistant",
        blocks: [{ type: "text", text: "Still working" }],
        metadata: { startedAt: 3_600_000, endedAt: 7_200_000, model: "gpt-5.4", tokens: 25 },
      },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Initial progress",
      "  Still working",
      "  GPT-5.4 | — tokens/s | 2h 0m 0s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata).at(-1))
      .toBe("  GPT-5.4 | — tokens/s | 2h 0m 0s | 35 tokens");
  });

  test("keeps the daemon work timer independent of token aggregation and paginated history", () => {
    const state = createInitialState();
    state.messages.push(
      { role: "assistant", blocks: [{ type: "text", text: "Earlier" }],
        metadata: { startedAt: 0, endedAt: 134_000, model: "gpt-5.5", tokens: 42, workTimerStartedAt: 0 } },
      { role: "system", text: "Compaction finished", metadata: null },
      { role: "user", text: "automatic wake", metadata: {
        startedAt: 137_000, endedAt: 137_000, model: "gpt-5.5", tokens: 0,
        automation: { kind: "goal_continuation" },
      } },
      { role: "assistant", blocks: [{ type: "text", text: "Continued" }],
        metadata: { startedAt: 137_000, endedAt: 177_000, model: "gpt-5.5", tokens: 10, workTimerStartedAt: 3_000 } },
    );
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toContain("  GPT-5.5 | — tokens/s | 2m 54s");
    state.messages = state.messages.slice(-1);
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toContain("  GPT-5.5 | — tokens/s | 2m 54s");
  });

  test("aggregates goal metadata across non-contiguous assistant entries through system notices", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Early compacted goal work" }],
          metadata: { startedAt: 0, endedAt: 60 * 60_000, model: "gpt-5.5", tokens: 1000 },
        },
        { role: "system", text: "[Context warning]", color: undefined, metadata: null },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Final goal result" }],
          metadata: { startedAt: 85 * 60_000, endedAt: 90 * 60_000, model: "gpt-5.5", tokens: 250 },
        },
      ],
      pendingAI: null,
      goal: {
        objective: "read-only benchmark goal",
        status: "complete",
        createdAt: 5 * 60_000,
        updatedAt: 90 * 60_000,
        turns: 2,
      },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Early compacted goal work",
      "  GPT-5.5 | — tokens/s | 1h 0m 0s",
      "  [Context warning]",
      "  Final goal result",
      "  GPT-5.5 | — tokens/s | 1h 30m 0s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata))
      .toContain("  GPT-5.5 | — tokens/s | 1h 30m 0s | 1,250 tokens");
  });

  test("does not apply completed goal metadata to later unrelated assistant replies", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Final goal result" }],
          metadata: { startedAt: 0, endedAt: 60 * 60_000, model: "gpt-5.5", tokens: 1000 },
        },
        {
          role: "user",
          text: "new unrelated question",
          metadata: { startedAt: 3 * 60 * 60_000, endedAt: 3 * 60 * 60_000, model: "gpt-5.5", tokens: 0 },
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Unrelated reply" }],
          metadata: { startedAt: 3 * 60 * 60_000, endedAt: 3 * 60 * 60_000 + 5_000, model: "gpt-5.5", tokens: 50 },
        },
      ],
      pendingAI: null,
      goal: {
        objective: "old completed goal",
        status: "complete",
        createdAt: 0,
        updatedAt: 60 * 60_000,
        turns: 1,
      },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata);
    expect(rendered[0]).toBe("  Final goal result");
    expect(rendered[1]).toBe("  GPT-5.5 | — tokens/s | 1h 0m 0s");
    expect(rendered.some((line) => line.includes("new unrelated question"))).toBe(true);
    expect(rendered.slice(-2)).toEqual([
      "  Unrelated reply",
      "  GPT-5.5 | — tokens/s | 5s",
    ]);
    state.showDiagnostics = true;
    const diagnosticLines = buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata);
    expect(diagnosticLines[1]).toBe("  GPT-5.5 | — tokens/s | 1h 0m 0s | 1,000 tokens");
    expect(diagnosticLines.at(-1)).toBe("  GPT-5.5 | — tokens/s | 5s | 50 tokens");
  });

  test("preserves prior goal-span display after a later user message starts a new goal", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Old goal early work" }],
          metadata: { startedAt: 0, endedAt: 60 * 60_000, model: "gpt-5.5", tokens: 1000 },
        },
        { role: "system", text: "[Context warning]", color: undefined, metadata: null },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Old goal final result" }],
          metadata: { startedAt: 115 * 60_000, endedAt: 120 * 60_000, model: "gpt-5.5", tokens: 250 },
        },
        {
          role: "user",
          text: "why did you stop?",
          metadata: { startedAt: 180 * 60_000, endedAt: 180 * 60_000, model: "gpt-5.5", tokens: 0 },
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "New goal restarted" }],
          metadata: { startedAt: 180 * 60_000, endedAt: 180 * 60_000 + 5_000, model: "gpt-5.5", tokens: 50 },
        },
      ],
      pendingAI: null,
      goal: {
        objective: "new active goal that replaced the old completed goal record",
        status: "active",
        createdAt: 180 * 60_000,
        updatedAt: 180 * 60_000 + 5_000,
        turns: 1,
      },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata);
    expect(rendered).toContain("  GPT-5.5 | — tokens/s | 2h 0m 0s");
    expect(rendered.slice(-2)).toEqual([
      "  New goal restarted",
      "  GPT-5.5 | — tokens/s | 5s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata))
      .toContain("  GPT-5.5 | — tokens/s | 2h 0m 0s | 1,250 tokens");
  });

  test("ignores overbroad legacy summary metadata instead of rendering idle days", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "[Summary of turns 10–100]\nLegacy summary" }],
          metadata: { startedAt: 0, endedAt: 4 * 24 * 60 * 60_000, model: "gpt-5.5", tokens: 47_507 },
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Current work" }],
          metadata: { startedAt: 4 * 24 * 60 * 60_000 + 2 * 60_000, endedAt: 4 * 24 * 60 * 60_000 + 10 * 60_000, model: "gpt-5.5", tokens: 12_788 },
        },
      ],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  [Summary of turns 10–100]",
      "  Legacy summary",
      "  Current work",
      "  GPT-5.5 | — tokens/s | 8m 0s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata).at(-1))
      .toBe("  GPT-5.5 | — tokens/s | 8m 0s | 12,788 tokens");
  });

  test("does not aggregate assistant metadata across large idle gaps when compaction hid boundaries", () => {
    const state = {
      messages: [
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Old short reply" }],
          metadata: { startedAt: 0, endedAt: 30_000, model: "gpt-5.5", tokens: 150 },
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "Current work" }],
          metadata: { startedAt: 4 * 24 * 60 * 60_000, endedAt: 4 * 24 * 60 * 60_000 + 8 * 60_000, model: "gpt-5.5", tokens: 12_788 },
        },
      ],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata)).toEqual([
      "  Old short reply",
      "  Current work",
      "  GPT-5.5 | — tokens/s | 8m 0s",
    ]);
    state.showDiagnostics = true;
    expect(buildMessageLines(state, 120, { showDuration: true }).lines.map(plainMetadata).at(-1))
      .toBe("  GPT-5.5 | — tokens/s | 8m 0s | 12,788 tokens");
  });
});

describe("assistant finish time", () => {
  afterEach(() => setSystemTime());

  function finished(endedAt: number) {
    const state = createInitialState();
    const message = createPendingAI(endedAt - 109_000, "claude-opus-5-5");
    message.metadata!.endedAt = endedAt;
    message.blocks = [{ type: "text", text: "Done" }];
    state.messages = [message];
    return state;
  }
  const metadataRows = (state: ReturnType<typeof createInitialState>, width = 120) => {
    const built = buildMessageLines(state, width);
    return built.lines.filter((_, i) => built.lineAnchors[i].segment === "assistant_metadata").map(stripAnsi);
  };

  test("shows the finish time on committed messages only, in the TUI's local zone", () => {
    const endedAt = new Date(2026, 9, 23, 14, 3).getTime();
    setSystemTime(new Date(2026, 9, 23, 15, 0));
    const state = finished(endedAt);
    expect(metadataRows(state)).toEqual(["  Opus-5.5 | — tokens/s | 1m 49s | 2:03pm"]);
    state.clock = "24h";
    expect(metadataRows(state)).toEqual(["  Opus-5.5 | — tokens/s | 1m 49s | 14:03"]);
    state.pendingAI = createPendingAI(endedAt + 1_000, "claude-opus-5-5");
    state.pendingAI.blocks = [{ type: "text", text: "Next" }];
    expect(metadataRows(state).at(-1)).not.toMatch(/\d:\d\d(am|pm)?$/);
  });

  test("a long-open view relabels when the local day rolls over", () => {
    const endedAt = new Date(2026, 9, 23, 22, 41).getTime();
    setSystemTime(new Date(2026, 9, 23, 23, 59));
    const state = finished(endedAt);
    expect(metadataRows(state)[0]).toEndWith("| 10:41pm");
    setSystemTime(new Date(2026, 9, 24, 0, 1));
    expect(metadataRows(state)[0]).toEndWith("| yesterday 10:41pm");
    setSystemTime(new Date(2026, 9, 25, 0, 1));
    expect(metadataRows(state)[0]).toEndWith("| Oct 23 10:41pm");
  });

  test("changing the clock repaints immediately instead of reusing cached rows", () => {
    setSystemTime(new Date(2026, 9, 23, 15, 0));
    const state = finished(new Date(2026, 9, 23, 14, 3).getTime());
    expect(metadataRows(state)[0]).toEndWith("| 2:03pm");
    state.clock = "24h";
    expect(metadataRows(state)[0]).toEndWith("| 14:03");
    state.clock = "12h";
    expect(metadataRows(state)[0]).toEndWith("| 2:03pm");
  });

  test("a working message shows the live timer and adds the clock on the render where it becomes final", () => {
    setSystemTime(new Date(2026, 9, 23, 14, 3, 30));
    const state = finished(new Date(2026, 9, 23, 14, 3).getTime());
    const message = state.messages[0];
    if (message.role !== "assistant") throw new Error("expected assistant");
    message.metadata!.startedAt = new Date(2026, 9, 23, 14, 1, 48).getTime();
    message.metadata!.endedAt = null;
    expect(metadataRows(state)).toEqual(["  Opus-5.5 | 0.0 tokens/s | 1m 42s"]);
    // The stream handlers finalize with a fresh metadata object (or push the pending message),
    // so cached rows can never keep the timer.
    message.metadata = { ...message.metadata!, endedAt: new Date(2026, 9, 23, 14, 3, 30).getTime() };
    expect(metadataRows(state)).toEqual(["  Opus-5.5 | — tokens/s | 1m 42s | 2:03pm"]);
  });

  test("a message without endedAt renders no clock segment", () => {
    const state = finished(5_000_000);
    state.messages[0].role === "assistant" && (state.messages[0].metadata!.endedAt = null);
    state.messages.push({ role: "user", text: "next" } as never);
    expect(metadataRows(state)[0].match(/\|/g)).toHaveLength(2);
  });

  test("the narrow layout truncates the line instead of overflowing", () => {
    setSystemTime(new Date(2026, 9, 23, 15, 0));
    const state = finished(new Date(2026, 9, 19, 9, 12).getTime());
    for (const width of [20, 30, 40, 50]) {
      for (const row of metadataRows(state, width)) expect(visibleLength(row)).toBeLessThanOrEqual(width);
    }
  });
});

describe("system message rendering", () => {
  test("preserves ANSI-decorated heatmap rows without breaking escape sequences", () => {
    const state = {
      messages: [{
        role: "system",
        text: `Heatmap\n  Su  ${theme.accent}■${theme.reset}${theme.dim} ${theme.muted}■${theme.reset}${theme.dim}`,
        color: undefined,
      }],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    const rendered = buildMessageLines(state, 20).lines;
    expect(rendered).toHaveLength(2);
    expect(stripAnsi(rendered[0])).toBe("  Heatmap");
    expect(stripAnsi(rendered[1])).toBe("    Su  ■ ■");
  });
});

describe("terminal control sanitization", () => {
  test("normalizes carriage-return tool output into safe wrapped lines", () => {
    const state = {
      messages: [{
        role: "assistant",
        blocks: [{
          type: "tool_result",
          toolCallId: "1",
          toolName: "bash",
          output: "% Total % Received % Xferd Time\r0 173.6k 0\r/home/yeyito/.local/share",
          isError: false,
        }],
        metadata: null,
      }],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 120).lines.map(stripAnsi)).toEqual([
      "  ↳ % Total % Received % Xferd Time",
      "    0 173.6k 0",
      "    /home/yeyito/.local/share",
    ]);
  });
});

describe("block render cache invalidation", () => {
  test("re-renders a text block when its contents change without changing length", () => {
    const block = { type: "text", text: "abc" };
    const state = {
      messages: [],
      pendingAI: { role: "assistant", blocks: [block], metadata: null },
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: false,
      showTurnWork: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 80).lines.map(stripAnsi)).toEqual(["  abc"]);

    block.text = "xyz";

    expect(buildMessageLines(state, 80).lines.map(stripAnsi)).toEqual(["  xyz"]);
  });

  test("re-renders a tool result block when its output changes without changing length", () => {
    const block = { type: "tool_result", toolCallId: "call-1", toolName: "read", output: "one", isError: false };
    const state = {
      messages: [{ role: "assistant", blocks: [block], metadata: null }],
      pendingAI: null,
      toolRegistry: [],
      externalToolStyles: [],
      showToolOutput: true,
      convId: null,
      queuedMessages: [],
    } as any;

    expect(buildMessageLines(state, 80).lines.map(stripAnsi)).toEqual(["  ↳ one"]);

    block.output = "two";

    expect(buildMessageLines(state, 80).lines.map(stripAnsi)).toEqual(["  ↳ two"]);
  });
});
