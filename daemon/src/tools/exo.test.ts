import { afterEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "../sqlite-cases-test-helper";
import { splitAgentMessageHeader } from "@exocortex/shared/messages";
import { clearConversationDefaults, saveConversationDefaults, updateExocortexConfig } from "@exocortex/shared/config";
import { createExocortexToolRuntime, type ExocortexToolRuntimeDependencies } from "../exocortex-tool-runtime";
import * as conversations from "../conversations";
import { getActiveSubagentCount, getConversationActivityCounts, listActiveConversationTasks, resetConversationActivityForTest, setSubagentActive } from "../conversation-activity";
import { buildConversationRequestSurface } from "../conversation-request-surface";
import { setLoadedExternalToolsForTest } from "../external-tools";
import { latestClaudeModel, latestSizeModel } from "../delegation-models";
import { getProvider } from "../providers/registry";
import { MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL, MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT, MAX_EXO_SUBAGENT_DEPTH } from "../messages";
import { maxSubagentDepth, SUBAGENT_REPORTING_RULE, SUBAGENT_TASK_LABEL_MAX_CHARS, subagentDelegationNote, subagentDepth, subagentTaskLabel } from "../subagent-policy";
import { pendingTurnNotices, turnNoticeMessages } from "../turn-notices";
import { readRequestedRestart, resetRequestedRestartForTest, RESTART_MIN_UPTIME_MS } from "../requested-restart";
import { exo } from "./exo";
import { summarizeClaudeCodeTool } from "./claude-code";

const ids = new Set<string>();
function parent(provider: "openai" | "anthropic" = "openai") {
  const id = `simple-exo-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  ids.add(id);
  return conversations.create(id, provider, provider === "openai" ? "gpt-6-astra" : "claude-sonnet-5-5", "parent");
}
const outcome = { ok: true, blocks: [{ type: "text" as const, text: "done" }], tokens: 1, durationMs: 1, endedAt: Date.now() };
function harness(overrides: Partial<ExocortexToolRuntimeDependencies> = {}) {
  const runTurn = mock(async () => outcome);
  const notifyParent = mock(() => {});
  const beginParentNotification = mock(() => {});
  const completeParentNotification = mock(() => {});
  const runtime = createExocortexToolRuntime({
    server: { broadcast: () => {}, sendToSubscribers: () => {} } as never,
    hasCredentials: () => true, runTurn, notifyParent, beginParentNotification, completeParentNotification,
    ...overrides,
  });
  return { runtime, runTurn, notifyParent, beginParentNotification, completeParentNotification };
}
async function spawn(runtime: ReturnType<typeof harness>["runtime"], parentId: string, args?: unknown) {
  const result = await runtime.execute({ subagent: "Inspect the specified file", ...(args === undefined ? {} : { args }) }, parentId);
  expect(result.isError).toBe(false);
  const childId = JSON.parse(result.output).conversation_id;
  ids.add(childId);
  return conversations.get(childId)!;
}
// Completion callbacks run independently of the immediate tool response.
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
afterEach(async () => {
  await settle();
  resetConversationActivityForTest();
  clearConversationDefaults();
  for (const id of ids) { conversations.clearActiveJob(id); conversations.remove(id); }
  ids.clear();
});

describe("minimal native exo", () => {
  test("schema exposes only subagent/args/message/status/abort/reparent/restart with model and effort choices", () => {
    const properties = exo.inputSchema.properties as Record<string, any>;
    expect(Object.keys(properties)).toEqual(["subagent", "args", "message", "status", "abort", "reparent", "restart"]);
    expect(Object.keys(properties.reparent.properties)).toEqual(["conversations", "parent"]);
    expect(properties.reparent.required).toEqual(["conversations", "parent"]);
    expect(exo.summarize!({ reparent: { conversations: ["c1", "c2"], parent: "m" } }).detail).toBe("reparent: c1, c2 → m");
    expect(Object.keys(properties.message.properties)).toEqual(["conversation", "text"]);
    expect(properties.message.required).toEqual(["conversation", "text"]);
    expect(exo.systemHint).toContain("subagent always creates a new conversation");
    expect(exo.summarize!({ message: { conversation: "c1", text: "status update" } }).detail).toBe("message: c1: status update");
    expect(exo.summarize!({ status: "c1" }).detail).toBe("status: c1");
    expect(Object.keys(properties.args.properties)).toEqual(["detach", "model", "effort", "folder", "title"]);
    expect(properties.args.properties.model.description).toContain("claude-opus-5-6");
    expect(properties.args.properties.effort.enum).toContain("xhigh");
    expect(exo.systemHint).toContain("Do the user's task yourself by default");
    expect(exo.systemHint).toContain("when you are a manager conversation coordinating several streams of work");
    expect(exo.systemHint).not.toContain("Almost never");
    expect(exo.systemHint).toContain("shared/src/protocol.ts");
    expect(exo.systemHint).toContain("restart gracefully restarts this daemon");
    expect(exo.summarize!({ restart: "deploy fix" }).detail).toBe("restart: deploy fix");
  });
  test("a subagent call shows its full instructions, line breaks kept", () => {
    const prompt = `Small TUI fix in Exocortex: ${"inline images disappear ".repeat(10)}\n\nRepo: /tmp/x. Report back.\n`;
    expect(exo.summarize!({ subagent: prompt, args: { model: "opus" } })).toEqual({
      label: "Exocortex",
      detail: `subagent (opus)\n${prompt.trim()}`,
    });
    expect(exo.summarize!({ subagent: "Fix the typo.", args: { model: "sonnet", effort: "low" } }).detail).toBe("subagent (sonnet, low): Fix the typo.");
    expect(exo.summarize!({ subagent: "Fix the typo." }).detail).toBe("subagent: Fix the typo.");
    // Claude Code's exo host tool is summarized by the same tool.
    expect(summarizeClaudeCodeTool("exo", { subagent: prompt })).toEqual(exo.summarize!({ subagent: prompt }));
  });
  test("a long message keeps all its text below the header, line breaks kept", () => {
    const text = `Two more from the owner for the same build:\n\n1. "We probably ${"don't need it ".repeat(12)}"\n2. Done.`;
    expect(exo.summarize!({ message: { conversation: "c1", text } }).detail).toBe(`message: c1\n${text}`);
    // One line, but past the inline limit, it still leaves the header line.
    const long = "word ".repeat(30).trim();
    expect(exo.summarize!({ message: { conversation: "c1", text: long } }).detail).toBe(`message: c1\n${long}`);
    expect(exo.summarize!({ restart: "" }).detail).toBe("restart");
  });
  test("OpenAI parents default to Astra at high effort, independently of user defaults; Sol fast and Opus stay selectable", async () => {
    saveConversationDefaults({ provider: "anthropic", model: "claude-sonnet-5-5", effort: "low", fastMode: false });
    const p = parent();
    const h = harness();
    const astra = await spawn(h.runtime, p.id);
    expect([astra.provider, astra.model, astra.effort, astra.fastMode])
      .toEqual(["openai", latestSizeModel("astra", getProvider("openai")!.models.map(model => model.id))!, "high", false]);
    expect(astra.subagentMaxDepth).toBe(1);
    expect(astra.subagentPolicy?.depth).toBe(1);
    expect(astra.toolPolicy).toBeFalsy();
    const sol = await spawn(h.runtime, p.id, { model: "sol fast" });
    expect(sol.model).toBe(latestSizeModel("sol", getProvider("openai")!.models.map(model => model.id))!);
    expect(sol.fastMode).toBe(true);
    const opus = await spawn(h.runtime, p.id, { model: "opus" });
    expect([opus.provider, opus.model, opus.effort])
      .toEqual(["anthropic", latestClaudeModel("opus", getProvider("anthropic")!.models.map(model => model.id))!, "high"]);
    await settle();
    expect(h.beginParentNotification).toHaveBeenCalledTimes(3);
    expect(h.completeParentNotification).toHaveBeenCalledTimes(3);
    expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
  });
  test("a child keeps its parent link and depth when the conversation cache is under pressure", async () => {
    // Dec 12: a full cache evicted the just-created child while the spawn read
    // the parent's instructions, so it started with no parent and no depth.
    const p = parent("anthropic");
    const h = harness();
    conversations.conversationCacheInternalsForTest.setLimits({ maxEntries: 1, maxFileBytes: Number.MAX_SAFE_INTEGER });
    try {
      const result = await h.runtime.execute({ subagent: "Inspect the specified file" }, p.id);
      expect(result.isError).toBe(false);
      const childId = JSON.parse(result.output).conversation_id;
      ids.add(childId);
      conversations.conversationCacheInternalsForTest.resetLimits();
      const child = conversations.get(childId)!;
      expect(child.subagentPolicy?.parentConversationId).toBe(p.id);
      expect(child.subagentPolicy?.depth).toBe(1);
      expect(child.subagentMaxDepth).toBe(maxSubagentDepth() - 1);
    } finally {
      conversations.conversationCacheInternalsForTest.resetLimits();
    }
    await settle();
  });
  test("Claude parents default to Opus at high effort; either family is selectable with an effort", async () => {
    const claude = getProvider("anthropic")!.models.map(model => model.id);
    const openai = getProvider("openai")!.models.map(model => model.id);
    const h = harness();
    const claudeParent = parent("anthropic");
    const opus = await spawn(h.runtime, claudeParent.id);
    expect([opus.provider, opus.model, opus.effort, opus.fastMode]).toEqual(["anthropic", latestClaudeModel("opus", claude)!, "high", false]);
    expect(opus.subagentMaxDepth).toBe(1);
    const sonnet = await spawn(h.runtime, claudeParent.id, { model: "sonnet", effort: "medium" });
    expect([sonnet.model, sonnet.effort]).toEqual([latestClaudeModel("sonnet", claude)!, "medium"]);
    const exact = await spawn(h.runtime, parent().id, { model: "claude-opus-5-6", effort: "max" });
    expect([exact.provider, exact.model, exact.effort]).toEqual(["anthropic", "claude-opus-5-6", "max"]);
    const sol = await spawn(h.runtime, claudeParent.id, { model: "sol fast" });
    expect([sol.provider, sol.model, sol.fastMode]).toEqual(["openai", latestSizeModel("sol", openai)!, true]);
    const response = await h.runtime.execute({ subagent: "Inspect", args: { model: "opus" } }, claudeParent.id);
    ids.add(JSON.parse(response.output).conversation_id);
    expect(JSON.parse(response.output)).toMatchObject({ provider: "anthropic", model: latestClaudeModel("opus", claude), effort: "high" });
  });
  test("rejects models outside the catalog, unsupported efforts, and signed-out providers", async () => {
    const claudeParent = parent("anthropic");
    const h = harness();
    for (const args of [
      { model: "claude-opus-1-0" }, { model: "gpt-6-sol" }, { model: "opus", effort: "ultra" },
      { model: "astra", effort: "minimal" }, { effort: "turbo" },
    ]) expect((await h.runtime.execute({ subagent: "do it", args }, claudeParent.id)).isError).toBe(true);
    const noClaude = harness({ hasCredentials: provider => provider !== "anthropic" });
    const refused = await noClaude.runtime.execute({ subagent: "do it" }, claudeParent.id);
    expect(JSON.parse(refused.output).error).toBe("Not authenticated for provider anthropic");
    await spawn(noClaude.runtime, claudeParent.id, { model: "sol fast" });
    const blocked = harness({ cannotStart: provider => provider === "anthropic" ? "blocked" : null });
    expect((await blocked.runtime.execute({ subagent: "do it", args: { model: "opus" } }, parent().id)).isError).toBe(true);
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(blocked.runTurn).not.toHaveBeenCalled();
  });
  test("detach means no parent notification, not no task tracking", async () => {
    let resolve!: (value: typeof outcome) => void;
    const h = harness({ runTurn: () => new Promise(res => { resolve = res; }) });
    const p = parent();
    await spawn(h.runtime, p.id, { detach: true });
    expect(getConversationActivityCounts(p.id).subagentCount).toBe(1);
    expect(h.beginParentNotification).not.toHaveBeenCalled();
    resolve(outcome);
    await settle();
    expect(h.completeParentNotification).not.toHaveBeenCalled();
    expect(h.notifyParent).not.toHaveBeenCalled();
    expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
  });
  test("old restrictions cannot remove child tools or external hints", async () => {
    const restore = setLoadedExternalToolsForTest([{
      manifest: { name: "fixture", bin: "./bin/fixture", systemHint: "Fixture external hint", display: { label: "Fixture", color: "#ffffff" } },
      toolDir: "/tmp/fixture", binDir: "/tmp/fixture/bin",
    }]);
    try {
      const p = parent();
      p.toolPolicy = { internal: [], external: [] };
      conversations.setSystemInstructions(p.id, "Inherited safety constraint");
      // Same provider as the parent, so the two tool surfaces are comparable.
      const child = await spawn(harness().runtime, p.id, { model: "sol fast" });
      child.toolPolicy = { internal: ["read"], external: [] };
      child.subagentPolicy!.allowEdits = false;
      const options = { workingDirectory: "/tmp", conversationId: p.id };
      const rootSurface = buildConversationRequestSurface(p, options);
      const childSurface = buildConversationRequestSurface(child, { ...options, conversationId: child.id });
      // All of the root's tools, send_user_message and react_to_message too (for the owner's own turns).
      expect(rootSurface.toolNames).toEqual(expect.arrayContaining(["send_user_message", "react_to_message"]));
      expect(childSurface.tools).toEqual(rootSurface.tools);
      expect(childSurface.toolNames).toContain("exec_command");
      expect(childSurface.toolNames).toContain("apply_patch");
      expect(childSurface.system).toContain("Fixture external hint");
      expect(conversations.getEffectiveSystemInstructions(child.id)).toContain("Inherited safety constraint");
    } finally { restore(); }
  });
  test("rejects admin actions, parent-selected tools, extra options, and invalid models before mutation", async () => {
    const h = harness();
    const p = parent();
    for (const input of [
      {}, { subagent: "" }, { subagent: "do it", abort: p.id }, { abort: p.id, args: {} },
      { action: "send", text: "do it" }, { action: "commands", command: "tools" },
      { subagent: "do it", allow_edits: true }, { subagent: "do it", internal_tools: ["read"] },
      { subagent: "do it", args: { external_tools: ["fixture"] } },
      { subagent: "do it", args: { model: "sol" } }, { subagent: "do it", args: { model: "terra" } },
      { subagent: "do it", args: { model: 5 } }, { subagent: "do it", args: { effort: "high", extra: true } },
      { subagent: "do it", args: { model: "gpt-6-astra" } }, { subagent: "do it", args: { detach: "yes" } },
      { restart: "x", abort: p.id }, { restart: "x", subagent: "do it" }, { restart: "x", args: {} }, { restart: true },
      { message: { conversation: p.id } }, { message: { text: "hi" } }, { message: "hi" },
      { message: { conversation: "x", text: "hi", delivery: "later" } }, { message: { conversation: "x", text: "hi", extra: 1 } },
      { message: { conversation: "x", text: "hi" }, abort: "x" }, { message: { conversation: "x", text: "hi" }, args: {} },
      { status: 5 }, { status: "x", abort: "x" },
    ]) expect((await h.runtime.execute(input, p.id)).isError).toBe(true);
    expect(h.runTurn).not.toHaveBeenCalled();
    expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
  });
  describe("sidebar placement", () => {
    const folderIds = new Set<string>();
    afterEach(() => {
      for (const id of folderIds) conversations.deleteFolder(id, "unwrap", false);
      folderIds.clear();
    });
    const folderOf = (id: string) => conversations.listSidebarState().conversations.find(c => c.id === id)?.folderId ?? null;
    const pathOf = (folderId: string | null) => {
      const folders = conversations.listFolders();
      const names: string[] = [];
      for (let f = folders.find(x => x.id === folderId); f; f = folders.find(x => x.id === f!.parentId)) { names.unshift(f.name); folderIds.add(f.id); }
      return names.join("/") || "/";
    };

    test("default is the subagents folder; args.folder files the child at top level or under a path, creating it once", async () => {
      const h = harness();
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      expect(pathOf(folderOf(child.id))).toBe("subagents");
      folderIds.delete(folderOf(child.id)!);
      const top = await spawn(h.runtime, p.id, { folder: "/" });
      expect(folderOf(top.id)).toBeNull();
      // Still a notifying child of its parent with a Tasks entry.
      expect(top.subagentPolicy).toMatchObject({ parentConversationId: p.id, depth: 1 });
      expect(h.beginParentNotification).toHaveBeenCalledTimes(2);
      const nested = await spawn(h.runtime, p.id, { folder: "Exo Place Test/Deep" });
      expect(pathOf(folderOf(nested.id))).toBe("Exo Place Test/Deep");
      const again = await spawn(h.runtime, p.id, { folder: "/exo place test/deep/", detach: true });
      expect(folderOf(again.id)).toBe(folderOf(nested.id));
      expect(again.subagentPolicy).toMatchObject({ parentConversationId: p.id, detached: true });
      expect(h.beginParentNotification).toHaveBeenCalledTimes(3);
    });

    test("args.title names the conversation; the Tasks entry still shows the prompt", async () => {
      const h = harness({ runTurn: mock(() => new Promise<typeof outcome>(() => {})) });
      const p = parent();
      const child = await spawn(h.runtime, p.id, { folder: "/", title: "  AnyCraft   forest " });
      expect(child.title).toBe("AnyCraft forest");
      expect(listActiveConversationTasks(p.id)).toMatchObject([{ id: child.id, title: "Inspect the specified file" }]);
    });

    test("rejects bad folder paths and titles before creating anything", async () => {
      const h = harness();
      const p = parent();
      const before = conversations.listFolders().length;
      for (const args of [{ folder: "" }, { folder: "a/../b" }, { folder: "a//b" }, { folder: 5 }, { title: " " }, { title: 5 }]) {
        expect((await h.runtime.execute({ subagent: "do it", args }, p.id)).isError).toBe(true);
      }
      expect(conversations.listFolders().length).toBe(before);
      expect(h.runTurn).not.toHaveBeenCalled();
    });
  });
  test("a subagent's Tasks entry shows its prompt, not the six-word conversation title", async () => {
    let release!: () => void;
    const h = harness({ runTurn: mock(() => new Promise<typeof outcome>(resolve => { release = () => resolve(outcome); })) });
    const p = parent();
    const prompt = "You are the KERNEL agent for\nthe phone rebuild.\n\n  Target /tmp/x and keep the build green. " + "Report blockers. ".repeat(20);
    const result = await h.runtime.execute({ subagent: prompt }, p.id);
    const childId = JSON.parse(result.output).conversation_id as string;
    ids.add(childId);
    const child = conversations.get(childId)!;
    expect(child.title).toBe("You are the KERNEL agent for");
    const label = child.subagentPolicy!.taskLabel!;
    expect(label).toStartWith("You are the KERNEL agent for the phone rebuild. Target /tmp/x and keep the build green. Report");
    expect(Array.from(label)).toHaveLength(SUBAGENT_TASK_LABEL_MAX_CHARS);
    expect(label).toEndWith("…");
    expect(listActiveConversationTasks(p.id)).toMatchObject([{ id: childId, kind: "subagent", title: label }]);
    expect(conversations.subagentTaskTitle(childId)).toBe(label);
    release();
    await settle();
    expect(listActiveConversationTasks(p.id)).toEqual([]);
    // A follow-up turn keeps the same label.
    await h.runtime.execute({ message: { conversation: childId, text: "Also check the tests." } }, p.id);
    expect(listActiveConversationTasks(p.id)).toMatchObject([{ id: childId, title: label }]);
    release();
    // A short prompt is kept whole; a record from before labels falls back to its title.
    expect(subagentTaskLabel("  Fix\n the   typo. ")).toBe("Fix the typo.");
    delete child.subagentPolicy!.taskLabel;
    expect(conversations.subagentTaskTitle(childId)).toBe("You are the KERNEL agent for");
  });
  describe("nested delegation", () => {
    afterEach(() => updateExocortexConfig(config => { if (config.agent) delete config.agent.maxSubagentDepth; }));
    const setMaxDepth = (depth: number) => updateExocortexConfig(config => { config.agent = { ...config.agent, maxSubagentDepth: depth }; });
    const error = async (result: Promise<{ output: string; isError: boolean }>) => {
      const response = await result;
      expect(response.isError).toBe(true);
      return JSON.parse(response.output).error as string;
    };

    test("by default a child may delegate once and a grandchild is at the limit", async () => {
      const h = harness();
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      expect(child.subagentPolicy).toMatchObject({ parentConversationId: p.id, depth: 1 });
      expect(grandchild.subagentPolicy).toMatchObject({ parentConversationId: child.id, depth: 2 });
      expect(grandchild.subagentMaxDepth).toBe(0);
      expect((h.runTurn.mock.calls[1] as unknown[]).slice(0, 3)).toEqual([grandchild.id, "Inspect the specified file", 0]);
      expect(await error(h.runtime.execute({ subagent: "nested" }, grandchild.id)))
        .toBe("Subagent depth limit reached: you are a subagent at depth 2 of 2 and cannot start subagents. Do the work yourself.");
      expect(await error(h.runtime.execute({ subagent: "nested" }, p.id, undefined, 0))).toBe("This turn cannot delegate.");
      expect(h.runTurn).toHaveBeenCalledTimes(2);
    });

    test("the grandchild reports to its own parent, which tracks it", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      expect(h.beginParentNotification.mock.calls[1] as unknown[])
        .toEqual([{ convId: child.id }, grandchild.id, "Inspect the specified file", expect.any(Number), 0, true]);
      expect(getConversationActivityCounts(p.id).subagentCount).toBe(1);
      expect(getConversationActivityCounts(child.id).subagentCount).toBe(1);
      expect(getActiveSubagentCount()).toBe(2);
    });

    test("the depth limit is configurable, and older child records count as depth 1", async () => {
      const h = harness();
      const p = parent();
      setMaxDepth(1);
      const child = await spawn(h.runtime, p.id);
      expect(child.subagentMaxDepth).toBe(0);
      expect(await error(h.runtime.execute({ subagent: "nested" }, child.id))).toContain("depth 1 of 1");
      setMaxDepth(3);
      const grandchild = await spawn(h.runtime, child.id);
      expect(grandchild.subagentMaxDepth).toBe(1);
      const great = await spawn(h.runtime, grandchild.id);
      expect(great.subagentPolicy?.depth).toBe(3);
      expect(await error(h.runtime.execute({ subagent: "nested" }, great.id))).toContain("depth 3 of 3");
      setMaxDepth(99);
      expect(maxSubagentDepth()).toBe(MAX_EXO_SUBAGENT_DEPTH);
      setMaxDepth(2);
      delete child.subagentPolicy!.depth;
      expect(subagentDepth(child)).toBe(1);
      await spawn(h.runtime, child.id);
    });

    test("each subagent's prompt states its depth and remaining delegation", async () => {
      const h = harness();
      const p = parent("anthropic");
      const child = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      const system = (conv: typeof p) => buildConversationRequestSurface(conv, { workingDirectory: "/tmp", conversationId: conv.id }).system;
      expect(system(p)).not.toContain("## Delegation");
      expect(system(child)).toContain(`You are already a subagent, at depth 1 of 2 (parent conversation ${p.id}).`);
      expect(system(child)).toContain("You may start subagents with exo, and they cannot delegate further.");
      expect(system(child)).toContain("Never hand off your whole task, never delegate a task back to your parent");
      expect(system(child)).toContain("chrono wait with task_id set to its conversation id");
      expect(system(grandchild)).toContain("at depth 2 of 2");
      expect(system(grandchild)).toContain("You cannot start subagents of your own");
      expect(system(grandchild)).not.toContain("You may start subagents");
      // Every subagent learns the report contract once: final text is a work log, reports go by message.
      for (const conv of [child, grandchild]) {
        expect(system(conv)).toContain(`\n\n## Reporting\n${SUBAGENT_REPORTING_RULE}\n`);
        expect(system(conv).split("Your final text is a private work log").length).toBe(2);
        expect(system(conv)).toContain("You may also message your siblings and agents in your project folder.");
        expect(system(conv)).toContain("your parent is told you finished without a report");
      }
      expect(system(p)).not.toContain("## Reporting");
      expect(exo.systemHint).toContain("a child reports to you by message; you are also told when it fails, is stopped, or ends its task");
      expect(exo.systemHint).toContain('A subagent may also message its parent ("parent"), its siblings and agents in its project folder');
      expect(exo.systemHint).toContain("reparent moves subagents");
      setMaxDepth(3);
      expect(system(child)).toContain("up to 2 more levels deep");
      expect(exo.systemHint).toContain("Nesting is bounded");
      expect(exo.systemHint).not.toContain("cannot delegate further");
    });

    test("grandchildren count toward the daemon-wide cap", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      for (let i = 0; getActiveSubagentCount() < MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL - 1; i++) {
        setSubagentActive(`elsewhere-${Math.floor(i / 4)}`, `busy-${i}`, true, { title: "busy", startedAt: Date.now() });
      }
      await spawn(h.runtime, child.id);
      expect(getActiveSubagentCount()).toBe(MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL);
      expect(await error(h.runtime.execute({ subagent: "one more" }, child.id)))
        .toBe(`Already at the ${MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL}-subagent daemon limit.`);
      expect(await error(h.runtime.execute({ subagent: "one more" }, p.id)))
        .toBe(`Already at the ${MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL}-subagent daemon limit.`);
    });

    test("a child's per-parent cap counts only its own children", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      for (let i = 0; i < MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT; i++) {
        setSubagentActive(child.id, `child-capacity-${i}`, true, { title: "busy", startedAt: Date.now() });
      }
      expect(await error(h.runtime.execute({ subagent: "one more" }, child.id)))
        .toBe(`Already at the ${MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT}-subagent parent limit.`);
      await spawn(h.runtime, p.id);
    });

    test("abort stays limited to direct children at every depth; message reaches only parent, children and peers", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const sibling = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      const message = (target: string, caller: string) => h.runtime.execute({ message: { conversation: target, text: "hi" } }, caller);
      const refused = (parentId: string) => `Subagents can message only their parent (exo:${parentId}), their own children, their siblings, and agents in their project folder.`;
      // Up to its own parent is allowed (see "a subagent can message its parent"); past it, or to a nephew, is not.
      expect(await error(message(p.id, grandchild.id))).toBe(refused(child.id));
      expect(await error(message(grandchild.id, sibling.id))).toBe(refused(p.id));
      // Siblings are peers (see "peers").
      expect((await message(sibling.id, child.id)).isError).toBe(false);
      for (const entry of conversations.getQueuedMessages(sibling.id)) conversations.removeQueuedMessageById(entry.id);
      expect(await error(h.runtime.execute({ abort: child.id }, grandchild.id))).toBe("Subagents can only abort their own direct children.");
      expect(await error(h.runtime.execute({ abort: grandchild.id }, sibling.id))).toBe("Subagents can only abort their own direct children.");
      expect((await message(grandchild.id, child.id)).isError).toBe(false);
      expect((await h.runtime.execute({ abort: grandchild.id }, child.id)).isError).toBe(false);
    });

    test("aborting a child aborts its running subagents too", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      const controllers = new Map([child.id, grandchild.id].map(id => [id, new AbortController()]));
      for (const [id, controller] of controllers) conversations.setActiveJob(id, controller, Date.now());
      const response = JSON.parse((await h.runtime.execute({ abort: child.id }, p.id)).output);
      expect(response).toEqual({ conversation_id: child.id, status: "aborted", aborted_subagents: [grandchild.id] });
      expect(controllers.get(child.id)!.signal.aborted).toBe(true);
      expect(controllers.get(grandchild.id)!.signal.aborted).toBe(true);
    });

    test.each(["missing", "different"])("abort follows active Tasks when the policy parent is %s", async mode => {
      const caller = parent(), owner = parent(), policyParent = parent();
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const manager = await spawn(h.runtime, policyParent.id);
      const worker = await spawn(h.runtime, manager.id);
      const controller = new AbortController();
      conversations.setActiveJob(worker.id, controller, Date.now());
      // Recovery tracks a detached task under its notice recipient, even
      // for legacy records without the corresponding policy.
      setSubagentActive(policyParent.id, manager.id, false);
      setSubagentActive(owner.id, manager.id, true);
      if (mode === "missing") delete manager.subagentPolicy;
      await h.runtime.execute({ abort: policyParent.id }, caller.id);
      expect(controller.signal.aborted).toBe(false);
      const reply = await h.runtime.execute({ abort: owner.id }, caller.id);
      expect(JSON.parse(reply.output).aborted_subagents).toEqual([manager.id, worker.id]);
      expect(controller.signal.aborted).toBe(true);
    });

    test.each(["live", "restored"])("abort finds a running grandchild through a moved idle parent (%s)", async mode => {
      const caller = parent(), old = parent(), next = parent();
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const manager = await spawn(h.runtime, old.id);
      const worker = await spawn(h.runtime, manager.id);
      const controller = new AbortController();
      conversations.setActiveJob(worker.id, controller, Date.now());
      setSubagentActive(old.id, manager.id, false);
      const move = await h.runtime.execute({ reparent: { conversations: [manager.id], parent: next.id } }, old.id);
      expect(move.isError).toBe(false);
      if (mode === "restored") {
        // Startup rebuilds Tasks only for running work.
        resetConversationActivityForTest();
        setSubagentActive(manager.id, worker.id, true);
      }
      await h.runtime.execute({ abort: old.id }, caller.id);
      expect(controller.signal.aborted).toBe(false);
      const response = JSON.parse((await h.runtime.execute({ abort: next.id }, caller.id)).output);
      expect(response.aborted_subagents).toEqual([worker.id]);
      expect(controller.signal.aborted).toBe(true);
    });

    test("a parent's own abort sends it no \"stopped\" notice for the child or its subagents", async () => {
      const { beginPendingSubagentNotification, listPendingSubagentNotifications, removePendingSubagentNotificationsForConversation } = await import("../subagent-notifications");
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const grandchild = await spawn(h.runtime, child.id);
      beginPendingSubagentNotification({ convId: p.id }, child.id, "task", 1, 1);
      beginPendingSubagentNotification({ convId: child.id }, grandchild.id, "task", 2, 0);
      for (const id of [child.id, grandchild.id]) conversations.setActiveJob(id, new AbortController(), Date.now());
      try {
        expect((await h.runtime.execute({ abort: child.id }, p.id)).isError).toBe(false);
        expect(listPendingSubagentNotifications({ childConvId: child.id })).toEqual([]);
        expect(listPendingSubagentNotifications({ childConvId: grandchild.id })).toEqual([]);
      } finally {
        for (const id of [child.id, grandchild.id]) removePendingSubagentNotificationsForConversation(id);
      }
    });

    test("an aborted subagent does not start again from automated input already queued for it", async () => {
      const { beginPendingSubagentNotification, settlePendingSubagentNotifications, listPendingSubagentNotifications, removePendingSubagentNotificationsForConversation } = await import("../subagent-notifications");
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const controller = new AbortController();
      conversations.setActiveJob(child.id, controller, Date.now());
      // Queued while it streamed: the parent's message, a finished
      // grandchild's result, and something the user typed into it.
      conversations.pushQueuedMessage(child.id, "also do X", "next-turn", undefined, null, undefined, undefined, undefined,
        { kind: "exo_send", sourceId: p.id });
      conversations.pushQueuedMessage(child.id, "[notification] Subagent completed", "next-turn", undefined, null, "gc-note", undefined, undefined,
        { kind: "subagent_completion", sourceId: "gc" });
      conversations.pushQueuedMessage(child.id, "typed by the user", "message-end");
      beginPendingSubagentNotification({ convId: child.id }, "late-grandchild", "task", 1, 0);
      settlePendingSubagentNotifications("late-grandchild", { ok: true, blocks: [] });
      try {
        expect((await h.runtime.execute({ abort: child.id }, p.id)).isError).toBe(false);
        expect(controller.signal.aborted).toBe(true);
        expect(conversations.getQueuedMessages(child.id).map(entry => entry.text)).toEqual(["typed by the user"]);
        expect(listPendingSubagentNotifications({ childConvId: "late-grandchild" })).toEqual([]);
      } finally {
        removePendingSubagentNotificationsForConversation("late-grandchild");
        conversations.clearQueuedMessages(child.id);
        conversations.clearActiveJob(child.id);
      }
    });

    test("no subagent at any depth can restart the daemon", async () => {
      const schedule = mock(() => "unit");
      const h = harness({ restart: { startedAt: Date.now() - RESTART_MIN_UPTIME_MS - 60_000, target: "service", schedule } });
      const child = await spawn(h.runtime, parent().id);
      const grandchild = await spawn(h.runtime, child.id);
      for (const id of [child.id, grandchild.id]) {
        expect(await error(h.runtime.execute({ restart: "" }, id))).toBe("Subagents cannot restart the daemon; ask the parent conversation.");
      }
      expect(schedule).not.toHaveBeenCalled();
    });
  });
  describe("peers", () => {
    const queued = (convId: string) => conversations.getQueuedMessages(convId);
    afterEach(() => { for (const id of ids) for (const entry of queued(id)) conversations.removeQueuedMessageById(entry.id); });

    test("a subagent messages a sibling: queued with a sender line, nothing reports back", async () => {
      const runTurn = mock(() => new Promise<never>(() => {}));
      const h = harness({ runTurn });
      const p = parent();
      const a = await spawn(h.runtime, p.id, { title: "lane a" });
      const b = await spawn(h.runtime, p.id, { title: "lane b" });
      h.beginParentNotification.mockClear();
      const response = JSON.parse((await h.runtime.execute({ message: { conversation: b.id, text: " rebased on main " } }, a.id)).output);
      expect(response).toMatchObject({ conversation_id: b.id, status: "queued", target_status: "idle" });
      expect(response.note).toContain("No reply is requested");
      expect(queued(b.id)).toMatchObject([{
        text: `[message from exo:${a.id} (lane a), your sibling subagent; answer with exo message if it needs a reply]\n\nrebased on main`,
        timing: "next-turn", automation: { kind: "exo_send", sourceId: a.id },
      }]);
      // No record reports b's turn to a, and the turn is not started directly.
      expect(h.beginParentNotification).not.toHaveBeenCalled();
      await settle();
      expect(runTurn).toHaveBeenCalledTimes(2);
      // Busy: joins at its next tool boundary.
      conversations.setActiveJob(b.id, new AbortController(), Date.now());
      const steer = mock(() => {});
      conversations.setActiveSteerHandler(b.id, steer);
      try {
        expect(JSON.parse((await h.runtime.execute({ message: { conversation: b.id, text: "now" } }, a.id)).output).delivers).toBe("at its next tool boundary");
        expect(steer).not.toHaveBeenCalled();
      } finally {
        conversations.clearActiveSteerHandler(b.id, steer);
        conversations.clearActiveJob(b.id);
      }
      // Abort is still for direct children only.
      expect(JSON.parse((await h.runtime.execute({ abort: b.id }, a.id)).output).error).toBe("Subagents can only abort their own direct children.");
    });

    test("a subagent messages any conversation in its project folder, never across the top level or the subagents folder", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const lead = parent();
      const other = parent();
      const folderName = `peers-${Math.random().toString(36).slice(2)}`;
      const lane = await spawn(h.runtime, lead.id, { folder: `projects/${folderName}`, title: "lane" });
      const manager = await spawn(h.runtime, other.id, { folder: `projects/${folderName}`, title: "manager" });
      const elsewhere = await spawn(h.runtime, other.id, { folder: "/", title: "top" });
      const inSubagents = await spawn(h.runtime, other.id);
      const laneInSubagents = await spawn(h.runtime, lead.id);
      const send = (target: string, caller: string) => h.runtime.execute({ message: { conversation: target, text: "plan?" } }, caller);
      expect((await send(manager.id, lane.id)).isError).toBe(false);
      expect(queued(manager.id)[0].text).toStartWith(`[message from exo:${lane.id} (lane), an agent in this project folder;`);
      // A top-level conversation in that folder is a peer too; one elsewhere is not.
      expect(conversations.moveConversationToFolder(other.id, conversations.getIndexedSummary(lane.id)!.folderId!)).toBe(true);
      expect((await send(other.id, lane.id)).isError).toBe(false);
      expect(JSON.parse((await send(elsewhere.id, lane.id)).output).error).toContain("Subagents can message only their parent");
      expect(JSON.parse((await send(inSubagents.id, laneInSubagents.id)).output).error).toContain("Subagents can message only their parent");
    });
  });

  describe("reparent", () => {
    afterEach(() => updateExocortexConfig(config => { if (config.agent) delete config.agent.maxSubagentDepth; }));
    const setMaxDepth = (depth: number) => updateExocortexConfig(config => { config.agent = { ...config.agent, maxSubagentDepth: depth }; });
    const queued = (convId: string) => conversations.getQueuedMessages(convId);
    afterEach(() => { for (const id of ids) for (const entry of queued(id)) conversations.removeQueuedMessageById(entry.id); });
    const reparent = (runtime: ReturnType<typeof harness>["runtime"], caller: string, moved: string[], to: string) =>
      runtime.execute({ reparent: { conversations: moved, parent: to } }, caller);
    const error = async (response: Promise<{ output: string; isError: boolean }>) => {
      const value = await response;
      expect(value.isError).toBe(true);
      return JSON.parse(value.output).error as string;
    };

    test("refuses unknown ids, itself, its ancestors, non-subagents, others' children, cycles, depth and cap overflows; all or nothing", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const top = parent();
      const lead = await spawn(h.runtime, top.id);
      const lane = await spawn(h.runtime, lead.id);
      const manager = await spawn(h.runtime, top.id);
      const solo = await spawn(h.runtime, top.id);
      expect(await error(reparent(h.runtime, top.id, ["missing"], manager.id))).toBe("Conversation missing not found");
      expect(await error(reparent(h.runtime, top.id, [solo.id], "missing"))).toBe("Conversation missing not found");
      expect(await error(reparent(h.runtime, top.id, [], manager.id))).toBe("reparent.conversations must list exact conversation IDs.");
      expect(await error(reparent(h.runtime, lead.id, [lead.id], manager.id))).toBe("Cannot reparent the conversation currently executing this tool.");
      expect(await error(reparent(h.runtime, top.id, [top.id], manager.id))).toBe("Cannot reparent the conversation currently executing this tool.");
      expect(await error(reparent(h.runtime, top.id, [parent().id], manager.id))).toContain("is not a subagent; only subagents can be reparented.");
      expect(await error(reparent(h.runtime, lead.id, [solo.id], lead.id))).toBe("Subagents can only reparent their own direct children.");
      expect(await error(reparent(h.runtime, lane.id, [lead.id], manager.id))).toBe(`Cannot reparent ${lead.id}: it is above you.`);
      expect(await error(reparent(h.runtime, top.id, [lead.id], lane.id))).toBe(`Cannot move ${lead.id} under ${lane.id}: ${lane.id} is one of its own subagents.`);
      expect(await error(reparent(h.runtime, top.id, [lead.id], lead.id))).toBe(`Cannot move ${lead.id} under ${lead.id}: that is the same conversation.`);
      expect(await error(reparent(h.runtime, top.id, [lane.id], lead.id))).toBe(`${lane.id} is already a child of ${lead.id}.`);
      // Depth 2 is the default limit: lead (with lane under it) cannot go under manager.
      expect(await error(reparent(h.runtime, top.id, [lead.id], manager.id)))
        .toBe(`Moving ${lead.id} under ${manager.id} would put its deepest subagent at depth 3, past the limit of 2.`);
      // One bad target moves nothing.
      expect(await error(reparent(h.runtime, top.id, [solo.id, lead.id], manager.id))).toContain("past the limit of 2");
      expect(conversations.get(solo.id)!.subagentPolicy!.parentConversationId).toBe(top.id);
      // The new parent's running cap counts the running children it would take.
      for (let i = getConversationActivityCounts(manager.id).subagentCount; i < MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT; i++) {
        setSubagentActive(manager.id, `filler-${i}`, true, { title: "filler", startedAt: 1 });
      }
      expect(await error(reparent(h.runtime, top.id, [solo.id], manager.id)))
        .toBe(`Moving them would put ${manager.id} past the ${MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT}-subagent parent limit.`);
      expect(conversations.get(solo.id)!.subagentPolicy!.parentConversationId).toBe(top.id);
    });

    test("moves the subtree: parent link, depths, Tasks entry and notices follow; new parent, old parent and a mid-turn child are told", async () => {
      setMaxDepth(3);
      const retargetNotifications = mock((_child: string, _from: string, _to: string, _depth: number | null) => 0);
      const h = harness({ runTurn: () => new Promise(() => {}), retargetNotifications });
      const top = parent();
      const roundLead = await spawn(h.runtime, top.id, { title: "round lead" });
      const manager = await spawn(h.runtime, top.id, { title: "manager" });
      const lane = await spawn(h.runtime, roundLead.id, { title: "lane", detach: true });
      const helper = await spawn(h.runtime, lane.id, { title: "helper" });
      const idleLane = await spawn(h.runtime, roundLead.id, { title: "idle lane" });
      setSubagentActive(roundLead.id, idleLane.id, false);
      expect(subagentDepth(helper)).toBe(3);
      conversations.setActiveJob(lane.id, new AbortController(), Date.now());
      const steer = mock(() => {});
      conversations.setActiveSteerHandler(lane.id, steer);
      try {
        // The top-level conversation hands the round lead's lanes to the manager.
        const response = await reparent(h.runtime, top.id, [lane.id, idleLane.id, lane.id], manager.id);
        expect(response.isError).toBe(false);
        expect(JSON.parse(response.output)).toMatchObject({
          status: "moved", parent: manager.id,
          conversations: [
            { conversation_id: lane.id, from: roundLead.id, depth: 2, state: "working now" },
            { conversation_id: idleLane.id, from: roundLead.id, depth: 2, state: "idle" },
          ],
        });
        const moved = conversations.get(lane.id)!;
        expect(moved.subagentPolicy).toMatchObject({ parentConversationId: manager.id, depth: 2, reparented: true });
        expect(moved.subagentPolicy!.detached).toBeUndefined();
        expect(moved.subagentMaxDepth).toBe(1);
        expect(conversations.get(helper.id)!.subagentPolicy).toMatchObject({ parentConversationId: lane.id, depth: 3 });
        expect(conversations.get(helper.id)!.subagentMaxDepth).toBe(0);
        expect(conversations.getIndexedSummary(lane.id)!.parentConversationId).toBe(manager.id);
        // The running lane's Tasks entry moved, keeping its start; the idle one had none.
        expect(listActiveConversationTasks(manager.id).map(task => task.id)).toEqual([lane.id]);
        expect(listActiveConversationTasks(roundLead.id).map(task => task.id)).toEqual([]);
        expect(retargetNotifications.mock.calls).toEqual([[lane.id, roundLead.id, manager.id, 1], [idleLane.id, roundLead.id, manager.id, 1]]);
        // The mid-turn lane hears now, the new and old parents get a note; all from the caller.
        expect(queued(lane.id)).toMatchObject([{ timing: "next-turn", automation: { kind: "exo_send", sourceId: top.id } }]);
        expect(queued(lane.id)[0].text).toContain(`your parent is now exo:${manager.id} (manager), no longer exo:${roundLead.id}`);
        expect(steer).not.toHaveBeenCalled();
        expect(queued(idleLane.id)).toEqual([]);
        expect(queued(manager.id)[0].text).toContain("moved these subagents under you");
        expect(queued(manager.id)[0].text).toContain(`- exo:${lane.id} (lane): working now`);
        expect(queued(roundLead.id)[0].text).toContain(`moved your subagents under exo:${manager.id} (manager); they no longer report to you.`);
        expect(queued(top.id)).toEqual([]);
      } finally {
        conversations.clearActiveSteerHandler(lane.id, steer);
        conversations.clearActiveJob(lane.id);
      }
      // A subagent may move its own children, here back under itself from a peer: refused (not its child now).
      expect(await error(reparent(h.runtime, roundLead.id, [lane.id], roundLead.id))).toBe("Subagents can only reparent their own direct children.");
      // The manager hands its lane to the round lead; the caller needs no note of its own.
      expect((await reparent(h.runtime, manager.id, [idleLane.id], roundLead.id)).isError).toBe(false);
      expect(queued(manager.id)).toHaveLength(1);
      expect(conversations.get(idleLane.id)!.subagentPolicy!.parentConversationId).toBe(roundLead.id);
    });

    test("a detached child refused during startup leaves its new parent's Tasks after a move", async () => {
      const start = Promise.withResolvers<typeof outcome>();
      const h = harness({ runTurn: () => start.promise });
      const original = parent(), manager = parent();
      const child = await spawn(h.runtime, original.id, { detach: true });
      const moved = await reparent(h.runtime, original.id, [child.id], manager.id);
      expect(moved.isError, moved.output).toBe(false);
      expect(listActiveConversationTasks(manager.id).map(task => task.id)).toEqual([child.id]);
      start.reject(new Error("startup failed before the turn finalizer"));
      await settle();
      expect(listActiveConversationTasks(manager.id)).toEqual([]);
      expect(getActiveSubagentCount()).toBe(0);
      expect(h.completeParentNotification).not.toHaveBeenCalled();
    });

    test("moves cold subtrees and distinguishes failures after the move", () =>
      runSqliteCases(join(import.meta.dir, "exo-reparent.cases.ts"), 10), 60_000);

    for (const nestedParent of [false, true]) {
      test(`a child and its parent moved together become siblings under a ${nestedParent ? "nested" : "top-level"} parent`, async () => {
        const h = harness();
        const top = parent();
        const lead = await spawn(h.runtime, top.id);
        const lane = await spawn(h.runtime, lead.id);
        const manager = nestedParent ? await spawn(h.runtime, top.id) : parent();
        const response = await reparent(h.runtime, top.id, [lane.id, lead.id], manager.id);
        expect(response.isError, response.output).toBe(false);
        const depth = nestedParent ? 2 : 1;
        for (const child of [lane, lead]) {
          expect(child.subagentPolicy).toMatchObject({ parentConversationId: manager.id, depth });
          expect(child.subagentMaxDepth).toBe(maxSubagentDepth() - depth);
        }
      });
    }

    test("a moved child's prompt and turn notice name its new parent", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const top = parent();
      const a = await spawn(h.runtime, top.id);
      const b = await spawn(h.runtime, top.id);
      const child = await spawn(h.runtime, a.id);
      expect(pendingTurnNotices({ ...conversations.get(child.id)!, folderAgents: null }).map(notice => notice.kind)).not.toContain("subagent_parent");
      await reparent(h.runtime, top.id, [child.id], b.id);
      const moved = conversations.get(child.id)!;
      expect(subagentDelegationNote(moved)).toContain(`(parent conversation ${b.id})`);
      const [notice] = pendingTurnNotices({ ...moved, folderAgents: null }).filter(entry => entry.kind === "subagent_parent");
      expect(notice.text).toContain(`your parent conversation is now ${b.id}`);
      conversations.appendMessages(child.id, turnNoticeMessages([notice], moved.model, Date.now()));
      expect(pendingTurnNotices({ ...conversations.get(child.id)!, folderAgents: null }).filter(entry => entry.kind === "subagent_parent")).toEqual([]);
    });
  });

  test("abort survives slow and refused writes", () =>
    runSqliteCases(join(import.meta.dir, "exo-abort.cases.ts"), 7, { stores: ["writer"] }), 60_000);

  test.each(["spawn", "message", "abort"])("Stop during caller lookup prevents a late %s", async action => {
    const h = harness();
    const caller = parent(), target = parent();
    const job = new AbortController(), stop = new AbortController();
    conversations.setActiveJob(target.id, job, Date.now());
    const input = action === "abort" ? { abort: target.id }
      : action === "message" ? { message: { conversation: target.id, text: "late" } }
        : { subagent: "late" };
    // execute has checked the signal, but its asynchronous parent read has
    // not returned yet. Nothing has been queued, created or stopped.
    const pending = h.runtime.execute(input, caller.id, stop.signal);
    stop.abort();
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(h.runTurn).not.toHaveBeenCalled();
      expect(h.beginParentNotification).not.toHaveBeenCalled();
      expect(conversations.getQueuedMessages(target.id)).toEqual([]);
      expect(job.signal.aborted).toBe(false);
    } finally {
      conversations.clearQueuedMessages(target.id);
    }
  });

  test("abort targets exactly one conversation and rejects self/missing targets", async () => {
    const h = harness();
    const p = parent();
    const target = parent();
    const controller = new AbortController();
    conversations.setActiveJob(target.id, controller, Date.now());
    expect((await h.runtime.execute({ abort: target.id }, p.id)).isError).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect((await h.runtime.execute({ abort: p.id }, p.id)).isError).toBe(true);
    expect((await h.runtime.execute({ abort: "missing" }, p.id)).isError).toBe(true);
    expect((await h.runtime.execute({ abort: " " }, p.id)).isError).toBe(true);
  });
  describe("message and status", () => {
    const queued = (convId: string) => conversations.getQueuedMessages(convId);
    afterEach(() => { for (const id of ids) for (const entry of queued(id)) conversations.removeQueuedMessageById(entry.id); });

    test("refuses the caller's own conversation, missing targets, blank fields, and subagents' non-children", async () => {
      const h = harness();
      const p = parent();
      const other = parent();
      const send = (input: unknown, caller = p.id) => h.runtime.execute({ message: input }, caller);
      const own = await send({ conversation: p.id, text: "hi" });
      expect(own.isError).toBe(true);
      expect(JSON.parse(own.output).error).toBe("Cannot message the conversation currently executing this tool.");
      expect(JSON.parse((await send({ conversation: "missing", text: "hi" })).output).error).toBe("Conversation missing not found");
      expect((await send({ conversation: " ", text: "hi" })).isError).toBe(true);
      expect((await send({ conversation: other.id, text: " " })).isError).toBe(true);
      expect((await h.runtime.execute({ message: { conversation: other.id, text: "hi" } }, undefined)).isError).toBe(true);
      const child = await spawn(h.runtime, p.id);
      expect((await send({ conversation: other.id, text: "hi" }, child.id)).isError).toBe(true);
      await settle();
      expect(h.runTurn).toHaveBeenCalledTimes(1);
      expect(queued(other.id)).toEqual([]);
    });

    test("a subagent can message its parent: queued, labelled from the child, no reply requested", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      h.beginParentNotification.mockClear();
      // Idle parent: queued, so the queue pump starts its turn; nothing reports that turn back down.
      const idle = await h.runtime.execute({ message: { conversation: p.id, text: " need the Mac set up " } }, child.id);
      expect(idle.isError).toBe(false);
      const idleBody = JSON.parse(idle.output);
      expect(idleBody).toMatchObject({ conversation_id: p.id, status: "queued", target_status: "idle" });
      expect(idleBody.note).toContain("No reply is requested");
      expect(queued(p.id)).toMatchObject([{
        id: idleBody.queue_id, text: `[message from exo:${child.id} (Inspect the specified file), your subagent]\n\nneed the Mac set up`,
        timing: "next-turn", automation: { kind: "exo_send", sourceId: child.id },
      }]);
      expect(h.beginParentNotification).not.toHaveBeenCalled();
      // Busy parent: joins its turn at the next tool boundary.
      conversations.setActiveJob(p.id, new AbortController(), Date.now());
      const steer = mock(() => {});
      conversations.setActiveSteerHandler(p.id, steer);
      try {
        const now = JSON.parse((await h.runtime.execute({ message: { conversation: p.id, text: "fyi" } }, child.id)).output);
        expect(now).toMatchObject({ status: "queued", target_status: "streaming" });
        expect(now.delivers).toContain("next tool boundary");
        expect(steer).not.toHaveBeenCalled();
        expect(queued(p.id).map(entry => entry.timing)).toEqual(["next-turn", "next-turn"]);
      } finally {
        conversations.clearActiveSteerHandler(p.id, steer);
        conversations.clearActiveJob(p.id);
        conversations.removeQueuedMessagesById(queued(p.id).map(entry => entry.id));
      }
      expect(h.beginParentNotification).not.toHaveBeenCalled();
    });

    test("\"parent\" names the caller's parent; a top-level caller has none", async () => {
      const h = harness({ runTurn: () => new Promise(() => {}) });
      const p = parent();
      const child = await spawn(h.runtime, p.id);
      const result = await h.runtime.execute({ message: { conversation: "parent", text: "Merged: 3 commits." } }, child.id);
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.output)).toMatchObject({ conversation_id: p.id, status: "queued" });
      expect(queued(p.id).at(-1)?.text).toEndWith("\n\nMerged: 3 commits.");
      conversations.removeQueuedMessagesById(queued(p.id).map(entry => entry.id));

      const top = await h.runtime.execute({ message: { conversation: "parent", text: "hi" } }, p.id);
      expect(top.isError).toBe(true);
      expect(JSON.parse(top.output).error).toBe("You have no parent conversation: this is a top-level conversation. To reach the user, use send_user_message.");
    });

    test("a report marks the turn reported; the header says what woke the child", async () => {
      const { beginPendingSubagentNotification, listPendingSubagentNotifications, resetPendingSubagentNotificationsForTest } = await import("../subagent-notifications");
      resetPendingSubagentNotificationsForTest();
      try {
        const h = harness({ runTurn: () => new Promise(() => {}) });
        const p = parent();
        const child = await spawn(h.runtime, p.id);
        beginPendingSubagentNotification({ convId: p.id }, child.id, "status?", 5, 0, true, "your message", true);
        await h.runtime.execute({ message: { conversation: "parent", text: "Two lanes left." } }, child.id);
        expect(queued(p.id).at(-1)?.text).toStartWith(`[message from exo:${child.id} (Inspect the specified file), your subagent; woken by: your message]`);
        expect(listPendingSubagentNotifications({ childConvId: child.id })).toMatchObject([{ contract: 2, owesReport: true, reported: true }]);
        conversations.removeQueuedMessagesById(queued(p.id).map(entry => entry.id));
      } finally {
        resetPendingSubagentNotificationsForTest();
      }
    });

    test("an idle conversation the caller doesn't parent is asked to answer by message; its answer is a reply", async () => {
      const { beginPendingSubagentNotification, resetPendingSubagentNotificationsForTest, listPendingSubagentNotifications } = await import("../subagent-notifications");
      resetPendingSubagentNotificationsForTest();
      try {
        const runTurn = mock((..._args: unknown[]) => new Promise<never>(() => {}));
        const h = harness({
          runTurn: runTurn as never,
          beginParentNotification: (target, childId, task, startedAt, depth, track, trigger, asked) =>
            beginPendingSubagentNotification(target, childId, task, startedAt, depth, track, trigger, asked),
        });
        const asker = parent();
        const other = parent();
        const ask = JSON.parse((await h.runtime.execute({ message: { conversation: other.id, text: "What's the replay status?" } }, asker.id)).output);
        expect(ask).toMatchObject({ status: "delivered" });
        const prompt = runTurn.mock.calls[0]?.[1] as string;
        expect(prompt).toStartWith(`[message from exo:${asker.id} (parent); it waits for your answer: reply with exo message {conversation: "${asker.id}"}.`);
        expect(prompt).toEndWith("\n\nWhat's the replay status?");
        // Its answer goes back as a reply: queued, no new turn owed in return.
        const reply = await h.runtime.execute({ message: { conversation: asker.id, text: "Replay is at 40%." } }, other.id);
        expect(JSON.parse(reply.output)).toMatchObject({ status: "queued" });
        expect(queued(asker.id).at(-1)?.text).toBe(`[reply from exo:${other.id} (parent) to your message]\n\nReplay is at 40%.`);
        expect(listPendingSubagentNotifications({ childConvId: other.id })).toMatchObject([{ reported: true }]);
        expect(listPendingSubagentNotifications({ childConvId: asker.id })).toEqual([]);
        conversations.removeQueuedMessagesById(queued(asker.id).map(entry => entry.id));
      } finally {
        resetPendingSubagentNotificationsForTest();
      }
    });

    test("busy top-level conversations in one folder see the sender and reply route without an instant steer", async () => {
      const h = harness();
      const p = parent();
      const target = parent();
      const folder = conversations.ensureTopLevelFolder(`project-${p.id}`)!;
      for (const id of [p.id, target.id]) expect(conversations.moveConversationToFolder(id, folder.id)).toBe(true);
      conversations.setActiveJob(target.id, new AbortController(), Date.now());
      const steer = mock(() => {});
      conversations.setActiveSteerHandler(target.id, steer);
      try {
        const now = await h.runtime.execute({ message: { conversation: target.id, text: " new info " } }, p.id);
        expect(now.isError).toBe(false);
        const body = JSON.parse(now.output);
        expect(body).toMatchObject({ conversation_id: target.id, status: "queued", target_status: "streaming" });
        expect(body.delivers).toContain("next tool boundary");
        expect(queued(target.id)).toMatchObject([{
          id: body.queue_id,
          text: `[message from exo:${p.id} (parent); if replying, use exo message {conversation: "${p.id}"}]\n\nnew info`,
          timing: "next-turn", automation: { kind: "exo_send", sourceId: p.id },
        }]);
        expect(steer).not.toHaveBeenCalled();
        // A delivery copied from an older call is dropped, not refused.
        const later = await h.runtime.execute({ message: { conversation: target.id, text: "after", delivery: "after_turn" } }, p.id);
        expect(JSON.parse(later.output).delivers).toContain("next tool boundary");
        expect(queued(target.id).map(entry => entry.timing)).toEqual(["next-turn", "next-turn"]);
        expect(queued(target.id).map(entry => splitAgentMessageHeader(entry.text))).toEqual(
          ["new info", "after"].map(body => ({ header: { from: p.id, title: "parent", relation: "note" }, body })),
        );
        expect(h.beginParentNotification).not.toHaveBeenCalled();
        expect(steer).not.toHaveBeenCalled();
        expect(h.runTurn).not.toHaveBeenCalled();
        const status = JSON.parse((await h.runtime.execute({ status: target.id }, p.id)).output);
        expect(status).toMatchObject({ conversation_id: target.id, title: "parent", status: "streaming", queued_messages: 2 });
        expect(typeof status.streaming_since).toBe("string");
      } finally { conversations.clearActiveSteerHandler(target.id, steer); }
    });

    test("an idle child starts a turn now, is tracked again, and reports its reply to the caller", async () => {
      let resolve!: (value: typeof outcome) => void;
      const p = parent();
      const h = harness();
      const child = await spawn(h.runtime, p.id);
      await settle();
      h.runTurn.mockImplementation(() => new Promise(res => { resolve = res; }));
      const response = await h.runtime.execute({ message: { conversation: child.id, text: "follow up" } }, p.id);
      expect(JSON.parse(response.output)).toMatchObject({ conversation_id: child.id, status: "delivered", target_status: "idle" });
      expect(h.runTurn).toHaveBeenCalledTimes(2);
      expect((h.runTurn.mock.calls[1] as unknown[]).slice(0, 3)).toEqual([child.id, "follow up", 1]);
      expect((h.runTurn.mock.calls[1] as unknown[])[4]).toEqual({ kind: "exo_send", sourceId: p.id });
      expect(h.beginParentNotification.mock.calls[1] as unknown[]).toEqual([{ convId: p.id }, child.id, "follow up", expect.any(Number), 1, true, "your message", true]);
      expect(getConversationActivityCounts(p.id).subagentCount).toBe(1);
      expect(queued(child.id)).toEqual([]);
      resolve(outcome);
      await settle();
      expect(h.completeParentNotification).toHaveBeenCalledTimes(2);
      expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
      expect(JSON.parse((await h.runtime.execute({ status: child.id }, p.id)).output)).toMatchObject({ status: "idle", queued_messages: 0 });
    });

    test("an idle non-child is not tracked as a subagent; signed-out providers are refused", async () => {
      const p = parent();
      const other = parent("anthropic");
      const h = harness();
      expect((await h.runtime.execute({ message: { conversation: other.id, text: "question" } }, p.id)).isError).toBe(false);
      expect((h.beginParentNotification.mock.calls[0] as unknown[])[5]).toBe(false);
      expect((h.beginParentNotification.mock.calls[0] as unknown[])[6]).toBeUndefined();
      expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
      await settle();
      expect(h.completeParentNotification).toHaveBeenCalledTimes(1);
      const signedOut = harness({ hasCredentials: provider => provider !== "anthropic" });
      const refused = await signedOut.runtime.execute({ message: { conversation: other.id, text: "question" } }, p.id);
      expect(JSON.parse(refused.output).error).toBe("Not authenticated for provider anthropic");
      expect(signedOut.runTurn).not.toHaveBeenCalled();
      expect((await h.runtime.execute({ status: "missing" }, p.id)).isError).toBe(true);
    });
  });
  test("startup failure clears tracking and notifies once; unavailable provider creates no child", async () => {
    const p = parent();
    const h = harness({ runTurn: () => { throw new Error("startup failed"); } });
    await spawn(h.runtime, p.id);
    await settle();
    expect(getConversationActivityCounts(p.id).subagentCount).toBe(0);
    expect(h.completeParentNotification).toHaveBeenCalledTimes(1);
    const blocked = harness({ hasCredentials: () => false });
    expect((await blocked.runtime.execute({ subagent: "task" }, p.id)).isError).toBe(true);
    expect(blocked.runTurn).not.toHaveBeenCalled();
  });
  test("parent capacity and pre-aborted calls fail before starting more work", async () => {
    const p = parent();
    const h = harness();
    for (let i = 0; i < MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT; i++) {
      setSubagentActive(p.id, `capacity-${i}`, true, { title: "busy", startedAt: Date.now() });
    }
    expect((await h.runtime.execute({ subagent: "another task" }, p.id)).isError).toBe(true);
    expect(h.runTurn).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    await expect(h.runtime.execute({ subagent: "cancelled" }, p.id, controller.signal)).rejects.toThrow("Aborted");
  });
  test("default notification fallback is delivered once, including failure", async () => {
    const p = parent();
    const h = harness({ beginParentNotification: undefined, completeParentNotification: undefined });
    await spawn(h.runtime, p.id, { detach: false });
    await settle();
    expect(h.notifyParent).toHaveBeenCalledTimes(1);
    const failing = harness({ completeParentNotification: undefined, runTurn: async () => ({ ...outcome, ok: false, error: "failed" }) });
    await spawn(failing.runtime, p.id);
    await settle();
    expect(failing.notifyParent).toHaveBeenCalledTimes(1);
    expect(failing.notifyParent.mock.calls[0]).toHaveLength(4);
  });
  test("aborting a goal pauses its continuation, and a child cannot abort its parent", async () => {
    const p = parent();
    const h = harness();
    const target = parent();
    conversations.setGoal(target.id, "goal to interrupt");
    const controller = new AbortController();
    conversations.setActiveJob(target.id, controller, Date.now());
    expect((await h.runtime.execute({ abort: target.id }, p.id)).isError).toBe(false);
    expect(controller.signal.aborted).toBe(true);
    expect(target.goal?.status).toBe("paused");
    const child = await spawn(h.runtime, p.id);
    expect((await h.runtime.execute({ abort: p.id }, child.id)).isError).toBe(true);
  });
  describe("restart", () => {
    afterEach(() => resetRequestedRestartForTest());
    const restartOptions = (startedAgoMs: number) => {
      const schedule = mock((token: string) => `unit-${token}`);
      return { schedule, restart: { startedAt: Date.now() - startedAgoMs, target: "service" as const, schedule } };
    };

    test("schedules an after-turn restart for the calling conversation", async () => {
      const p = parent();
      const { schedule, restart } = restartOptions(RESTART_MIN_UPTIME_MS + 60_000);
      const response = await harness({ restart }).runtime.execute({ restart: "deploy merged fix" }, p.id);
      expect(response.isError).toBe(false);
      const body = JSON.parse(response.output);
      expect(body).toMatchObject({ status: "scheduled", reason: "deploy merged fix", runs: "after this turn ends" });
      expect(schedule).toHaveBeenCalledWith(body.token);
      expect(readRequestedRestart()).toMatchObject({ token: body.token, requestedBy: p.id, state: "scheduled" });
    });

    test("cooldown and already-pending requests are refused with clear messages", async () => {
      const p = parent();
      const fresh = restartOptions(30_000);
      const early = await harness({ restart: fresh.restart }).runtime.execute({ restart: "" }, p.id);
      expect(early.isError).toBe(true);
      expect(JSON.parse(early.output).error).toMatch(/Refusing restart: the daemon started 0m 30s ago/);
      expect(fresh.schedule).not.toHaveBeenCalled();

      const ok = restartOptions(RESTART_MIN_UPTIME_MS + 60_000);
      expect((await harness({ restart: ok.restart }).runtime.execute({ restart: "" }, p.id)).isError).toBe(false);
      const again = await harness({ restart: ok.restart }).runtime.execute({ restart: "" }, parent().id);
      expect(again.isError).toBe(true);
      expect(JSON.parse(again.output).error).toMatch(/already pending/);
      expect(ok.schedule).toHaveBeenCalledTimes(1);
    });

    test("subagents and depth-zero turns cannot restart the daemon", async () => {
      const p = parent();
      const { schedule, restart } = restartOptions(RESTART_MIN_UPTIME_MS + 60_000);
      const h = harness({ restart });
      const child = await spawn(h.runtime, p.id);
      expect((await h.runtime.execute({ restart: "" }, child.id)).isError).toBe(true);
      expect((await h.runtime.execute({ restart: "" }, p.id, undefined, 0)).isError).toBe(true);
      expect((await h.runtime.execute({ restart: "" }, undefined)).isError).toBe(true);
      expect(schedule).not.toHaveBeenCalled();
    });
  });
});
